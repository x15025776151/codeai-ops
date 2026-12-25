import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnalyzeInput, ResultColumn, ResultTable } from '../shared/contracts.js';
import { applyAnalyze, describeAnalyzeTool } from './analysis.js';

const columns: ResultColumn[] = [
  { name: 'region', type: 'string' }, { name: 'status', type: 'string' }, { name: 'latency', type: 'number' }, { name: 'day', type: 'string' },
];
const make = (rows: ResultTable['rows']): ResultTable => ({ columns, rows, truncated: false });
const input = (patch: Partial<AnalyzeInput>): AnalyzeInput => ({ evidenceId: '00000000-0000-4000-8000-000000000000', action: 'filter', limit: 500, ...patch });

const sample = make([
  ['east', 'ok', 10, 'mon'], ['east', 'error', 50, 'mon'], ['west', 'ok', 20, 'mon'], ['west', 'error', 80, 'mon'],
  ['east', 'ok', 12, 'tue'], ['east', 'error', 60, 'tue'], ['west', 'ok', 22, 'tue'],
]);

test('filter keeps only matching rows and preserves the original columns', () => {
  const out = applyAnalyze(sample, input({ action: 'filter', filters: [{ field: 'status', op: '=', value: 'error' }] }));
  assert.deepEqual(out.columns, columns);
  assert.deepEqual(out.rows, [['east', 'error', 50, 'mon'], ['west', 'error', 80, 'mon'], ['east', 'error', 60, 'tue']]);
  assert.equal(out.truncated, false);
});

test('filter supports numeric comparison, in, isNull and notNull', () => {
  const table = make([['a', 1, null], ['b', 5, 'x'], ['c', 9, 'y']]);
  const narrow: ResultColumn[] = [{ name: 'k', type: 'string' }, { name: 'v', type: 'number' }, { name: 'opt', type: 'string' }];
  const typed: ResultTable = { columns: narrow, rows: table.rows, truncated: false };
  assert.deepEqual(applyAnalyze(typed, input({ action: 'filter', filters: [{ field: 'v', op: '>', value: 1 }] })).rows, [['b', 5, 'x'], ['c', 9, 'y']]);
  assert.deepEqual(applyAnalyze(typed, input({ action: 'filter', filters: [{ field: 'k', op: 'in', value: ['a', 'c'] }] })).rows, [['a', 1, null], ['c', 9, 'y']]);
  assert.deepEqual(applyAnalyze(typed, input({ action: 'filter', filters: [{ field: 'opt', op: 'isNull' }] })).rows, [['a', 1, null]]);
  assert.deepEqual(applyAnalyze(typed, input({ action: 'filter', filters: [{ field: 'opt', op: 'notNull' }] })).rows.length, 2);
});

test('aggregate groups rows and computes count and avg with custom names', () => {
  const out = applyAnalyze(sample, input({
    action: 'aggregate', groupBy: ['region'],
    metrics: [{ fn: 'count', as: 'total' }, { fn: 'avg', column: 'latency', as: 'avg_latency' }],
    orderBy: [{ column: 'region', direction: 'asc' }],
  }));
  assert.deepEqual(out.columns, [{ name: 'region', type: 'string' }, { name: 'total', type: 'number' }, { name: 'avg_latency', type: 'number' }]);
  // east: 10/50/12/60 → 4 行 avg 33；west: 20/80/22 → 3 行 avg 122/3
  assert.deepEqual(out.rows, [['east', 4, 33], ['west', 3, 122 / 3]]);
});

test('aggregate without groupBy collapses to a single total row', () => {
  const out = applyAnalyze(sample, input({ action: 'aggregate', metrics: [{ fn: 'count' }, { fn: 'max', column: 'latency' }, { fn: 'p50', column: 'latency' }] }));
  assert.deepEqual(out.columns, [{ name: 'count_rows0', type: 'number' }, { name: 'max_latency', type: 'number' }, { name: 'p50_latency', type: 'number' }]);
  assert.deepEqual(out.rows, [[7, 80, 22]]);
});

test('compare uses the first group in key order as baseline and emits deltaPct', () => {
  const out = applyAnalyze(sample, input({
    action: 'compare', groupBy: ['region'], metrics: [{ fn: 'avg', column: 'latency', as: 'avg_latency' }],
  }));
  assert.deepEqual(out.columns.map(column => column.name), ['region', 'avg_latency', 'avg_latency_baseline', 'avg_latency_deltaPct']);
  // east 是字典序首组即基准（avg 33）：自身 deltaPct=0；west avg 122/3 相对 33 的变化
  assert.deepEqual(out.rows[0], ['east', 33, 33, 0]);
  assert.equal(out.rows[1][1], 122 / 3);
  assert.equal(out.rows[1][2], 33);
  assert.equal(out.rows[1][3], 23.23);
  assert.match(out.note!, /baseline group/);
});

test('compare respects orderBy when picking the baseline group', () => {
  const out = applyAnalyze(sample, input({
    action: 'compare', groupBy: ['region'], metrics: [{ fn: 'count', as: 'total' }],
    orderBy: [{ column: 'region', direction: 'desc' }],
  }));
  // desc 时首组是 west（count 3）即基准；east count 4 相对 3 的变化 = +33.33%
  assert.deepEqual(out.rows[0], ['west', 3, 3, 0]);
  assert.deepEqual(out.rows[1], ['east', 4, 3, 33.33]);
});

test('aggregate and compare ignore non-numeric cells in numeric columns', () => {
  const mixed: ResultTable = { columns: [{ name: 'g', type: 'string' }, { name: 'v', type: 'number' }], rows: [['a', 1], ['a', 'n/a'], ['a', null], ['a', 3]], truncated: false };
  const out = applyAnalyze(mixed, input({ action: 'aggregate', groupBy: ['g'], metrics: [{ fn: 'sum', column: 'v' }, { fn: 'count', column: 'v' }] }));
  assert.deepEqual(out.rows, [['a', 4, 4]]);
});

test('unknown column errors list the available columns', () => {
  assert.throws(() => applyAnalyze(sample, input({ action: 'filter', filters: [{ field: 'nope', op: '=', value: 1 }] })), /column "nope" not found; available: region, status, latency, day/);
  assert.throws(() => applyAnalyze(sample, input({ action: 'filter', orderBy: [{ column: 'zzz', direction: 'asc' }] })), /column "zzz" not found/);
  // aggregate 的 orderBy 引用的是输出列（分组列 / metric 名），不是原表列
  assert.throws(() => applyAnalyze(sample, input({ action: 'aggregate', groupBy: ['region'], metrics: [{ fn: 'avg', column: 'latency' }], orderBy: [{ column: 'latency', direction: 'asc' }] })), /column "latency" not found; available: region, avg_latency/);
  assert.throws(() => applyAnalyze(sample, input({ action: 'aggregate', groupBy: ['region'], metrics: [{ fn: 'avg', column: 'latency' }], orderBy: [{ column: 'zzz', direction: 'asc' }] })), /column "zzz" not found/);
});

test('aggregate without metrics and unknown actions are rejected', () => {
  assert.throws(() => applyAnalyze(sample, input({ action: 'aggregate', groupBy: ['region'] })), /requires at least one metric/);
  assert.throws(() => applyAnalyze(sample, input({ action: 'aggregate', metrics: [{ fn: 'avg' }] })), /metric avg requires a column/);
  assert.throws(() => applyAnalyze(sample, input({ action: 'explode' as AnalyzeInput['action'] })), /unknown analyze action/);
});

test('limit truncates rows and reports omittedRows', () => {
  const out = applyAnalyze(sample, input({ action: 'filter', limit: 2 }));
  assert.equal(out.rows.length, 2);
  assert.equal(out.truncated, true);
  assert.match(out.note!, /omittedRows=5 \(limit 2\)/);
});

test('describeAnalyzeTool documents the three actions and the evidenceId contract', () => {
  const text = describeAnalyzeTool();
  assert.match(text, /filter \| aggregate \| compare/);
  assert.match(text, /evidenceId/);
  assert.match(text, /deltaPct/);
  assert.match(text, /registered as evidence/);
});
