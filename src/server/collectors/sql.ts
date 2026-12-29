import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { DATABASE_READ_SECTIONS, type ResultTable } from '../../shared/contracts.js';
import { databaseSectionSql, formatSqlFailure, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL, sqlTimeoutLabel, sqlTimeoutMs } from '../dbDiagnostics.js';
import { guardReadOnlySql, type SqlDialect } from '../sqlGuard.js';
import { inferColumns, rowsToMatrix } from '../tableOps.js';
import { openResourceConnection } from './connection.js';
import type { Collector } from './types.js';

export const MAX_ROWS = 500;
/** 完整结果表的字节预算（远低于 EVIDENCE_TABLE_MAX_BYTES）；超预算时按行裁剪并标记 truncated，保证返回的始终是合法结果表。 */
export const SQL_RESULT_MAX_BYTES = 48_000;
/** 模型看到的摘要上限；完整表留宿主供 evidence_read 分页与 ops_analyze 二次分析。 */
const EVIDENCE_EXCERPT_BYTES = 20_000;
function resultNote() {
  return `Results are capped at 500 rows, about 48000 bytes and ${sqlTimeoutLabel()} per statement; the model sees a 20KB excerpt while the full table is kept for evidence_read paging and analyze transforms. When truncated is true, answer with SQL aggregation (COUNT/SUM/GROUP BY), page with ORDER BY + LIMIT/OFFSET, or narrow the time range; never infer totals from truncated rows.`;
}

/** PostgreSQL 没有会话级行上限：把行数限制下推到 SQL，多取 1 行用于判断是否被截断。SHOW/EXPLAIN 不包装。 */
export function boundedQuerySql(dialect: SqlDialect, sql: string): string {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (dialect !== 'postgresql' || !/^(SELECT|WITH)\b/i.test(trimmed)) return sql;
  return `SELECT * FROM (${trimmed}) AS _ops_q LIMIT ${MAX_ROWS + 1}`;
}

/** 把任意结果集封装为带截断标记的 ResultTable，超出行数或字节预算时从尾部裁剪行并在 note 记录 omittedRows。 */
export function boundSqlResult(rawRows: unknown, maxBytes = SQL_RESULT_MAX_BYTES): ResultTable {
  const objects = Array.isArray(rawRows) ? rawRows as Array<Record<string, unknown>> : [];
  const columns = inferColumns(objects);
  let kept = rowsToMatrix(objects, columns).slice(0, MAX_ROWS);
  let omitted = objects.length - kept.length;
  let truncated = omitted > 0;
  let text = JSON.stringify({ columns, rows: kept, truncated, note: resultNote() });
  // 二分到只剩 1 行仍未入预算时保留该行：truncated 取「超行数 / 有行被裁 / 仍超预算」任一，提示模型数据不完整。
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

export const sqlCollector: Collector = {
  id: 'sql',
  operations: ['database_status', 'database_read', 'sql_query'],
  evidenceMaxBytes: EVIDENCE_EXCERPT_BYTES,
  supports: resource => resource.kind === 'mysql' || resource.kind === 'postgresql',
  describe: () => 'For MySQL/PostgreSQL, inspect database_status for connection, slow-query, deadlock and row-lock wait counters alongside relevant database_read sections (slow_queries, locks, activity, tables, indexes and transactions) in parallel when the database resource is known; use sql_query only for one ad-hoc read-only SELECT/SHOW/EXPLAIN over any table. Prefer plain EXPLAIN on the real query shape; use EXPLAIN ANALYZE only for a bounded, safe SELECT when actual rows or timing are needed (still bounded by read-only transaction and statement timeout). For current lock waits use locks; for deadlock history, MySQL exposes the latest deadlock in SHOW ENGINE INNODB STATUS (LATEST DETECTED DEADLOCK, via sql_query) and PostgreSQL records deadlock details in its server log (host log_tail), while database_status gives counters. To answer questions from table data, first learn the schema (SHOW TABLES / information_schema.columns) and table sizes (database_read tables), then aggregate in SQL (COUNT/SUM/GROUP BY/date buckets) instead of fetching raw rows; for large datasets page with ORDER BY + LIMIT/OFFSET or split by time window across several calls and combine the partial results. Never SELECT * from a large table, and never infer totals from rows marked truncated. Never issue writes, locking reads or session termination. When a PostgreSQL resource has a configured schema, the session search_path is set to it and tables/indexes sections are scoped to it.',
  describeTool: () => `database_status (resourceId=<MySQL/PostgreSQL resource id from inventory>, connection overview); database_read (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=<section>); sql_query (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=one read-only statement over any table). database_read sections: ${DATABASE_READ_SECTIONS.join(', ')} (slow statements by total time, lock waits/blocked sessions, current sessions, table size/access/dead-tuple-fragment statistics, per-index usage and unused indexes, open/long-running/idle-in-transaction transactions). sql_query accepts exactly one SELECT, WITH, SHOW or EXPLAIN (MySQL also DESC/DESCRIBE) over any table or system view, without comments or multiple statements; results are bounded by a ${sqlTimeoutLabel()} statement timeout, 500 rows and about 48000 bytes and returned as a result table {"columns":[{name,type}],"rows":[[...]],"truncated":bool,"note":"..."}; the model sees a 20KB excerpt while the full table is kept for evidence_read paging and analyze transforms. When truncated is true, aggregate in SQL, page with LIMIT/OFFSET, or narrow the time range instead of guessing from partial rows. Use a read-only database account: MySQL needs PROCESS and performance_schema read access for locks/processlist/transactions/index usage; PostgreSQL needs pg_monitor for all-session activity/locks and optionally pg_stat_statements for historical slow SQL. A PostgreSQL resource with a configured schema uses it as the session search_path; tables/indexes sections are scoped to that schema. Never write, lock, kill or terminate database sessions.`,
  async collect(project, input, secrets, signal) {
    const resource = project.resources.find(entry => entry.id === input.resourceId);
    if (!resource || (resource.kind !== 'mysql' && resource.kind !== 'postgresql')) throw new Error('Resource does not belong to this project');
    if (resource.via && !project.resources.some(entry => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
    const dialect = resource.kind === 'mysql' ? 'mysql' : 'postgresql';
    const pgSchema = resource.kind === 'postgresql' ? resource.schema : undefined;
    let query: string | undefined;
    let section: string | undefined;
    if (input.operation === 'sql_query') query = guardReadOnlySql(input.argument ?? '', dialect);
    if (input.operation === 'database_read') {
      section = input.argument;
      query = databaseSectionSql(section, dialect, pgSchema);
    }
    const password = await secrets.get(resource.id);
    const connection = await openResourceConnection(project, resource, secrets, signal);
    try {
      const timeoutMs = sqlTimeoutMs();
      if (resource.kind === 'mysql') {
        const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
        try {
          try {
            await db.query(`SET SESSION MAX_EXECUTION_TIME = ${timeoutMs}`);
            await db.query(`SET SESSION sql_select_limit = ${MAX_ROWS + 1}`);
            await db.query('START TRANSACTION READ ONLY');
            const [rows] = await db.query({ sql: query ?? "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Slow_queries','Connections','Aborted_connects','Uptime','Max_used_connections','Innodb_row_lock_current_waits','Innodb_row_lock_waits','Innodb_row_lock_time_avg','Innodb_row_lock_time_max')", timeout: timeoutMs + 1000 });
            return boundSqlResult(rows);
          } catch (error) { throw formatSqlFailure('mysql', error); }
        } finally { db.destroy(); }
      }
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: timeoutMs, lock_timeout: 1000, query_timeout: timeoutMs + 1000 });
      db.on('error', () => undefined);
      try {
        await db.connect();
        if (pgSchema) await db.query("SELECT set_config('search_path', quote_ident($1), false)", [pgSchema]);
        await db.query('BEGIN READ ONLY');
        let sql = query ?? 'SELECT numbackends, xact_commit, xact_rollback, blks_hit, blks_read, deadlocks FROM pg_stat_database WHERE datname = current_database()';
        if (section === 'slow_queries') {
          const available = await db.query(PG_STAT_STATEMENTS_AVAILABLE_SQL);
          if (available.rows[0]?.available !== true) sql = PG_SLOW_QUERIES_FALLBACK_SQL;
        }
        return boundSqlResult((await db.query(boundedQuerySql('postgresql', sql))).rows);
      } catch (error) { throw formatSqlFailure('postgresql', error); } finally { await db.end().catch(() => undefined); }
    } finally { connection.close(); }
  },
};
