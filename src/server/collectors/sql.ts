import { createConnection, type Connection } from 'mysql2/promise';
import pg from 'pg';
import { DATABASE_READ_SECTIONS, sqlChunkedSpecSchema, type ResultTable } from '../../shared/contracts.js';
import { semanticTablesForResource } from '../dataCatalog.js';
import { databaseSectionSql, formatSqlFailure, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL, sqlTimeoutLabel, sqlTimeoutMs } from '../dbDiagnostics.js';
import { executeChunkedSql, MAX_ROWS_PER_CHUNK, type ChunkQueryDriver } from '../sqlChunked.js';
import { guardReadOnlySql, type SqlDialect } from '../sqlGuard.js';
import { enforceSqlPlanGuard, type IndexInfo, type PlanExplainRunner } from '../sqlPlanGuard.js';
import { inferColumns, rowsToMatrix } from '../tableOps.js';
import { openResourceConnection } from './connection.js';
import type { Collector } from './types.js';

export const MAX_ROWS = 500;
/** 完整结果表的字节预算（远低于 EVIDENCE_TABLE_MAX_BYTES）；超预算时按行裁剪并标记 truncated，保证返回的始终是合法结果表。 */
export const SQL_RESULT_MAX_BYTES = 48_000;
/** 模型看到的摘要上限；完整表留宿主供 evidence_read 分页与 ops_analyze 二次分析。 */
const EVIDENCE_EXCERPT_BYTES = 20_000;
const EXPLAIN_TIMEOUT_MS = 5_000;

function resultNote() {
  return `Results are capped at 500 rows, about 48000 bytes and ${sqlTimeoutLabel()} per statement; the model sees a 20KB excerpt while the full table is kept for evidence_read paging and analyze transforms. When truncated is true, answer with SQL aggregation (COUNT/SUM/GROUP BY), use sql_chunked_query for multi-day/large-table totals, or narrow the time range; never infer totals from truncated rows.`;
}

/** PostgreSQL 没有会话级行上限：把行数限制下推到 SQL，多取 1 行用于判断是否被截断。SHOW/EXPLAIN 不包装。 */
export function boundedQuerySql(dialect: SqlDialect, sql: string, maxRows = MAX_ROWS): string {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (dialect !== 'postgresql' || !/^(SELECT|WITH)\b/i.test(trimmed)) return sql;
  return `SELECT * FROM (${trimmed}) AS _ops_q LIMIT ${maxRows + 1}`;
}

/** 把任意结果集封装为带截断标记的 ResultTable，超出行数或字节预算时从尾部裁剪行并在 note 记录 omittedRows。 */
export function boundSqlResult(rawRows: unknown, maxBytes = SQL_RESULT_MAX_BYTES): ResultTable {
  const objects = Array.isArray(rawRows) ? rawRows as Array<Record<string, unknown>> : [];
  const columns = inferColumns(objects);
  let kept = rowsToMatrix(objects, columns).slice(0, MAX_ROWS);
  let omitted = objects.length - kept.length;
  let truncated = omitted > 0;
  let text = JSON.stringify({ columns, rows: kept, truncated, note: resultNote() });
  while (Buffer.byteLength(text) > maxBytes && kept.length > 1) {
    const next = Math.floor(kept.length / 2);
    omitted += kept.length - next;
    kept = kept.slice(0, next);
    truncated = true;
    text = JSON.stringify({ columns, rows: kept, truncated, note: resultNote() });
  }
  truncated = truncated || Buffer.byteLength(text) > maxBytes;
  return { columns, rows: kept, truncated, note: omitted ? `omittedRows=${omitted}; ${resultNote()}`.slice(0, 1000) : resultNote() };
}

function groupMysqlIndexes(rows: Array<Record<string, unknown>>): IndexInfo[] {
  const map = new Map<string, { unique: boolean; cols: Array<{ seq: number; col: string }> }>();
  for (const row of rows) {
    const name = String(row.Key_name ?? row.KEY_NAME ?? '');
    const col = String(row.Column_name ?? row.COLUMN_NAME ?? '');
    if (!name || !col) continue;
    const seq = Number(row.Seq_in_index ?? row.SEQ_IN_INDEX ?? 0);
    const unique = Number(row.Non_unique ?? row.NON_UNIQUE ?? 1) === 0;
    const entry = map.get(name) ?? { unique, cols: [] };
    entry.cols.push({ seq, col });
    map.set(name, entry);
  }
  return [...map.entries()].map(([name, entry]) => ({
    name,
    unique: entry.unique,
    columns: entry.cols.sort((a, b) => a.seq - b.seq).map(item => item.col),
  }));
}

function parsePgIndexDef(indexName: string, indexDef: string): IndexInfo {
  const unique = /\bUNIQUE\s+INDEX\b/i.test(indexDef);
  const match = /\(([^)]+)\)/.exec(indexDef);
  const columns = match ? match[1].split(',').map(part => part.trim().replace(/^"|"$/g, '')).filter(Boolean) : [];
  return { name: indexName, unique, columns };
}

function createMysqlRunner(db: Connection): ChunkQueryDriver {
  return {
    async explainJson(sql, params) {
      const [rows] = await db.query({ sql: `EXPLAIN FORMAT=JSON ${sql}`, ...(params?.length ? { values: params } : {}), timeout: EXPLAIN_TIMEOUT_MS });
      const first = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
      return first ? (first.EXPLAIN ?? Object.values(first)[0]) : {};
    },
    async listIndexes(table) {
      const [rows] = await db.query({ sql: `SHOW INDEX FROM \`${table}\``, timeout: EXPLAIN_TIMEOUT_MS });
      return Array.isArray(rows) ? groupMysqlIndexes(rows as Array<Record<string, unknown>>) : [];
    },
    async queryChunk(sql, params, timeoutMs) {
      const [rows] = await db.query({ sql, values: params, timeout: timeoutMs + 2_000 });
      return Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
    },
  };
}

function createPgRunner(db: pg.Client, pgSchema?: string): ChunkQueryDriver {
  return {
    async explainJson(sql, params) {
      const res = await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
      return res.rows[0]?.['QUERY PLAN'] ?? [];
    },
    async listIndexes(table) {
      const sql = pgSchema
        ? 'SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1 AND schemaname = $2 ORDER BY indexname'
        : 'SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1 AND schemaname = current_schema() ORDER BY indexname';
      const res = await db.query(sql, pgSchema ? [table, pgSchema] : [table]);
      return res.rows.map(row => parsePgIndexDef(String(row.indexname ?? ''), String(row.indexdef ?? '')));
    },
    async queryChunk(sql, params, timeoutMs) {
      const bounded = boundedQuerySql('postgresql', sql, MAX_ROWS_PER_CHUNK);
      const res = await db.query({ text: bounded, values: params });
      void timeoutMs;
      return res.rows as Array<Record<string, unknown>>;
    },
  };
}

export const sqlCollector: Collector = {
  id: 'sql',
  operations: ['database_status', 'database_read', 'sql_query', 'sql_chunked_query'],
  evidenceMaxBytes: EVIDENCE_EXCERPT_BYTES,
  supports: resource => resource.kind === 'mysql' || resource.kind === 'postgresql',
  describe: () => 'For MySQL/PostgreSQL, inspect database_status for connection, slow-query, deadlock and row-lock wait counters alongside relevant database_read sections (slow_queries, locks, activity, tables, indexes and transactions) in parallel when the database resource is known; use sql_query for one ad-hoc read-only SELECT/SHOW/EXPLAIN over any table (protected by an automatic EXPLAIN cost guard that blocks large full/range scans before execution and returns the table indexes). For multi-day or multi-month aggregations over large (10M-100M+ rows) online OLTP tables, use sql_chunked_query with {{chunk_start}} and {{chunk_end}} half-open indexed bounds instead of one giant sql_query; it runs serially on a single connection with cooldown, short per-chunk timeouts and automatic half-splitting on timeout, then merges additive metrics (sum/min/max) on the host. Prefer plain EXPLAIN on the real query shape; use EXPLAIN ANALYZE only for a bounded, safe SELECT. For MySQL 5.7 databases, avoid CTEs (WITH) and window functions (OVER) — use derived tables / subqueries and GROUP BY instead. Never SELECT * from a large table, never infer totals from rows marked truncated, and never sum daily COUNT(DISTINCT) across days. Never issue writes, locking reads or session termination.',
  describeTool: () => `database_status (resourceId=<MySQL/PostgreSQL resource id from inventory>, connection overview); database_read (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=<section>); sql_query (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=one read-only statement <=8000 chars over any table); sql_chunked_query (resourceId=<MySQL/PostgreSQL resource id from inventory>, chunked={sql,chunkMode,rangeStart,rangeEnd,initialStep,groupBy?,aggregations?,perChunkTimeoutMs?,cooldownMs?,maxChunks?} for serial low-impact chunked aggregation across large tables using {{chunk_start}} and {{chunk_end}}). database_read sections: ${DATABASE_READ_SECTIONS.join(', ')}. sql_query accepts exactly one SELECT, WITH, SHOW or EXPLAIN (MySQL also DESC/DESCRIBE) without comments or multiple statements, guarded by an automatic EXPLAIN cost pre-check and bounded by ${sqlTimeoutLabel()} timeout, 500 rows and ~48000 bytes; the model sees a 20KB excerpt while the full table is kept for evidence_read paging and analyze transforms. For MySQL 5.7, use subqueries/GROUP BY instead of WITH/OVER. Never write, lock, kill or terminate database sessions.`,
  async collect(project, input, secrets, signal) {
    const resource = project.resources.find(entry => entry.id === input.resourceId);
    if (!resource || (resource.kind !== 'mysql' && resource.kind !== 'postgresql')) throw new Error('Resource does not belong to this project');
    if (resource.via && !project.resources.some(entry => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
    const dialect: SqlDialect = resource.kind === 'mysql' ? 'mysql' : 'postgresql';
    const pgSchema = resource.kind === 'postgresql' ? resource.schema : undefined;
    const semanticTables = semanticTablesForResource(project, resource.id);

    let query: string | undefined;
    let section: string | undefined;
    if (input.operation === 'sql_query') query = guardReadOnlySql(input.argument ?? '', dialect);
    if (input.operation === 'database_read') {
      section = input.argument;
      query = databaseSectionSql(section, dialect, pgSchema);
    }
    const chunkedSpec = input.operation === 'sql_chunked_query' ? sqlChunkedSpecSchema.parse(input.chunked) : undefined;

    const password = await secrets.get(resource.id);
    const connection = await openResourceConnection(project, resource, secrets, signal);
    try {
      const timeoutMs = sqlTimeoutMs();
      if (resource.kind === 'mysql') {
        const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
        const onAbort = () => db.destroy();
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (chunkedSpec) {
            await db.query('SET SESSION TRANSACTION READ ONLY');
            await db.query(`SET SESSION MAX_EXECUTION_TIME = ${chunkedSpec.perChunkTimeoutMs}`);
            await db.query(`SET SESSION sql_select_limit = ${MAX_ROWS_PER_CHUNK + 1}`);
            return await executeChunkedSql({ dialect: 'mysql', spec: chunkedSpec, driver: createMysqlRunner(db), signal, semanticTables });
          }
          try {
            const runner: PlanExplainRunner = createMysqlRunner(db);
            if (input.operation === 'sql_query' && query) {
              await enforceSqlPlanGuard('mysql', query, runner, { semanticTables });
            }
            await db.query(`SET SESSION MAX_EXECUTION_TIME = ${timeoutMs}`);
            await db.query(`SET SESSION sql_select_limit = ${MAX_ROWS + 1}`);
            await db.query('SET SESSION TRANSACTION READ ONLY');
            const [rows] = await db.query({ sql: query ?? "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Slow_queries','Connections','Aborted_connects','Uptime','Max_used_connections','Innodb_row_lock_current_waits','Innodb_row_lock_waits','Innodb_row_lock_time_avg','Innodb_row_lock_time_max')", timeout: timeoutMs + 1000 });
            return boundSqlResult(rows);
          } catch (error) { throw formatSqlFailure('mysql', error, query); }
        } finally {
          signal.removeEventListener('abort', onAbort);
          db.destroy();
        }
      }

      const pgTimeout = chunkedSpec ? chunkedSpec.perChunkTimeoutMs : timeoutMs;
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: pgTimeout, lock_timeout: 1000, query_timeout: pgTimeout + 2_000 });
      db.on('error', () => undefined);
      const onAbort = () => { void db.end().catch(() => undefined); };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        await db.connect();
        if (pgSchema) await db.query("SELECT set_config('search_path', quote_ident($1), false)", [pgSchema]);
        if (chunkedSpec) {
          await db.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
          return await executeChunkedSql({ dialect: 'postgresql', spec: chunkedSpec, driver: createPgRunner(db, pgSchema), signal, semanticTables });
        }
        const runner: PlanExplainRunner = createPgRunner(db, pgSchema);
        if (input.operation === 'sql_query' && query) {
          await enforceSqlPlanGuard('postgresql', query, runner, { semanticTables });
        }
        await db.query('BEGIN READ ONLY');
        let sql = query ?? 'SELECT numbackends, xact_commit, xact_rollback, blks_hit, blks_read, deadlocks FROM pg_stat_database WHERE datname = current_database()';
        if (section === 'slow_queries') {
          const available = await db.query(PG_STAT_STATEMENTS_AVAILABLE_SQL);
          if (available.rows[0]?.available !== true) sql = PG_SLOW_QUERIES_FALLBACK_SQL;
        }
        return boundSqlResult((await db.query(boundedQuerySql('postgresql', sql))).rows);
      } catch (error) { throw formatSqlFailure('postgresql', error, query); } finally {
        signal.removeEventListener('abort', onAbort);
        await db.end().catch(() => undefined);
      }
    } finally { connection.close(); }
  },
};
