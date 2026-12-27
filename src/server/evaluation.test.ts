import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticScenario, Report, Run, UsageSnapshot } from '../shared/contracts.js';
import { evaluateDeterministic, expectsJudge, metricsOf, reportText } from './evaluation.js';

const scenario: DiagnosticScenario = {
  id: 'demo', title: 'demo', description: 'demo desc', symptoms: ['x'],
  rootCauseTerms: [['slow query'], ['missing index']],
  evidence: ['ssh:log_tail', 'mysql:database_read'],
  rootCause: 'Missing index causes the slow query',
  expectedOutput: ['slow query', 'users'],
};

const report = (patch: Partial<Report> = {}): Report => ({
  summary: 'The slow query is caused by a missing index.', findings: [], gaps: [], nextSteps: [], changeDrafts: [], ...patch,
});

function runWith(events: Run['events'], turns: Run['turns'] = []): Run {
  return { id: 'r', projectId: 'p', engine: 'codeai', symptom: 's', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed', events, turns };
}

const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString();
const reportEvent = (value: Report, ms = 2000): Run['events'][number] => ({ seq: 1, at: at(ms), type: 'report', report: value });
const evidenceEvent = (operation: 'log_tail' | 'database_read', resourceId: string, ms = 1000): Run['events'][number] => ({
  seq: 1, at: at(ms), type: 'evidence', evidence: { id: '00000000-0000-4000-8000-000000000001', resourceId, operation, at: at(ms), excerpt: 'x' },
});
const toolStart = (ms = 500): Run['events'][number] => ({ seq: 1, at: at(ms), type: 'tool_start', callId: 'c1', operation: 'database_status' });

test('root cause terms can be matched from the summary alone', () => {
  const run = runWith([reportEvent(report({ summary: 'A missing index leads to a slow query.' }))]);
  const evaluation = evaluateDeterministic(run, { ...scenario, evidence: [], expectedOutput: [] }, {});
  assert.equal(evaluation.rootCauseMatched, true);
  assert.equal(evaluation.expectedOutputMatched, true);
  assert.equal(evaluation.passed, false, 'evidence requirements are still enforced');
});

test('missing expected output points fail deterministically with a failure reason', () => {
  const run = runWith([reportEvent(report({ summary: 'The slow query is caused by a missing index.' }))]);
  const evaluation = evaluateDeterministic(run, scenario, {});
  assert.equal(evaluation.rootCauseMatched, true);
  assert.equal(evaluation.expectedOutputMatched, false);
  assert.ok(evaluation.failureReasons?.some(reason => reason.includes('预期要点未覆盖：users')));
});

test('scenarios without expectedOutput treat expectedOutputMatched as true', () => {
  const { expectedOutput: _drop, ...withoutOutput } = scenario;
  const evaluation = evaluateDeterministic(runWith([]), withoutOutput, {});
  assert.equal(evaluation.expectedOutputMatched, true);
  assert.equal(evaluation.rootCauseMatched, false);
});

test('evidence matching maps fixture sources to concrete resource ids', () => {
  const run = runWith([evidenceEvent('log_tail', 'ssh-1'), evidenceEvent('database_read', 'mysql-1')]);
  assert.equal(evaluateDeterministic(run, scenario, { ssh: 'ssh-1', mysql: 'mysql-1' }).evidenceMatched, true);
  const missing = evaluateDeterministic(run, scenario, { ssh: 'ssh-1', mysql: 'other' });
  assert.equal(missing.evidenceMatched, false);
  assert.ok(missing.failureReasons?.some(reason => reason.includes('mysql:database_read')));
});

test('metrics aggregate tool calls, evidence, completed turns, duration and usage tokens', () => {
  const usage = (snapshot: UsageSnapshot, ms: number): Run['events'][number] => ({ seq: 1, at: at(ms), type: 'usage', usage: snapshot });
  const run: Run = {
    ...runWith([
      toolStart(0), toolStart(100), evidenceEvent('log_tail', 'ssh-1', 200), reportEvent(report(), 500),
      usage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 5 }, 300), usage({ inputTokens: 50, outputTokens: 5 }, 400),
    ], [
      { id: 't1', role: 'user', content: 's', at: at(0), status: 'completed' },
      { id: 't2', role: 'assistant', content: 'a', at: at(100), status: 'completed' },
      { id: 't3', role: 'user', content: 's2', at: at(200), status: 'failed' },
    ]),
  };
  const metrics = metricsOf(run);
  assert.equal(metrics.toolCalls, 2);
  assert.equal(metrics.evidenceCount, 1);
  assert.equal(metrics.turns, 1);
  assert.equal(metrics.durationMs, 500);
  assert.equal(metrics.inputTokens, 150);
  assert.equal(metrics.outputTokens, 15);
  assert.equal(metrics.cacheReadTokens, 5);
  assert.equal(reportText(run), 'the slow query is caused by a missing index.');
});

test('expectsJudge is only true when deterministic matching misses root cause or output points', () => {
  assert.equal(expectsJudge({ passed: true, rootCauseMatched: true, evidenceMatched: true, expectedOutputMatched: true, details: [] }), false);
  assert.equal(expectsJudge({ passed: false, rootCauseMatched: false, evidenceMatched: true, expectedOutputMatched: true, details: [] }), true);
  assert.equal(expectsJudge({ passed: false, rootCauseMatched: true, evidenceMatched: true, expectedOutputMatched: false, details: [] }), true);
});
