import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticScenario, Run } from '../shared/contracts.js';
import { buildJudgePrompt, judgeEvaluation, parseJudgeResponse } from './evalJudge.js';

const scenario: DiagnosticScenario = {
  id: 'redis-oom', title: 'demo', description: 'Redis 内存上限', symptoms: ['OOM'],
  rootCauseTerms: [['OOM']], evidence: [], rootCause: 'Redis maxmemory is 32 MiB with noeviction.',
  expectedOutput: ['maxmemory', 'noeviction'],
};

const run: Run = {
  id: 'r', projectId: 'p', engine: 'codeai', symptom: 's', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed', events: [
    { seq: 1, at: '2026-01-01T00:00:01.000Z', type: 'report', report: { summary: 'Redis OOM due to maxmemory limit.', findings: [], gaps: [], nextSteps: [], changeDrafts: [] } },
  ],
};

test('buildJudgePrompt includes the expected root cause, expected output and report summary', () => {
  const { system, user } = buildJudgePrompt(scenario, run);
  assert.match(system, /Reply with one JSON object only/);
  assert.match(user, /Expected root cause: Redis maxmemory is 32 MiB with noeviction\./);
  assert.match(user, /"maxmemory","noeviction"/);
  assert.match(user, /Redis OOM due to maxmemory limit\./);
});

test('parseJudgeResponse tolerates markdown fences and surrounding text', () => {
  assert.deepEqual(parseJudgeResponse('```json\n{"passed": true, "reasoning": "ok"}\n```'), { passed: true, reasoning: 'ok' });
  assert.deepEqual(parseJudgeResponse('verdict: {"passed": false, "reasoning": "missing point"} trailing'), { passed: false, reasoning: 'missing point' });
  assert.throws(() => parseJudgeResponse('not json'), /no JSON object/);
  assert.throws(() => parseJudgeResponse('{"reasoning":"x"}'), /missing boolean passed/);
});

test('judgeEvaluation returns parsed verdict and falls back to failed on errors', async () => {
  const passed = await judgeEvaluation({ complete: async () => '{"passed": true, "reasoning": "covers everything"}', scenario, run, model: 'm1' });
  assert.deepEqual(passed, { invoked: true, passed: true, reasoning: 'covers everything', model: 'm1' });

  const bad = await judgeEvaluation({ complete: async () => 'no json here', scenario, run });
  assert.equal(bad.invoked, true);
  assert.equal(bad.passed, false);
  assert.match(bad.reasoning ?? '', /^judge error:/);

  const thrown = await judgeEvaluation({ complete: async () => { throw new Error('boom'); }, scenario, run });
  assert.equal(thrown.passed, false);
  assert.match(thrown.reasoning ?? '', /judge error: boom/);
});
