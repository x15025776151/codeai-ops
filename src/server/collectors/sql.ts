import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { DATABASE_READ_SECTIONS } from '../../shared/contracts.js';
import { databaseSectionSql, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL } from '../dbDiagnostics.js';
import { guardReadOnlySql } from '../sqlGuard.js';
import { openResourceConnection } from './connection.js';
import type { Collector } from './types.js';

const MAX_ROWS = 500;
function boundRows(rows: unknown) {
  return Array.isArray(rows) ? rows.slice(0, MAX_ROWS) : rows;
}

export const sqlCollector: Collector = {
  id: 'sql',
  operations: ['database_status', 'database_read', 'sql_query'],
  supports: resource => resource.kind === 'mysql' || resource.kind === 'postgresql',
  describe: () => 'For MySQL/PostgreSQL, start with database_status for connection, slow-query, deadlock and row-lock wait counters, then use database_read sections slow_queries, locks, activity, tables, indexes and transactions; use sql_query only for one ad-hoc read-only SELECT/SHOW/EXPLAIN over any table. Prefer plain EXPLAIN on the real query shape; use EXPLAIN ANALYZE only for a bounded, safe SELECT when actual rows or timing are needed (still bounded by read-only transaction and statement timeout). For current lock waits use locks; for deadlock history, MySQL exposes the latest deadlock in SHOW ENGINE INNODB STATUS (LATEST DETECTED DEADLOCK, via sql_query) and PostgreSQL records deadlock details in its server log (host log_tail), while database_status gives counters. Never issue writes, locking reads or session termination.',
  describeTool: () => `database_status (resourceId=<MySQL/PostgreSQL resource id from inventory>, connection overview); database_read (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=<section>); sql_query (resourceId=<MySQL/PostgreSQL resource id from inventory>, argument=one read-only statement over any table). database_read sections: ${DATABASE_READ_SECTIONS.join(', ')} (slow statements by total time, lock waits/blocked sessions, current sessions, table size/access/dead-tuple-fragment statistics, per-index usage and unused indexes, open/long-running/idle-in-transaction transactions). sql_query accepts exactly one SELECT, WITH, SHOW or EXPLAIN (MySQL also DESC/DESCRIBE) over any table or system view, without comments or multiple statements; results are bounded by a 15s statement timeout and 500 rows. Use a read-only database account: MySQL needs PROCESS and performance_schema read access for locks/processlist/transactions/index usage; PostgreSQL needs pg_monitor for all-session activity/locks and optionally pg_stat_statements for historical slow SQL. Never write, lock, kill or terminate database sessions.`,
  async collect(project, input, secrets, signal) {
    const resource = project.resources.find(entry => entry.id === input.resourceId);
    if (!resource || (resource.kind !== 'mysql' && resource.kind !== 'postgresql')) throw new Error('Resource does not belong to this project');
    if (resource.via && !project.resources.some(entry => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
    const dialect = resource.kind === 'mysql' ? 'mysql' : 'postgresql';
    let query: string | undefined;
    let section: string | undefined;
    if (input.operation === 'sql_query') query = guardReadOnlySql(input.argument ?? '', dialect);
    if (input.operation === 'database_read') {
      section = input.argument;
      query = databaseSectionSql(section, dialect);
    }
    const password = await secrets.get(resource.id);
    const connection = await openResourceConnection(project, resource, secrets, signal);
    try {
      if (resource.kind === 'mysql') {
        const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
        try {
          await db.query('SET SESSION MAX_EXECUTION_TIME = 15000');
          await db.query(`SET SESSION sql_select_limit = ${MAX_ROWS}`);
          await db.query('START TRANSACTION READ ONLY');
          const [rows] = await db.query({ sql: query ?? "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Slow_queries','Connections','Aborted_connects','Uptime','Max_used_connections','Innodb_row_lock_current_waits','Innodb_row_lock_waits','Innodb_row_lock_time_avg','Innodb_row_lock_time_max')", timeout: 16000 });
          return JSON.stringify(boundRows(rows));
        } finally { db.destroy(); }
      }
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 15000, lock_timeout: 1000, query_timeout: 16000 });
      db.on('error', () => undefined);
      try {
        await db.connect();
        await db.query('BEGIN READ ONLY');
        let sql = query ?? 'SELECT numbackends, xact_commit, xact_rollback, blks_hit, blks_read, deadlocks FROM pg_stat_database WHERE datname = current_database()';
        if (section === 'slow_queries') {
          const available = await db.query(PG_STAT_STATEMENTS_AVAILABLE_SQL);
          if (available.rows[0]?.available !== true) sql = PG_SLOW_QUERIES_FALLBACK_SQL;
        }
        return JSON.stringify(boundRows((await db.query(sql)).rows));
      } finally { await db.end().catch(() => undefined); }
    } finally { connection.close(); }
  },
};
