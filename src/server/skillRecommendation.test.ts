import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticEvent, Project, Report, Run } from '../shared/contracts.js';
import { recommendSkill } from './skillRecommendation.js';

const project: Pick<Project, 'resources'> = {
  resources: [
    { id: 'ssh-1', kind: 'ssh', name: 'opsdemo-ssh', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' },
    { id: 'mysql-1', kind: 'mysql', name: 'opsdemo-mysql', host: 'mysql', port: 3306, username: 'ro', database: 'opsdemo', environment: 'default' },
  ] as Project['resources'],
};

const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString();
const report = (overrides: Partial<Report> = {}): Report => ({
  summary: 'root cause found',
  findings: [{ title: '原因', cause: 'cause', confidence: 'high', evidenceIds: ['ev-1'] }],
  gaps: [], nextSteps: [], changeDrafts: [], ...overrides,
});

const reportEvent = (value: Report = report()): DiagnosticEvent => ({ seq: 1, at: at(5000), type: 'report', report: value });
const toolStart = (operation: string, ms: number): DiagnosticEvent =>
  ({ seq: 1, at: at(ms), type: 'tool_start', callId: `c-${ms}`, operation: operation as Extract<DiagnosticEvent, { type: 'tool_start' }>['operation'] });
const evidence = (id: string, resourceId: string | undefined, operation: 'log_tail' | 'database_status' | 'repo_read', ms: number): DiagnosticEvent =>
  ({ seq: 1, at: at(ms), type: 'evidence', evidence: { id, ...(resourceId ? { resourceId } : {}), operation, at: at(ms), excerpt: 'x' } });
const toolError = (ms: number): DiagnosticEvent => ({ seq: 1, at: at(ms), type: 'tool_error', operation: 'log_tail', message: 'failed' });

function makeRun(events: DiagnosticEvent[], overrides: Partial<Run> = {}): Run {
  return { id: 'r', projectId: 'p', engine: 'codeai', mode: 'incident', symptom: 's', createdAt: at(0), status: 'completed', events, turns: [], ...overrides };
}

const baseEvents: DiagnosticEvent[] = [
  toolStart('repo_search', 100), toolStart('log_tail', 200), toolStart('database_status', 300),
  evidence('ev-1', 'ssh-1', 'log_tail', 250), evidence('ev-2', 'mysql-1', 'database_status', 350),
  reportEvent(report({ changeDrafts: ['补齐配置'] })),
];

test('all gates pass with change drafts recommends with score 80', () => {
  const result = recommendSkill(makeRun(baseEvents), project);
  assert.equal(result.recommended, true);
  assert.equal(result.score, 80);
  assert.ok(result.reasons.some(reason => reason.includes('条带证据支撑的结论')));
  assert.ok(result.reasons.some(reason => reason.includes('类来源')));
  assert.ok(result.reasons.some(reason => reason.includes('修复草案')));
});

test('a run that already used a skill is not recommended', () => {
  const result = recommendSkill(makeRun([...baseEvents, toolStart('skill_read', 400)]), project);
  assert.equal(result.recommended, false);
  assert.match(result.reasons[0], /已按现有手册执行/);
});

test('short investigation path is not recommended', () => {
  const events = [toolStart('log_tail', 100), evidence('ev-1', 'ssh-1', 'log_tail', 150), reportEvent()];
  const result = recommendSkill(makeRun(events), project);
  assert.equal(result.recommended, false);
  assert.match(result.reasons[0], /路径过短/);
});

test('evidence from a single source is not recommended', () => {
  const events = [
    toolStart('repo_search', 100), toolStart('repo_read', 150), toolStart('repo_search', 200),
    evidence('ev-1', undefined, 'repo_read', 160),
    evidence('ev-2', undefined, 'repo_read', 170),
    reportEvent(),
  ];
  const result = recommendSkill(makeRun(events), project);
  assert.equal(result.recommended, false);
  assert.match(result.reasons[0], /单一来源/);
});

test('no grounded finding is not recommended', () => {
  const lowOnly = makeRun([
    ...baseEvents.slice(0, 5),
    reportEvent(report({ findings: [{ title: 'x', cause: 'y', confidence: 'low', evidenceIds: ['ev-1'] }] })),
  ]);
  assert.equal(recommendSkill(lowOnly, project).recommended, false);
  assert.match(recommendSkill(lowOnly, project).reasons[0], /没有带证据支撑的结论/);
  const missingId = makeRun([
    ...baseEvents.slice(0, 5),
    reportEvent(report({ findings: [{ title: 'x', cause: 'y', confidence: 'high', evidenceIds: ['no-such-evidence'] }] })),
  ]);
  assert.equal(recommendSkill(missingId, project).recommended, false);
});

test('non-incident mode is not recommended', () => {
  const result = recommendSkill(makeRun(baseEvents, { mode: 'general' }), project);
  assert.equal(result.recommended, false);
  assert.match(result.reasons[0], /非故障诊断场景/);
});

test('three tool errors deduct 15 points and drop the recommendation', () => {
  const events = [
    toolStart('repo_search', 100), toolStart('log_tail', 200), toolStart('database_status', 300),
    evidence('ev-1', 'ssh-1', 'log_tail', 250), evidence('ev-2', 'mysql-1', 'database_status', 350),
    toolError(400), toolError(410), toolError(420),
    reportEvent(report()),
  ];
  const result = recommendSkill(makeRun(events), project);
  assert.equal(result.recommended, false);
  assert.equal(result.score, 45);
  assert.ok(result.reasons.some(reason => reason.includes('工具失败')));
});

test('running runs and runs without a report are not recommended', () => {
  assert.equal(recommendSkill(makeRun(baseEvents, { status: 'running' }), project).recommended, false);
  assert.match(recommendSkill(makeRun(baseEvents, { status: 'running' }), project).reasons[0], /诊断尚未完成/);
  const noReport = makeRun(baseEvents.slice(0, 5), undefined);
  assert.equal(recommendSkill(noReport, project).recommended, false);
  assert.match(recommendSkill(noReport, project).reasons[0], /没有最终报告/);
});
