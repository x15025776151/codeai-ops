import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolInput } from '../../shared/contracts.js';
import { findTemplateVariables, normalizeFrames, resolveRange } from './grafana.js';

test('normalizeFrames maps a time+value frame into named points', () => {
  const result = normalizeFrames({
    results: {
      A: {
        frames: [{
          schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'p99', type: 'number' }] },
          data: { values: [[1, 2, 3], [10, 20, 30]] },
        }],
      },
    },
  });
  assert.equal(result.series.length, 1);
  assert.equal(result.series[0].name, 'p99');
  assert.deepEqual(result.series[0].points, [[1, 10], [2, 20], [3, 30]]);
  assert.equal(result.truncated, false);
});

test('normalizeFrames keeps the last 200 points and marks truncation', () => {
  const times = Array.from({ length: 250 }, (_, index) => index + 1);
  const values = times.map(value => value * 2);
  const result = normalizeFrames({
    results: {
      A: {
        frames: [{
          schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'v', type: 'number' }] },
          data: { values: [times, values] },
        }],
      },
    },
  });
  assert.equal(result.series[0].points.length, 200);
  assert.equal(result.series[0].points[0][0], 51);
  assert.equal(result.truncated, true);
});

test('normalizeFrames surfaces a datasource error per refId', () => {
  assert.throws(() => normalizeFrames({ results: { A: { error: 'datasource down' } } }), /datasource down/);
});

test('normalizeFrames skips frames without a time field', () => {
  const result = normalizeFrames({
    results: {
      A: {
        frames: [{
          schema: { fields: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }] },
          data: { values: [[1, 2], [3, 4]] },
        }],
      },
    },
  });
  assert.deepEqual(result.series, []);
  assert.equal(result.truncated, false);
});

test('findTemplateVariables collects $var, ${var} and [[var]] across expression fields', () => {
  const found = findTemplateVariables([
    { expr: 'rate(x[$__rate_interval]){pod="$pod"}' },
    { rawSql: 'SELECT * FROM t WHERE ns = ${ns}' },
    { query: '[[region]]' },
  ]);
  assert.deepEqual([...found].sort(), ['ns', 'pod', 'region']);
});

test('findTemplateVariables ignores built-in $__ macros', () => {
  assert.deepEqual(findTemplateVariables([{ expr: 'rate(x[$__rate_interval])' }]), []);
});

test('findTemplateVariables does not scan legendFormat', () => {
  assert.deepEqual(findTemplateVariables([{ expr: 'up', legendFormat: '{{pod}} $pod' }]), []);
});

test('resolveRange defaults to the last 60 minutes', () => {
  const before = Date.now();
  const range = resolveRange({ operation: 'grafana_query' } as ToolInput);
  assert.equal(range.mode, 'relative');
  assert.equal(range.to - range.from, 60 * 60_000);
  assert.ok(range.to <= Date.now());
  assert.ok(range.to >= before);
});

test('resolveRange rejects absolute times without an explicit timezone', () => {
  assert.throws(
    () => resolveRange({ operation: 'grafana_query', from: '2026-12-25T10:00:00', to: '2026-12-25T11:00:00Z' } as ToolInput),
    /显式时区/,
  );
});

test('resolveRange rejects mixing absolute and relative time parameters', () => {
  assert.throws(
    () => resolveRange({ operation: 'grafana_query', from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z', timeRangeMinutes: 30 } as ToolInput),
    /不能同时使用/,
  );
});
