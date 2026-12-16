import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticEvent } from '../shared/contracts.js';
import { sumUsage } from '../shared/usage.js';

test('sumUsage aggregates usage snapshots across turns', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const events: DiagnosticEvent[] = [
    { seq: 1, at, type: 'text', text: 'hi' },
    { seq: 2, at, type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 50 } },
    { seq: 3, at, type: 'usage', usage: { inputTokens: 3000, cacheWriteTokens: 1000, outputTokens: 60 } },
  ];
  assert.deepEqual(sumUsage(events), { inputTokens: 4000, outputTokens: 110, cacheReadTokens: 2000, cacheWriteTokens: 1000 });
  assert.deepEqual(sumUsage([]), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});
