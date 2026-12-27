import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { DiagnosticScenario, Report, Run, UsageSnapshot } from '../shared/contracts.js';
import { applyJudgeOutcome, evaluateDeterministic, expectsJudge, matchesTerms, metricsOf, reportText } from './evaluation.js';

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

const scored: DiagnosticScenario = { ...scenario, expectedOutput: ['slow query'], distractors: [['deadlock', '死锁']] };

test('deterministic score reaches 100 when root cause, output points and evidence all match', () => {
  const run = runWith([
    evidenceEvent('log_tail', 'ssh-1', 1000),
    evidenceEvent('database_read', 'mysql-1', 1500),
    reportEvent(report({ summary: 'Missing index causes the slow query.' }), 2000),
  ]);
  const evaluation = evaluateDeterministic(run, scored, { ssh: 'ssh-1', mysql: 'mysql-1' });
  assert.equal(evaluation.passed, true);
  assert.equal(evaluation.score, 100);
  assert.deepEqual(evaluation.scoreBreakdown, { rootCause: 60, evidence: 20, expectedOutput: 20, distractorPenalty: 0 });
  assert.deepEqual(evaluation.distractorHits, []);
});

test('score prorates the evidence component when only part of the required evidence is collected', () => {
  const run = runWith([
    evidenceEvent('log_tail', 'ssh-1', 1000),
    reportEvent(report({ summary: 'Missing index causes the slow query.' }), 2000),
  ]);
  const evaluation = evaluateDeterministic(run, scored, { ssh: 'ssh-1', mysql: 'mysql-1' });
  assert.equal(evaluation.passed, false);
  assert.equal(evaluation.score, 90);
  assert.equal(evaluation.scoreBreakdown?.evidence, 10);
});

test('a conclusion attributing the symptom to a distractor loses points and fails', () => {
  const run = runWith([
    evidenceEvent('log_tail', 'ssh-1', 1000),
    evidenceEvent('database_read', 'mysql-1', 1500),
    reportEvent(report({ summary: 'A deadlock causes the slow query.' }), 2000),
  ]);
  const evaluation = evaluateDeterministic(run, scored, { ssh: 'ssh-1', mysql: 'mysql-1' });
  assert.equal(evaluation.rootCauseMatched, false);
  assert.deepEqual(evaluation.distractorHits, ['deadlock/死锁']);
  assert.equal(evaluation.score, 20);
  assert.equal(evaluation.passed, false);
  assert.ok(evaluation.failureReasons?.some(reason => reason.includes('命中对抗干扰项')));
});

test('mentioning a distractor in a finding that matches the root cause is not penalized', () => {
  const run = runWith([
    evidenceEvent('log_tail', 'ssh-1', 1000),
    evidenceEvent('database_read', 'mysql-1', 1500),
    reportEvent(report({ summary: '', findings: [{ title: 'missing index', cause: 'Missing index causes the slow query, not a deadlock.', confidence: 'high', evidenceIds: [] }] }), 2000),
  ]);
  const evaluation = evaluateDeterministic(run, scored, { ssh: 'ssh-1', mysql: 'mysql-1' });
  assert.deepEqual(evaluation.distractorHits, []);
  assert.equal(evaluation.passed, true);
  assert.equal(evaluation.score, 100);
});

test('applyJudgeOutcome grants root-cause and output points when the judge passes, but distractors still block passing', () => {
  const run = runWith([
    evidenceEvent('log_tail', 'ssh-1', 1000),
    evidenceEvent('database_read', 'mysql-1', 1500),
    reportEvent(report({ summary: 'A deadlock seems involved in the slow query.' }), 2000),
  ]);
  const evaluation = evaluateDeterministic(run, scored, { ssh: 'ssh-1', mysql: 'mysql-1' });
  const judged = applyJudgeOutcome(evaluation, { invoked: true, passed: true, reasoning: 'equivalent root cause' });
  assert.equal(judged.score, 80);
  assert.equal(judged.passed, false);
  assert.equal(judged.rootCauseMatched, false, '确定性判定字段保持原语义');
});

test('applyJudgeOutcome keeps the deterministic score when the judge fails', () => {
  const run = runWith([
    evidenceEvent('log_tail', 'ssh-1', 1000),
    evidenceEvent('database_read', 'mysql-1', 1500),
    reportEvent(report({ summary: 'The cache is cold.' }), 2000),
  ]);
  const evaluation = evaluateDeterministic(run, scored, { ssh: 'ssh-1', mysql: 'mysql-1' });
  const judged = applyJudgeOutcome(evaluation, { invoked: true, passed: false, reasoning: 'no root cause' });
  assert.equal(evaluation.score, 20);
  assert.equal(judged.score, 20);
  assert.equal(judged.passed, false);
});

test('matchesTerms requires every group and supports Chinese terms', () => {
  assert.equal(matchesTerms('cpu 负载持续升高', [['cpu'], ['负载', 'load']]), true);
  assert.equal(matchesTerms('cpu 正常', [['cpu'], ['负载', 'load']]), false);
  assert.equal(matchesTerms('anything', []), false);
});

test('scenario fixtures keep distractors disjoint from the correct root-cause vocabulary', async () => {
  const raw = JSON.parse(await readFile(path.resolve(process.cwd(), 'test-environment/app/scenarios.json'), 'utf8')) as Record<string, DiagnosticScenario>;
  for (const [id, item] of Object.entries(raw)) {
    const correct = [item.rootCause, ...(item.expectedOutput ?? []), ...item.rootCauseTerms.flat()].join(' ').toLowerCase();
    for (const distractor of item.distractors ?? []) {
      for (const term of distractor) {
        assert.equal(correct.includes(term.toLowerCase()), false, `${id} 的干扰词 ${term} 不能与正确根因/要点/根因词组重叠`);
      }
    }
  }
});
