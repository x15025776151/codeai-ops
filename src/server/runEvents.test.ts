import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticEvent } from '../shared/contracts.js';
import { leanEvent, sseFrame } from './runEvents.js';

const tableEvidence: DiagnosticEvent = {
  type: 'evidence', seq: 7, at: '2026-12-25T00:00:00.000Z', callId: 'c-1',
  evidence: {
    id: 'e-1', operation: 'sql_query', resourceId: 'db-1', at: '2026-12-25T00:00:00.000Z', excerpt: '{"columns":["id"]}',
    table: { columns: [{ name: 'id', type: 'number' }], rows: [[1], [2]], truncated: false, note: 'kept' },
  },
};

test('sseFrame strips the result table from evidence events but keeps the excerpt and metadata', () => {
  const frame = sseFrame(tableEvidence);
  assert.ok(frame.startsWith('id: 7\nevent: evidence\ndata: '), 'frame header is preserved');
  const payload = JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as { evidence: { id: string; excerpt: string; table?: unknown } };
  assert.equal(payload.evidence.id, 'e-1');
  assert.equal(payload.evidence.excerpt, '{"columns":["id"]}');
  assert.equal('table' in payload.evidence, false, 'table must not travel over SSE');
  const leaned = leanEvent(tableEvidence);
  assert.equal(leaned.type, 'evidence');
  assert.equal(leaned.type === 'evidence' ? leaned.evidence.table : 'still-there', undefined);
});

test('leanEvent leaves non-evidence events and table-less evidence untouched', () => {
  const text: DiagnosticEvent = { type: 'text', seq: 1, at: 'x', text: 'hello' };
  assert.equal(leanEvent(text), text);
  const plain: DiagnosticEvent = { type: 'evidence', seq: 2, at: 'x', evidence: { id: 'e-2', operation: 'host_status', at: 'x', excerpt: 'plain' } };
  assert.equal(leanEvent(plain), plain);
  const frame = sseFrame(plain);
  assert.match(frame, /"excerpt":"plain"/);
});

test('leanEvent does not mutate the original event (run.events keeps the table for analyze)', () => {
  const copy = structuredClone(tableEvidence);
  leanEvent(copy);
  assert.ok(copy.evidence.table, 'original event still carries the table');
});
