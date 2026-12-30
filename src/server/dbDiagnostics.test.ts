import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DATABASE_READ_SECTIONS } from '../shared/contracts.js';
import { databaseSectionSql, formatSqlFailure, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL, sqlChunkedTimeoutMs, sqlTimeoutLabel, sqlTimeoutMs } from './dbDiagnostics.js';

test('maps every database section for both dialects to read-only queries', () => {
  const expected = {
    mysql: {
      slow_queries: /performance_schema\.events_statements_summary_by_digest/,
      locks: /performance_schema\.data_lock_waits/,
      activity: /information_schema\.PROCESSLIST/,
      tables: /DATA_FREE[\s\S]*information_schema\.TABLES/,
      indexes: /table_io_waits_summary_by_index_usage/,
      transactions: /INNODB_TRX/,
    },
    postgresql: {
      slow_queries: /pg_stat_statements/,
      locks: /pg_locks/,
      activity: /pg_stat_activity/,
      tables: /dead_pct[\s\S]*pg_stat_user_tables/,
      indexes: /pg_stat_user_indexes/,
      transactions: /pg_stat_activity[\s\S]*xact_start/,
    },
  };
  for (const dialect of ['mysql', 'postgresql'] as const) {
    for (const section of DATABASE_READ_SECTIONS) assert.match(databaseSectionSql(section, dialect), expected[dialect][section]);
  }
  for (const query of [PG_STAT_STATEMENTS_AVAILABLE_SQL, PG_SLOW_QUERIES_FALLBACK_SQL]) assert.match(query, /^\s*SELECT/i);
});

test('rejects unknown or missing sections', () => {
  assert.throws(() => databaseSectionSql(undefined, 'mysql'), /requires one section/);
  assert.throws(() => databaseSectionSql('schema', 'postgresql'), /requires one section/);
  assert.equal(databaseSectionSql(' SLOW_QUERIES ', 'mysql'), databaseSectionSql('slow_queries', 'mysql'));
});

test('scopes PostgreSQL tables and indexes to the configured schema', () => {
  assert.match(databaseSectionSql('tables', 'postgresql', 'sales'), /FROM pg_stat_user_tables\n WHERE schemaname = 'sales'\n ORDER BY/);
  assert.match(databaseSectionSql('indexes', 'postgresql', 'sales'), /WHERE s\.schemaname = 'sales'\n ORDER BY s\.idx_scan/);
  assert.equal(databaseSectionSql('activity', 'postgresql', 'sales'), databaseSectionSql('activity', 'postgresql'));
  assert.equal(databaseSectionSql('tables', 'mysql', 'sales'), databaseSectionSql('tables', 'mysql'));
  assert.match(databaseSectionSql('tables', 'postgresql', "o'neil"), /schemaname = 'o''neil'/);
});

test('formats SQL statement timeouts with an actionable hint and passes other errors through', () => {
  const previous = process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
  try {
    delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    const mysql = formatSqlFailure('mysql', Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { errno: 3024 }));
    assert.match(mysql.message, /SQL query timed out: .*maximum statement execution time.*60s.*aggregate in SQL/i);
    const pg = formatSqlFailure('postgresql', Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    assert.match(pg.message, /SQL query timed out: .*statement timeout.*60s.*aggregate in SQL/i);
    const other = formatSqlFailure('mysql', new Error('Unknown column'));
    assert.equal(other.message, 'Unknown column');
    const mysql57Cte = formatSqlFailure('mysql', Object.assign(new Error("You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'cte AS (SELECT 1)'"), { errno: 1064 }), 'WITH cte AS (SELECT 1) SELECT * FROM cte');
    assert.match(mysql57Cte.message, /MySQL 5\.7 does not support CTEs/);
    const reservedGroup = formatSqlFailure('mysql', Object.assign(new Error("You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'group AS grp, created_at FROM logs' at line 1"), { errno: 1064 }), 'SELECT group AS grp, created_at FROM logs');
    assert.match(reservedGroup.message, /`group` is a MySQL reserved keyword; wrap column names or aliases in backticks/);
    const reservedLoad = formatSqlFailure('mysql', Object.assign(new Error("You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'load FROM logs' at line 1"), { errno: 1064 }), 'SELECT COUNT(*) AS load FROM logs');
    assert.match(reservedLoad.message, /`load` is a MySQL reserved keyword/);
    const plainSyntax = formatSqlFailure('mysql', Object.assign(new Error("You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'foobar FROM logs' at line 1"), { errno: 1064 }), 'SELECT foobar FROM logs');
    assert.doesNotMatch(plainSyntax.message, /reserved keyword/);
    process.env.CODEAI_OPS_SQL_TIMEOUT_MS = '90000';
    assert.match(formatSqlFailure('mysql', Object.assign(new Error('maximum statement execution time exceeded'), { errno: 3024 })).message, /90s/);
  } finally {
    if (previous === undefined) delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    else process.env.CODEAI_OPS_SQL_TIMEOUT_MS = previous;
  }
});

test('sqlChunkedTimeoutMs defaults to 300s and honors CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS', () => {
  const previous = process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS;
  try {
    delete process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS;
    assert.equal(sqlChunkedTimeoutMs(), 300_000);
    process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS = '480000';
    assert.equal(sqlChunkedTimeoutMs(), 480_000);
    for (const bad of ['abc', '', '0', '-10']) {
      process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS = bad;
      assert.equal(sqlChunkedTimeoutMs(), 300_000);
    }
  } finally {
    if (previous === undefined) delete process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS;
    else process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS = previous;
  }
});

test('sqlTimeoutMs defaults to 60s and honors CODEAI_OPS_SQL_TIMEOUT_MS', () => {
  const previous = process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
  try {
    delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    assert.equal(sqlTimeoutMs(), 60_000);
    process.env.CODEAI_OPS_SQL_TIMEOUT_MS = '90000';
    assert.equal(sqlTimeoutMs(), 90_000);
    assert.equal(sqlTimeoutLabel(), '90s');
    for (const bad of ['abc', '', '0', '-5']) {
      process.env.CODEAI_OPS_SQL_TIMEOUT_MS = bad;
      assert.equal(sqlTimeoutMs(), 60_000, `invalid value "${bad}" falls back to default`);
    }
  } finally {
    if (previous === undefined) delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    else process.env.CODEAI_OPS_SQL_TIMEOUT_MS = previous;
  }
});
