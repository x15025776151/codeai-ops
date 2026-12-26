import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolInput } from '../../shared/contracts.js';
import { formatDuration, metricsValuesToTable, resolveSkywalkingRange, skywalkingData, stepForSpan } from './skywalking.js';

const base = { operation: 'skywalking_metrics' } as ToolInput;

test('resolveSkywalkingRange defaults to a 60 minute window ending now', () => {
  const before = Date.now();
  const range = resolveSkywalkingRange(base);
  const after = Date.now();
  assert.equal(range.mode, 'relative');
  assert.equal(range.to - range.from, 60 * 60_000);
  assert.ok(range.to >= before && range.to <= after);
});

test('resolveSkywalkingRange rejects mixed relative and absolute ranges', () => {
  assert.throws(() => resolveSkywalkingRange({ ...base, from: '2026-12-25T10:00:00Z', to: '2026-12-25T11:00:00Z', offsetMinutes: 5 }), /不能同时使用/);
});

test('resolveSkywalkingRange requires explicit timezone on absolute times', () => {
  assert.throws(() => resolveSkywalkingRange({ ...base, from: '2026-12-25T10:00:00', to: '2026-12-25T11:00:00Z' }), /显式时区/);
});

test('resolveSkywalkingRange rejects spans over seven days', () => {
  assert.throws(() => resolveSkywalkingRange({ ...base, from: '2026-12-01T00:00:00Z', to: '2026-12-20T00:00:00Z' }), /7 天/);
});

test('formatDuration renders UTC yyyy-MM-dd HHmm', () => {
  assert.equal(formatDuration(Date.parse('2026-12-25T09:05:00Z')), '2026-12-25 0905');
});

test('stepForSpan picks MINUTE, HOUR and DAY by window length', () => {
  assert.equal(stepForSpan(60 * 60_000), 'MINUTE');
  assert.equal(stepForSpan(6 * 3_600_000), 'HOUR');
  assert.equal(stepForSpan(7 * 86_400_000), 'DAY');
});

test('metricsValuesToTable expands values by step and maps empty values to null', () => {
  const table = metricsValuesToTable('service_resp_time', 1_000_000, 60_000, [
    { value: 12 },
    { value: 0, isEmptyValue: true },
    { value: 34 },
    null,
  ]);
  assert.deepEqual(table.columns, [{ name: 'time', type: 'time' }, { name: 'service_resp_time', type: 'number' }]);
  assert.deepEqual(table.rows, [
    [1_000_000, 12],
    [1_060_000, null],
    [1_120_000, 34],
    [1_180_000, null],
  ]);
  assert.equal(table.truncated, false);
});

test('skywalkingData throws the first GraphQL error message', () => {
  assert.throws(() => skywalkingData({ errors: [{ message: 'layer is required' }] }), /layer is required/);
  assert.throws(() => skywalkingData({}), /缺少 data 字段/);
  assert.deepEqual(skywalkingData({ data: { listServices: [] } }), { listServices: [] });
});
