import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundSqlResult, boundedQuerySql, MAX_ROWS, SQL_RESULT_MAX_BYTES } from './collectors/sql.js';

test('boundedQuerySql pushes the row limit down only for PostgreSQL row queries', () => {
  assert.equal(boundedQuerySql('postgresql', 'SELECT * FROM orders'), `SELECT * FROM (SELECT * FROM orders) AS _ops_q LIMIT ${MAX_ROWS + 1}`);
  assert.equal(boundedQuerySql('postgresql', 'WITH t AS (SELECT 1) SELECT * FROM t;'), `SELECT * FROM (WITH t AS (SELECT 1) SELECT * FROM t) AS _ops_q LIMIT ${MAX_ROWS + 1}`);
  assert.equal(boundedQuerySql('postgresql', 'SHOW TABLES'), 'SHOW TABLES');
  assert.equal(boundedQuerySql('postgresql', 'EXPLAIN SELECT 1'), 'EXPLAIN SELECT 1');
  assert.equal(boundedQuerySql('mysql', 'SELECT * FROM orders'), 'SELECT * FROM orders');
});

test('boundSqlResult marks row overflow as truncated instead of dropping rows silently', () => {
  const rows = Array.from({ length: MAX_ROWS + 120 }, (_, index) => ({ id: index }));
  const parsed = JSON.parse(boundSqlResult(rows)) as { rows: unknown[]; returned: number; truncated: boolean; omittedRows?: number; note: string };
  assert.equal(parsed.returned, MAX_ROWS);
  assert.equal(parsed.rows.length, MAX_ROWS);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.omittedRows, 120);
  assert.match(parsed.note, /aggregation/i);
});

test('boundSqlResult keeps small results intact and not flagged as truncated', () => {
  const parsed = JSON.parse(boundSqlResult([{ count: 3 }])) as { rows: unknown[]; returned: number; truncated: boolean; omittedRows?: number };
  assert.deepEqual(parsed.rows, [{ count: 3 }]);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.omittedRows, undefined);
});

test('boundSqlResult trims rows to stay within the byte budget and keeps the JSON valid', () => {
  const rows = Array.from({ length: MAX_ROWS }, (_, index) => ({ id: index, payload: 'x'.repeat(80) }));
  const text = boundSqlResult(rows);
  assert.ok(Buffer.byteLength(text) <= SQL_RESULT_MAX_BYTES, `result is ${Buffer.byteLength(text)} bytes`);
  const parsed = JSON.parse(text) as { rows: unknown[]; returned: number; truncated: boolean; omittedRows?: number };
  assert.equal(parsed.truncated, true);
  assert.ok(parsed.rows.length > 0 && parsed.rows.length < rows.length);
  assert.equal(parsed.omittedRows, rows.length - parsed.rows.length);
});
