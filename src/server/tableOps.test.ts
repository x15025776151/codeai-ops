import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResultTable } from '../shared/contracts.js';
import { boundTable, inferColumns, isResultTable, renderTableExcerpt, rowsToMatrix } from './tableOps.js';

const table = (rows: ResultTable['rows'], columns: ResultTable['columns'] = [{ name: 'n', type: 'number' }]): ResultTable => ({ columns, rows, truncated: false });

test('isResultTable accepts a well-formed table and rejects strings or malformed rows', () => {
  assert.equal(isResultTable(table([[1], [2]])), true);
  assert.equal(isResultTable('{"rows":[]}'), false);
  assert.equal(isResultTable({ columns: [], rows: [], truncated: false }), false);
  assert.equal(isResultTable({ columns: [{ name: 'a', type: 'number' }], rows: [['x']], truncated: false }), true);
  assert.equal(isResultTable({ columns: [{ name: 'a', type: 'nope' }], rows: [], truncated: false }), false);
});

test('renderTableExcerpt renders time columns as ISO strings and column names only', () => {
  const text = renderTableExcerpt(table([[1700000000000, 5]], [{ name: 'time', type: 'time' }, { name: 'p99', type: 'number' }]), 4096);
  const parsed = JSON.parse(text) as { columns: string[]; rows: unknown[][]; truncated: boolean };
  assert.deepEqual(parsed.columns, ['time', 'p99']);
  assert.equal(parsed.rows[0][0], new Date(1700000000000).toISOString());
  assert.equal(parsed.rows[0][1], 5);
  assert.equal(parsed.truncated, false);
});

test('renderTableExcerpt appends the truncation marker when over the byte budget', () => {
  const rows = Array.from({ length: 200 }, (_, index) => [index, `payload-${index}-${'x'.repeat(40)}`]);
  const text = renderTableExcerpt(table(rows, [{ name: 'id', type: 'number' }, { name: 'payload', type: 'string' }]), 600);
  assert.ok(Buffer.byteLength(text) <= 600, `excerpt is ${Buffer.byteLength(text)} bytes`);
  assert.ok(text.endsWith('\n[OUTPUT TRUNCATED]'));
});

test('renderTableExcerpt redacts secrets inside string cells', () => {
  const text = renderTableExcerpt(table([['password=hunter2']], [{ name: 'cfg', type: 'string' }]), 4096);
  assert.ok(!text.includes('hunter2'));
  assert.ok(text.includes('[REDACTED]'));
});

test('boundTable keeps a small table intact', () => {
  const output = boundTable(table([[1], [2]]));
  assert.deepEqual(output.rows, [[1], [2]]);
  assert.equal(output.truncated, false);
  assert.equal(output.note, undefined);
});

test('boundTable halves rows to fit the byte budget and reports omittedRows', () => {
  const rows = Array.from({ length: 1000 }, (_, index) => [index, 'y'.repeat(100)]);
  const input = table(rows, [{ name: 'id', type: 'number' }, { name: 'payload', type: 'string' }]);
  const output = boundTable(input, 4000);
  assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 4000, `table is ${Buffer.byteLength(JSON.stringify(output))} bytes`);
  assert.equal(output.truncated, true);
  assert.ok(output.rows.length > 0 && output.rows.length < rows.length);
  const omitted = Number(/omittedRows=(\d+)/.exec(output.note ?? '')?.[1]);
  assert.equal(omitted + output.rows.length, rows.length);
});

test('boundTable preserves a pre-existing truncated flag and note', () => {
  const input: ResultTable = { columns: [{ name: 'a', type: 'number' }], rows: [[1]], truncated: true, note: 'capped at 500 rows' };
  const output = boundTable(input);
  assert.equal(output.truncated, true);
  assert.equal(output.note, 'capped at 500 rows');
});

test('boundTable redacts string cells before measuring', () => {
  const input = table([['token=abcdefghij']], [{ name: 'cfg', type: 'string' }]);
  const output = boundTable(input);
  assert.equal(output.rows[0][0], 'token=[REDACTED]');
});

test('boundTable keeps at least one row even when a single row exceeds the budget', () => {
  const input = table([['z'.repeat(500)]], [{ name: 'big', type: 'string' }]);
  const output = boundTable(input, 10);
  assert.equal(output.rows.length, 1);
  assert.equal(output.truncated, true);
});

test('inferColumns derives types from the first non-null value per column', () => {
  const columns = inferColumns([{ a: 1, b: 'x', c: true, d: null }, { d: 3 }]);
  assert.deepEqual(columns, [
    { name: 'a', type: 'number' },
    { name: 'b', type: 'string' },
    { name: 'c', type: 'boolean' },
    { name: 'd', type: 'number' },
  ]);
  assert.deepEqual(inferColumns([]), []);
  assert.deepEqual(inferColumns([{ d: null }]), [{ name: 'd', type: 'null' }]);
});

test('rowsToMatrix projects objects onto the column order and serialises nested values', () => {
  const columns = inferColumns([{ id: 1, meta: { ok: true }, none: null }]);
  const matrix = rowsToMatrix([{ id: 1, meta: { ok: true }, none: null }], columns);
  assert.deepEqual(matrix, [[1, '{"ok":true}', null]]);
});
