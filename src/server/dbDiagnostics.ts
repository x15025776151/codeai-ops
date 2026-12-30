import { DATABASE_READ_SECTIONS } from '../shared/contracts.js';
import type { SqlDialect } from './sqlGuard.js';

export type DatabaseSection = typeof DATABASE_READ_SECTIONS[number];

export const PG_STAT_STATEMENTS_AVAILABLE_SQL = "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS available";

export const PG_SLOW_QUERIES_FALLBACK_SQL = `SELECT pid, usename, datname, state, now() - query_start AS duration, wait_event_type, wait_event, left(query, 300) AS query
  FROM pg_stat_activity
 WHERE state <> 'idle' AND pid <> pg_backend_pid()
 ORDER BY query_start
 LIMIT 20`;

const SQL: Record<SqlDialect, Record<DatabaseSection, string>> = {
  mysql: {
    slow_queries: `SELECT DIGEST_TEXT AS query, COUNT_STAR AS exec_count,
       ROUND(SUM_TIMER_WAIT / 1000000000000, 3) AS total_sec,
       ROUND(AVG_TIMER_WAIT / 1000000000000, 3) AS avg_sec,
       ROUND(MAX_TIMER_WAIT / 1000000000000, 3) AS max_sec,
       SUM_ROWS_EXAMINED AS rows_examined, SUM_ROWS_SENT AS rows_sent,
       FIRST_SEEN, LAST_SEEN
  FROM performance_schema.events_statements_summary_by_digest
 WHERE DIGEST_TEXT IS NOT NULL
 ORDER BY SUM_TIMER_WAIT DESC
 LIMIT 10`,
    locks: `SELECT w.REQUESTING_ENGINE_TRANSACTION_ID AS waiting_trx,
       w.BLOCKING_ENGINE_TRANSACTION_ID AS blocking_trx,
       rl.OBJECT_SCHEMA, rl.OBJECT_NAME, rl.INDEX_NAME,
       rl.LOCK_TYPE AS waiting_lock_type, rl.LOCK_MODE AS waiting_lock_mode,
       rl.LOCK_DATA AS waiting_lock_data,
       bl.THREAD_ID AS blocking_thread, bl.LOCK_MODE AS blocking_lock_mode
  FROM performance_schema.data_lock_waits w
  JOIN performance_schema.data_locks rl ON rl.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
  JOIN performance_schema.data_locks bl ON bl.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
 LIMIT 50`,
    activity: `SELECT ID AS thread_id, USER AS user_name, HOST AS host, DB AS database_name,
       COMMAND AS command, TIME AS time_seconds, STATE AS state, LEFT(INFO, 300) AS query
  FROM information_schema.PROCESSLIST
 WHERE COMMAND <> 'Sleep'
 ORDER BY TIME DESC
 LIMIT 50`,
    tables: `SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name, ENGINE AS engine,
       TABLE_ROWS AS estimated_rows,
       ROUND(DATA_LENGTH / 1024 / 1024, 1) AS data_mb,
       ROUND(INDEX_LENGTH / 1024 / 1024, 1) AS index_mb,
       ROUND(DATA_FREE / 1024 / 1024, 1) AS free_mb,
       AUTO_INCREMENT AS auto_increment, UPDATE_TIME AS update_time
  FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
 ORDER BY DATA_LENGTH + INDEX_LENGTH DESC
 LIMIT 50`,
    indexes: `SELECT OBJECT_SCHEMA AS schema_name, OBJECT_NAME AS table_name, INDEX_NAME AS index_name,
       COUNT_STAR AS index_io, COUNT_READ AS index_reads,
       ROUND(SUM_TIMER_WAIT / 1000000000, 1) AS total_wait_ms
  FROM performance_schema.table_io_waits_summary_by_index_usage
 WHERE OBJECT_SCHEMA = DATABASE() AND INDEX_NAME IS NOT NULL
 ORDER BY COUNT_STAR ASC, SUM_TIMER_WAIT DESC
 LIMIT 50`,
    transactions: `SELECT t.trx_id, t.trx_state, t.trx_started,
       TIMESTAMPDIFF(SECOND, t.trx_started, NOW()) AS duration_sec,
       t.trx_wait_started, t.trx_mysql_thread_id AS thread_id,
       p.USER AS user_name, p.HOST AS host, p.DB AS database_name,
       t.trx_rows_locked, t.trx_rows_modified,
       LEFT(COALESCE(t.trx_query, p.INFO), 300) AS query
  FROM information_schema.INNODB_TRX t
  LEFT JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id
 ORDER BY t.trx_started
 LIMIT 50`,
  },
  postgresql: {
    slow_queries: `SELECT left(query, 300) AS query, calls,
       round(total_exec_time::numeric, 1) AS total_ms,
       round(mean_exec_time::numeric, 1) AS mean_ms,
       rows,
       round(100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0), 1) AS cache_hit_pct
  FROM pg_stat_statements
 ORDER BY total_exec_time DESC
 LIMIT 10`,
    locks: `SELECT a.pid AS waiting_pid, a.usename, a.state,
       now() - a.query_start AS waiting_duration,
       l.locktype, c.relname AS relation, l.mode,
       left(a.query, 300) AS waiting_query,
       pg_blocking_pids(a.pid) AS blocking_pids
  FROM pg_stat_activity a
  JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
  LEFT JOIN pg_class c ON c.oid = l.relation
 ORDER BY a.query_start
 LIMIT 50`,
    activity: `SELECT pid, usename, datname, client_addr, state,
       now() - query_start AS query_duration,
       wait_event_type, wait_event, left(query, 300) AS query
  FROM pg_stat_activity
 WHERE pid <> pg_backend_pid()
 ORDER BY query_start NULLS LAST
 LIMIT 50`,
    tables: `SELECT schemaname, relname AS table_name, n_live_tup, n_dead_tup,
       ROUND(100.0 * n_dead_tup / NULLIF(n_live_tup + n_dead_tup, 0), 1) AS dead_pct,
       seq_scan, idx_scan,
       round(pg_total_relation_size(relid) / 1024.0 / 1024.0, 1) AS total_mb,
       last_vacuum, last_autovacuum, last_analyze, last_autoanalyze
  FROM pg_stat_user_tables
 ORDER BY pg_total_relation_size(relid) DESC
 LIMIT 50`,
    indexes: `SELECT s.schemaname, s.relname AS table_name, s.indexrelname AS index_name,
       s.idx_scan, s.idx_tup_read, s.idx_tup_fetch,
       i.indisunique,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS index_size
  FROM pg_stat_user_indexes s
  JOIN pg_index i ON i.indexrelid = s.indexrelid
 ORDER BY s.idx_scan ASC, pg_relation_size(s.indexrelid) DESC
 LIMIT 50`,
    transactions: `SELECT pid, usename, datname, state, backend_type,
       now() - xact_start AS xact_duration,
       now() - query_start AS query_duration,
       wait_event_type, wait_event, left(query, 300) AS query
  FROM pg_stat_activity
 WHERE xact_start IS NOT NULL AND pid <> pg_backend_pid()
 ORDER BY xact_start
 LIMIT 50`,
  },
};

export function databaseSectionSql(section: string | undefined, dialect: SqlDialect, schema?: string): string {
  const normalized = (section ?? '').trim().toLowerCase();
  if (!(DATABASE_READ_SECTIONS as readonly string[]).includes(normalized)) {
    throw new Error(`database_read requires one section: ${DATABASE_READ_SECTIONS.join(', ')}`);
  }
  const sql = SQL[dialect][normalized as DatabaseSection];
  if (dialect !== 'postgresql' || !schema) return sql;
  const literal = `'${schema.replace(/'/g, "''")}'`;
  if (normalized === 'tables') return sql.replace('FROM pg_stat_user_tables\n ORDER BY', `FROM pg_stat_user_tables\n WHERE schemaname = ${literal}\n ORDER BY`);
  if (normalized === 'indexes') return sql.replace(' ORDER BY s.idx_scan', ` WHERE s.schemaname = ${literal}\n ORDER BY s.idx_scan`);
  return sql;
}

/** 单条只读 SQL 语句的超时毫秒数：默认 60s，可由 CODEAI_OPS_SQL_TIMEOUT_MS 覆盖（正整数毫秒，非法值回退默认）。 */
export const DEFAULT_SQL_TIMEOUT_MS = 60_000;
/** 串行分片聚合（sql_chunked_query）的总墙钟超时毫秒数：默认 5 分钟，可由 CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS 覆盖。 */
export const DEFAULT_SQL_CHUNKED_TIMEOUT_MS = 300_000;

function parsePositiveEnvMs(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function sqlTimeoutMs(): number {
  return parsePositiveEnvMs('CODEAI_OPS_SQL_TIMEOUT_MS', DEFAULT_SQL_TIMEOUT_MS);
}
export function sqlChunkedTimeoutMs(): number {
  return parsePositiveEnvMs('CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS', DEFAULT_SQL_CHUNKED_TIMEOUT_MS);
}
/** 面向模型与报错文案的秒数标签，如 "60s"。 */
export function sqlTimeoutLabel(): string {
  return `${Math.round(sqlTimeoutMs() / 1000)}s`;
}

export function sqlTimeoutNote(): string {
  return `Statement exceeded the ${sqlTimeoutLabel()} read-only timeout. Narrow it: aggregate in SQL (COUNT/SUM/GROUP BY), narrow the time range, add ORDER BY ... LIMIT/OFFSET, or start with a COUNT(*) to size the dataset.`;
}

export function isSqlTimeoutError(dialect: SqlDialect, error: unknown): boolean {
  const failure = error as { code?: string; errno?: number; message?: string } | undefined;
  const message = failure?.message ?? String(error);
  return dialect === 'mysql'
    ? failure?.errno === 3024 || /maximum statement execution time/i.test(message)
    : failure?.code === '57014' || /statement timeout|canceling statement/i.test(message);
}

/** MySQL 5.7/8.0 常见易被误用作列名或别名的保留字，用于在 1064 报错时给出反引号修复指引。 */
const MYSQL_RESERVED_KEYWORDS = new Set([
  'group', 'groups', 'load', 'order', 'key', 'keys', 'rank', 'dense_rank', 'rows', 'range',
  'index', 'condition', 'usage', 'system', 'window', 'lead', 'lag', 'match', 'repeat',
  'read', 'write', 'check', 'desc', 'default', 'distinct', 'div', 'explain', 'fetch',
  'force', 'from', 'having', 'in', 'inner', 'interval', 'into', 'join', 'leading', 'left',
  'like', 'limit', 'lock', 'mod', 'natural', 'not', 'on', 'option', 'or', 'outer', 'over',
  'partition', 'primary', 'regexp', 'right', 'schema', 'select', 'separator', 'set', 'show',
  'sql', 'table', 'then', 'to', 'trailing', 'union', 'unique', 'unsigned', 'use', 'using',
  'values', 'when', 'where', 'while', 'with', 'xor',
]);

/** 把语句超时与 MySQL 语法差异（5.7 CTE/窗口函数、保留字未加反引号）包装成带行动指引的错误；其它数据库错误原样返回。 */
export function formatSqlFailure(dialect: SqlDialect, error: unknown, sql?: string) {
  const failure = error as { code?: string; errno?: number; message?: string } | undefined;
  const message = failure?.message ?? String(error);
  if (isSqlTimeoutError(dialect, error)) {
    return new Error(`SQL query timed out: ${message}. ${sqlTimeoutNote()}`);
  }
  if (dialect === 'mysql' && (failure?.errno === 1064 || /syntax to use near/i.test(message))) {
    const usesCteOrWindow = sql ? /^\s*WITH\b/i.test(sql) || /\bOVER\s*\(/i.test(sql) : /near ['"`](WITH|OVER)\b/i.test(message);
    if (usesCteOrWindow) {
      return new Error(`${message}. Note: MySQL 5.7 does not support CTEs (WITH) or window functions (OVER); rewrite using derived tables / subqueries and GROUP BY.`);
    }
    const nearMatch = /syntax to use near ['"]([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(message);
    const nearToken = nearMatch?.[1];
    if (nearToken && MYSQL_RESERVED_KEYWORDS.has(nearToken.toLowerCase())) {
      return new Error(`${message}. Note: \`${nearToken}\` is a MySQL reserved keyword; wrap column names or aliases in backticks (e.g. \`${nearToken}\`).`);
    }
  }
  return error instanceof Error ? error : new Error(message);
}
