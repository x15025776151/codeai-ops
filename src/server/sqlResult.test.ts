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

test('boundSqlResult returns a result table with inferred columns and matrix rows', () => {
  const previous = process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
  delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
  try {
    const table = boundSqlResult([{ id: 1, name: 'a', ok: true, meta: null }]);
    assert.deepEqual(table.columns, [
      { name: 'id', type: 'number' },
      { name: 'name', type: 'string' },
      { name: 'ok', type: 'boolean' },
      { name: 'meta', type: 'null' },
    ]);
    assert.deepEqual(table.rows, [[1, 'a', true, null]]);
    assert.equal(table.truncated, false);
    assert.match(table.note!, /60s per statement/);
  } finally {
    if (previous === undefined) delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    else process.env.CODEAI_OPS_SQL_TIMEOUT_MS = previous;
  }
});

test('boundSqlResult marks row overflow as truncated and records omittedRows in the note', () => {
  const rows = Array.from({ length: MAX_ROWS + 120 }, (_, index) => ({ id: index }));
  const table = boundSqlResult(rows);
  assert.equal(table.rows.length, MAX_ROWS);
  assert.equal(table.truncated, true);
  assert.match(table.note!, /omittedRows=120/);
  assert.match(table.note!, /aggregation/i);
});

test('boundSqlResult keeps small results intact and not flagged as truncated', () => {
  const table = boundSqlResult([{ count: 3 }]);
  assert.deepEqual(table.rows, [[3]]);
  assert.equal(table.truncated, false);
  assert.doesNotMatch(table.note!, /omittedRows/);
});

test('boundSqlResult trims rows to stay within the byte budget and stays a valid table', () => {
  // 500 行 × ~300 字节 ≈ 150KB，超过 48000 预算，必须触发按行二分。
  const rows = Array.from({ length: MAX_ROWS }, (_, index) => ({ id: index, payload: 'x'.repeat(300) }));
  const table = boundSqlResult(rows);
  assert.ok(Buffer.byteLength(JSON.stringify(table)) <= SQL_RESULT_MAX_BYTES, `table is ${Buffer.byteLength(JSON.stringify(table))} bytes`);
  assert.equal(table.truncated, true);
  assert.ok(table.rows.length > 0 && table.rows.length < rows.length);
  const omitted = Number(/omittedRows=(\d+)/.exec(table.note ?? '')?.[1]);
  assert.equal(omitted, rows.length - table.rows.length);
});

test('boundSqlResult keeps one row when a single row exceeds the byte budget', () => {
  const table = boundSqlResult([{ blob: 'z'.repeat(2000) }], 10);
  assert.equal(table.rows.length, 1);
  assert.equal(table.truncated, true);
});
