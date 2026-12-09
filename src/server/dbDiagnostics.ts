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
       AUTO_INCREMENT AS auto_increment, UPDATE_TIME AS update_time
  FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
 ORDER BY DATA_LENGTH + INDEX_LENGTH DESC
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
       seq_scan, idx_scan,
       round(pg_total_relation_size(relid) / 1024.0 / 1024.0, 1) AS total_mb,
       last_vacuum, last_autovacuum, last_analyze, last_autoanalyze
  FROM pg_stat_user_tables
 ORDER BY pg_total_relation_size(relid) DESC
 LIMIT 50`,
  },
};

export function databaseSectionSql(section: string | undefined, dialect: SqlDialect): string {
  const normalized = (section ?? '').trim().toLowerCase();
  if (!(DATABASE_READ_SECTIONS as readonly string[]).includes(normalized)) {
    throw new Error(`database_read requires one section: ${DATABASE_READ_SECTIONS.join(', ')}`);
  }
  return SQL[dialect][normalized as DatabaseSection];
}
