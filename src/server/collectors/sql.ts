import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { DATABASE_READ_SECTIONS } from '../../shared/contracts.js';
import { databaseSectionSql, formatSqlFailure, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL } from '../dbDiagnostics.js';
import { guardReadOnlySql, type SqlDialect } from '../sqlGuard.js';
import { openResourceConnection } from './connection.js';
import type { Collector } from './types.js';

export const MAX_ROWS = 500;
/** 与 diagnosis.ts 的 excerpt(8192) 留出余量：超过预算时由采集器自己裁剪行，保证返回给模型的始终是合法 JSON 并明确标记截断。 */
export const SQL_RESULT_MAX_BYTES = 6000;
const RESULT_NOTE = 'Results are capped at 500 rows, about 6000 bytes and 15s per statement. When truncated is true, answer with SQL aggregation (COUNT/SUM/GROUP BY), page with ORDER BY + LIMIT/OFFSET, or narrow the time range; never infer totals from truncated rows.';

/** PostgreSQL 没有会话级行上限：把行数限制下推到 SQL，多取 1 行用于判断是否被截断。SHOW/EXPLAIN 不包装。 */
export function boundedQuerySql(dialect: SqlDialect, sql: string): string {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (dialect !== 'postgresql' || !/^(SELECT|WITH)\b/i.test(trimmed)) return sql;
  return `SELECT * FROM (${trimmed}) AS _ops_q LIMIT ${MAX_ROWS + 1}`;
}

/** 把任意结果集封装为带截断标记的信封 JSON，超出行数或字节预算时从尾部裁剪并记录 omittedRows。 */
export function boundSqlResult(rawRows: unknown, maxBytes = SQL_RESULT_MAX_BYTES): string {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  let kept = rows.slice(0, MAX_ROWS);
  let omitted = rows.length - kept.length;
  let truncated = omitted > 0;
  const serialize = () => JSON.stringify({ rows: kept, returned: kept.length, truncated, maxRows: MAX_ROWS, ...(omitted ? { omittedRows: omitted } : {}), note: RESULT_NOTE });
  let text = serialize();
  while (Buffer.byteLength(text) > maxBytes && kept.length > 0) {
    const next = Math.floor(kept.length / 2);
    omitted += kept.length - next;
    kept = kept.slice(0, next);
    truncated = true;
    text = serialize();
  }
  return text;
}

export const sqlCollector: Collector = {
  id: 'sql',
  operations: ['database_status', 'database_read', 'sql_query'],
  supports: resource => resource.kind === 'mysql' || resource.kind === 'postgresql',
  describe: () => 'For MySQL/PostgreSQL, start with database_status for connection, slow-query, deadlock and row-lock wait counters, then use database_read sections slow_queries, locks, activity, tables, indexes and transactions; use sql_query only for one ad-hoc read-only SELECT/SHOW/EXPLAIN over any table. Prefer plain EXPLAIN on the real query shape; use EXPLAIN ANALYZE only for a bounded, safe SELECT when actual rows or timing are needed (still bounded by read-only transaction and statement timeout). For current lock waits use locks; for deadlock history, MySQL exposes the latest deadlock in SHOW ENGINE INNODB STATUS (LATEST DETECTED DEADLOCK, via sql_query) and PostgreSQL records deadlock details in its server log (host log_tail), while database_status gives counters. To answer questions from table data, first learn the schema (SHOW TABLES / information_schema.columns) and table sizes (database_read tables), then aggregate in SQL (COUNT/SUM/GROUP BY/date buckets) instead of fetching raw rows; for large datasets page with ORDER BY + LIMIT/OFFSET or split by time window across several calls and combine the partial results. Never SELECT * from a large table, and never infer totals from rows marked truncated. Never issue writes, locking reads or session termination. When a PostgreSQL resource has a configured schema, the session search_path is set to it and tables/indexes sections are scoped to it.',
  describeTool: () => `database_status (resourceId=<MySQL/PostgreSQL resource id from inventory>, connection overview); database_read (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=<section>); sql_query (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=one read-only statement over any table). database_read sections: ${DATABASE_READ_SECTIONS.join(', ')} (slow statements by total time, lock waits/blocked sessions, current sessions, table size/access/dead-tuple-fragment statistics, per-index usage and unused indexes, open/long-running/idle-in-transaction transactions). sql_query accepts exactly one SELECT, WITH, SHOW or EXPLAIN (MySQL also DESC/DESCRIBE) over any table or system view, without comments or multiple statements; results are bounded by a 15s statement timeout, 500 rows and about 6000 bytes and returned as {"rows":[...],"returned":n,"truncated":bool,"maxRows":500,"omittedRows"?:n,"note":"..."}. When truncated is true, aggregate in SQL, page with LIMIT/OFFSET, or narrow the time range instead of guessing from partial rows. Use a read-only database account: MySQL needs PROCESS and performance_schema read access for locks/processlist/transactions/index usage; PostgreSQL needs pg_monitor for all-session activity/locks and optionally pg_stat_statements for historical slow SQL. A PostgreSQL resource with a configured schema uses it as the session search_path; tables/indexes sections are scoped to that schema. Never write, lock, kill or terminate database sessions.`,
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
      if (resource.kind === 'mysql') {
        const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
        try {
          try {
            await db.query('SET SESSION MAX_EXECUTION_TIME = 15000');
            await db.query(`SET SESSION sql_select_limit = ${MAX_ROWS + 1}`);
            await db.query('START TRANSACTION READ ONLY');
            const [rows] = await db.query({ sql: query ?? "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Slow_queries','Connections','Aborted_connects','Uptime','Max_used_connections','Innodb_row_lock_current_waits','Innodb_row_lock_waits','Innodb_row_lock_time_avg','Innodb_row_lock_time_max')", timeout: 16000 });
            return boundSqlResult(rows);
          } catch (error) { throw formatSqlFailure('mysql', error); }
        } finally { db.destroy(); }
      }
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 15000, lock_timeout: 1000, query_timeout: 16000 });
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
