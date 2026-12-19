import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DATABASE_READ_SECTIONS } from '../shared/contracts.js';
import { databaseSectionSql, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL } from './dbDiagnostics.js';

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
