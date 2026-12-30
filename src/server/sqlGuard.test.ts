import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardReadOnlySql } from './sqlGuard.js';

test('allows one read-only statement over any table or system view', () => {
  assert.equal(guardReadOnlySql('SELECT * FROM incident_records LIMIT 5', 'mysql'), 'SELECT * FROM incident_records LIMIT 5');
  assert.equal(guardReadOnlySql('select id from orders;  ', 'postgresql'), 'select id from orders');
  assert.equal(guardReadOnlySql('WITH x AS (SELECT 1 AS n) SELECT * FROM x', 'postgresql'), 'WITH x AS (SELECT 1 AS n) SELECT * FROM x');
  assert.equal(guardReadOnlySql('SHOW FULL PROCESSLIST', 'mysql'), 'SHOW FULL PROCESSLIST');
  assert.equal(guardReadOnlySql('SHOW CREATE TABLE incident_records', 'mysql'), 'SHOW CREATE TABLE incident_records');
  assert.equal(guardReadOnlySql('EXPLAIN SELECT * FROM pg_stat_activity', 'postgresql'), 'EXPLAIN SELECT * FROM pg_stat_activity');
  assert.equal(guardReadOnlySql('DESCRIBE incident_records', 'mysql'), 'DESCRIBE incident_records');
  assert.equal(
    guardReadOnlySql('SELECT id,\n       status\n  FROM incident_records\n ORDER BY id', 'postgresql'),
    'SELECT id,\n       status\n  FROM incident_records\n ORDER BY id',
  );
});

test('rejects writes, multiple statements, comments and locking reads', () => {
  for (const query of [
    'SELECT 1; DROP TABLE x',
    'SELECT id FROM a; SELECT id FROM b',
    'SELECT * FROM t -- hi',
    'SELECT * FROM t /* hi */',
    'SELECT * FROM t # hi',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR SHARE',
    'SELECT * FROM t LOCK IN SHARE MODE',
    'SELECT * INTO OUTFILE "/tmp/x" FROM t',
  ]) assert.throws(() => guardReadOnlySql(query, 'postgresql'));
});

test('rejects dangerous session and file functions', () => {
  assert.throws(() => guardReadOnlySql('SELECT pg_terminate_backend(pid) FROM pg_stat_activity', 'postgresql'));
  assert.throws(() => guardReadOnlySql("SELECT pg_read_file('/etc/passwd')", 'postgresql'));
  assert.throws(() => guardReadOnlySql("SELECT LOAD_FILE('/etc/passwd')", 'mysql'));
});

test('only allows dialect-appropriate statement types', () => {
  assert.throws(() => guardReadOnlySql('DESCRIBE t', 'postgresql'));
  assert.throws(() => guardReadOnlySql('KILL 12', 'mysql'));
  assert.throws(() => guardReadOnlySql('', 'mysql'));
  assert.ok(guardReadOnlySql(`SELECT ${'a'.repeat(3000)}`, 'mysql').startsWith('SELECT '));
  assert.throws(() => guardReadOnlySql(`SELECT ${'a'.repeat(8001)}`, 'mysql'));
});
