import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationTurn, Report, Run } from '../shared/contracts.js';
import { buildConversationContext, CONVERSATION_BUDGET, type ConversationBudget } from './conversationContext.js';

const report = (overrides: Partial<Report> = {}): Report => ({
  summary: '连接池耗尽', findings: [{ title: '连接池耗尽', cause: '连接数达到上限', confidence: 'high', evidenceIds: [] }],
  gaps: ['待确认影响范围'], nextSteps: ['检查连接泄漏'], changeDrafts: [], ...overrides,
});
const createRun = (turns: ConversationTurn[] = [], events: Run['events'] = []): Run => ({
  id: 'r', projectId: 'p', engine: 'codeai', symptom: '订单接口超时', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed', events, turns,
});
const turn = (id: string, role: ConversationTurn['role'], at: string, extra: Partial<ConversationTurn> = {}): ConversationTurn => ({ id, role, content: id, at, ...extra });

test('empty run yields empty context', () => {
  const context = buildConversationContext(createRun());
  assert.equal(context.history, '[]');
  assert.equal(context.lastReport, null);
  assert.deepEqual(context.previousEvidence, []);
  assert.deepEqual(context.truncated, { turns: 0, evidence: 0 });
});

test('history keeps prior turns with timestamps, expands assistant reports and omits the latest report', () => {
  const firstReport = report({ summary: '首轮结论', findings: [{ title: '首轮发现', cause: '原因', confidence: 'medium', evidenceIds: [] }], gaps: ['首轮缺口'] });
  const secondReport = report({ summary: '次轮结论' });
  const turns = [
    turn('u1', 'user', '2026-01-01T00:00:01.000Z', { status: 'completed' }),
    turn('a1', 'assistant', '2026-01-01T00:00:02.000Z', { status: 'completed', report: firstReport }),
    turn('u2', 'user', '2026-01-01T00:00:03.000Z', { status: 'completed' }),
    turn('a2', 'assistant', '2026-01-01T00:00:04.000Z', { status: 'completed', report: secondReport }),
  ];
  const context = buildConversationContext(createRun(turns));
  const history = JSON.parse(context.history) as Array<Record<string, unknown>>;
  assert.deepEqual(history.map(item => item.role), ['user', 'assistant', 'user']);
  assert.equal(history[0].at, '2026-01-01T00:00:01.000Z');
  assert.equal(history[1].summary, '首轮结论');
  assert.deepEqual(history[1].findings, [{ title: '首轮发现', confidence: 'medium' }]);
  assert.deepEqual(history[1].gaps, ['首轮缺口']);
  assert.equal(history[2].content, 'u2');
  assert.equal(history.some(item => item.summary === '次轮结论'), false);
  assert.deepEqual(context.lastReport, secondReport);
});

test('failed, cancelled and pending turns are excluded from history', () => {
  const turns = [
    turn('u1', 'user', '2026-01-01T00:00:01.000Z', { status: 'completed' }),
    turn('a1', 'assistant', '2026-01-01T00:00:02.000Z', { status: 'completed', report: report() }),
    turn('u2', 'user', '2026-01-01T00:00:03.000Z', { status: 'failed' }),
    turn('a2', 'assistant', '2026-01-01T00:00:04.000Z', { status: 'failed', error: 'boom' }),
    turn('u3', 'user', '2026-01-01T00:00:05.000Z', { status: 'cancelled' }),
    turn('a3', 'assistant', '2026-01-01T00:00:06.000Z', { status: 'cancelled' }),
    turn('u4', 'user', '2026-01-01T00:00:07.000Z', { status: 'pending' }),
  ];
  const context = buildConversationContext(createRun(turns));
  const history = JSON.parse(context.history) as Array<Record<string, unknown>>;
  assert.deepEqual(history.map(item => item.role), ['user']);
  assert.equal(history[0].content, 'u1');
  assert.equal(context.history.includes('boom'), false);
});

test('evidence cited by the latest report is kept even when older than the last 30', () => {
  const events: Run['events'] = [];
  for (let i = 0; i < 40; i++) {
    events.push({ seq: i + 1, at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), type: 'evidence', evidence: { id: `e${i}`, at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), operation: 'database_status', excerpt: `excerpt-${i}` } });
  }
  const latest = report({ findings: [{ title: '旧证据', cause: '原因', confidence: 'high', evidenceIds: ['e0'] }] });
  const turns = [turn('u1', 'user', '2026-01-01T00:00:01.000Z', { status: 'completed' }), turn('a1', 'assistant', '2026-01-01T00:00:02.000Z', { status: 'completed', report: latest })];
  const context = buildConversationContext(createRun(turns, events));
  assert.equal(context.previousEvidence.length, 30);
  assert.ok(context.previousEvidence.some(evidence => evidence.id === 'e0'), 'cited evidence should be retained');
  assert.deepEqual(context.previousEvidence.map(e => e.at), [...context.previousEvidence.map(e => e.at)].sort());
  assert.ok(context.previousEvidence.every(evidence => evidence.excerpt.length <= 2000));
  assert.equal(context.previousEvidence.some(evidence => evidence.id === 'e1'), false);
});

test('history over budget keeps the newest turns and reports dropped turns', () => {
  const turns: ConversationTurn[] = [];
  for (let i = 0; i < 10; i++) {
    turns.push(turn(`u${i}`, 'user', `2026-01-01T00:00:${String(i * 2).padStart(2, '0')}.000Z`, { status: 'completed', content: `${'x'.repeat(200)}-${i}` }));
    turns.push(turn(`a${i}`, 'assistant', `2026-01-01T00:00:${String(i * 2 + 1).padStart(2, '0')}.000Z`, { status: 'completed', report: report() }));
  }
  const budget: ConversationBudget = { maxTurns: 4, maxEvidence: 30, maxEvidenceChars: 2000, maxHistoryChars: 24000, maxEvidenceTotalChars: 40000 };
  const context = buildConversationContext(createRun(turns), budget);
  const history = JSON.parse(context.history) as Array<Record<string, unknown>>;
  assert.equal(history.length, 4);
  assert.match(String(history.at(-1)?.content), /-9$/);
  assert.ok(context.truncated.turns >= 9);
});

test('evidence over total budget keeps cited evidence and reports dropped evidence', () => {
  const events: Run['events'] = [];
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  for (let i = 0; i < 6; i++) {
    events.push({ seq: i + 1, at: at(i), type: 'evidence', evidence: { id: `e${i}`, at: at(i), operation: 'database_status', excerpt: `${'y'.repeat(100)}-${i}` } });
  }
  const latest = report({ findings: [{ title: '引用', cause: '原因', confidence: 'high', evidenceIds: ['e0'] }] });
  const turns = [turn('u1', 'user', at(10), { status: 'completed' }), turn('a1', 'assistant', at(11), { status: 'completed', report: latest })];
  const budget: ConversationBudget = { maxTurns: 12, maxEvidence: 30, maxEvidenceChars: 2000, maxHistoryChars: 24000, maxEvidenceTotalChars: 400 };
  const context = buildConversationContext(createRun(turns, events), budget);
  assert.ok(context.previousEvidence.some(evidence => evidence.id === 'e0'), 'cited evidence must survive the budget');
  assert.ok(context.previousEvidence.length < 6);
  assert.ok(context.truncated.evidence > 0);
});

test('evidence table rows are stripped from the prompt and do not count against the budget', () => {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, 1)).toISOString();
  const events: Run['events'] = [{
    seq: 1, at, type: 'evidence',
    evidence: {
      id: 'e-table', operation: 'sql_query', at, excerpt: '{"columns":["id"],"rows":[[1]]}',
      table: { columns: [{ name: 'id', type: 'number' }], rows: Array.from({ length: 500 }, () => [1]), truncated: false },
    },
  }];
  const budget: ConversationBudget = { ...CONVERSATION_BUDGET, maxEvidenceTotalChars: 500 };
  const context = buildConversationContext(createRun([], events), budget);
  assert.equal(context.previousEvidence.length, 1);
  assert.equal('table' in context.previousEvidence[0], false);
  assert.deepEqual(context.truncated, { turns: 0, evidence: 0 });
});

test('evidence cited by the latest report survives even when its excerpt exceeds the total budget', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const events: Run['events'] = [
    { seq: 1, at: at(1), type: 'evidence', evidence: { id: 'e-cited', at: at(1), operation: 'database_status', excerpt: 'x'.repeat(1000) } },
    { seq: 2, at: at(2), type: 'evidence', evidence: { id: 'e-other', at: at(2), operation: 'database_status', excerpt: 'y'.repeat(1000) } },
  ];
  const latest = report({ findings: [{ title: '引用', cause: '原因', confidence: 'high', evidenceIds: ['e-cited'] }] });
  const turns = [turn('u1', 'user', at(10), { status: 'completed' }), turn('a1', 'assistant', at(11), { status: 'completed', report: latest })];
  const budget: ConversationBudget = { ...CONVERSATION_BUDGET, maxEvidenceTotalChars: 200 };
  const context = buildConversationContext(createRun(turns, events), budget);
  assert.equal(context.previousEvidence.length, 1);
  assert.equal(context.previousEvidence[0].id, 'e-cited');
  assert.equal(context.truncated.evidence, 1);
});

test('tables list only includes evidence with a result table, newest first, capped at maxTables', () => {
  const table = (rows: number) => ({ columns: [{ name: 'id', type: 'number' as const }], rows: Array.from({ length: rows }, () => [1]), truncated: false });
  const events: Run['events'] = [
    { type: 'evidence', seq: 1, at: '2026-01-01T00:00:01.000Z', evidence: { id: 'e-old', operation: 'sql_query', resourceId: 'db-1', at: '2026-01-01T00:00:01.000Z', excerpt: '{}', table: { ...table(3), truncated: true } } },
    { type: 'evidence', seq: 2, at: '2026-01-01T00:00:02.000Z', evidence: { id: 'e-plain', operation: 'host_status', at: '2026-01-01T00:00:02.000Z', excerpt: 'plain text' } },
    { type: 'evidence', seq: 3, at: '2026-01-01T00:00:03.000Z', evidence: { id: 'e-new', operation: 'analyze', resourceId: 'db-1', at: '2026-01-01T00:00:03.000Z', excerpt: '{}', table: table(1) } },
  ];
  const context = buildConversationContext(createRun([], events));
  assert.deepEqual(context.tables, [
    { id: 'e-new', operation: 'analyze', resourceId: 'db-1', at: '2026-01-01T00:00:03.000Z', rows: 1, columns: ['id'], truncated: false },
    { id: 'e-old', operation: 'sql_query', resourceId: 'db-1', at: '2026-01-01T00:00:01.000Z', rows: 3, columns: ['id'], truncated: true },
  ]);
  const budget: ConversationBudget = { ...CONVERSATION_BUDGET, maxTables: 1 };
  assert.deepEqual(buildConversationContext(createRun([], events), budget).tables.map(entry => entry.id), ['e-new']);
  assert.deepEqual(buildConversationContext(createRun()).tables, []);
});
