import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunSummary } from '../shared/contracts.js';
import { filterSessions, paginateSessions } from './sessionFilter.js';

const baseUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

const sample: RunSummary[] = [
  { id: '1', projectId: 'p1', symptom: '订单接口 P95 延迟飙升', engine: 'codeai', mode: 'incident', environment: 'prod', createdAt: '2026-12-29T10:00:00Z', status: 'completed', eventCount: 4, usage: baseUsage },
  { id: '2', projectId: 'p1', symptom: '评估 orders 表联合索引', engine: 'codeai', mode: 'general', environment: 'staging', createdAt: '2026-12-29T11:00:00Z', status: 'running', eventCount: 2, usage: baseUsage },
  { id: '3', projectId: 'p1', symptom: '统计昨日 GMV 与订单量', engine: 'codeai', mode: 'data', environment: 'prod', createdAt: '2026-12-29T12:00:00Z', status: 'failed', eventCount: 3, usage: baseUsage },
  { id: '4', projectId: 'p1', symptom: 'Redis 内存打满排查', engine: 'codeai', mode: 'incident', environment: 'default', createdAt: '2026-12-29T13:00:00Z', status: 'cancelled', eventCount: 1, usage: baseUsage },
];

test('filterSessions matches query across symptom and environment case-insensitively', () => {
  assert.deepEqual(
    filterSessions(sample, { query: 'gmv', mode: 'all', status: 'all' }).map(s => s.id),
    ['3'],
  );
  assert.deepEqual(
    filterSessions(sample, { query: 'PROD', mode: 'all', status: 'all' }).map(s => s.id),
    ['1', '3'],
  );
});

test('filterSessions filters by mode and groups failed/cancelled under failed status', () => {
  assert.deepEqual(
    filterSessions(sample, { query: '', mode: 'incident', status: 'all' }).map(s => s.id),
    ['1', '4'],
  );
  assert.deepEqual(
    filterSessions(sample, { query: '', mode: 'all', status: 'failed' }).map(s => s.id),
    ['3', '4'],
  );
  assert.deepEqual(
    filterSessions(sample, { query: '', mode: 'all', status: 'running' }).map(s => s.id),
    ['2'],
  );
});

test('paginateSessions clamps out-of-range pages cleanly', () => {
  const page = paginateSessions(sample, 99, 2);
  assert.equal(page.currentPage, 2);
  assert.equal(page.pageCount, 2);
  assert.deepEqual(page.items.map(s => s.id), ['3', '4']);
  const empty = paginateSessions([], 3, 5);
  assert.equal(empty.currentPage, 1);
  assert.equal(empty.pageCount, 1);
  assert.deepEqual(empty.items, []);
});
