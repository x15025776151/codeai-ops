import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticEvent, Project, Report, Run } from '../shared/contracts.js';
import { assertDraftOperations, buildSkillDraftPrompt, generateSkillDraft, keyEvidenceExcerpts, parseSkillDraft, toolCallSummary } from './skillDraft.js';

const project: Pick<Project, 'name' | 'resources'> = {
  name: 'demo-project',
  resources: [
    { id: 'ssh-1', kind: 'ssh', name: 'opsdemo-ssh', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' },
    { id: 'mysql-1', kind: 'mysql', name: 'opsdemo-mysql', host: 'mysql', port: 3306, username: 'ro', database: 'opsdemo', environment: 'default' },
  ] as Project['resources'],
};

const report: Report = {
  summary: 'Missing PAYMENTS_SIGNING_KEY config.',
  findings: [{ title: '配置缺失', cause: 'missing config', confidence: 'high', evidenceIds: ['ev-2'] }],
  gaps: [],
  nextSteps: ['补齐配置'],
  changeDrafts: ['设置 PAYMENTS_SIGNING_KEY'],
};

const reportEvent = (value: Report = report): DiagnosticEvent => ({ seq: 1, at: '2026-01-01T00:00:05.000Z', type: 'report', report: value });
const toolStart = (operation: string, resourceId: string | undefined, ms: number, argument = ''): DiagnosticEvent =>
  ({ seq: 1, at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString(), type: 'tool_start', callId: `c-${ms}`, operation: operation as Extract<DiagnosticEvent, { type: 'tool_start' }>['operation'], ...(resourceId ? { resourceId } : {}), ...(argument ? { argument } : {}) });
const evidence = (id: string, resourceId: string, operation: 'log_tail' | 'database_status', ms: number, excerpt = 'x', table?: Extract<DiagnosticEvent, { type: 'evidence' }>['evidence']['table']): DiagnosticEvent =>
  ({ seq: 1, at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString(), type: 'evidence', evidence: { id, resourceId, operation, at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString(), excerpt, ...(table ? { table } : {}) } });

function makeRun(events: DiagnosticEvent[]): Run {
  return { id: 'run-1', projectId: 'p', engine: 'codeai', mode: 'incident', symptom: 'payment route fails', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed', events, turns: [] };
}

test('toolCallSummary lists calls in order with resource and argument excerpt', () => {
  const run = makeRun([
    toolStart('log_tail', 'ssh-1', 100, '/var/log/app.log'),
    toolStart('database_status', 'mysql-1', 200),
    toolStart('repo_search', undefined, 300, 'PAYMENTS_SIGNING_KEY'),
  ]);
  const lines = toolCallSummary(run, project);
  assert.deepEqual(lines, [
    'log_tail @ ssh/opsdemo-ssh — /var/log/app.log',
    'database_status @ mysql/opsdemo-mysql',
    'repo_search — PAYMENTS_SIGNING_KEY',
  ]);
});

test('toolCallSummary keeps only the last 60 calls', () => {
  const events = Array.from({ length: 70 }, (_, index) => toolStart('log_tail', 'ssh-1', index));
  const lines = toolCallSummary(makeRun(events), project);
  assert.equal(lines.length, 60);
});

test('keyEvidenceExcerpts prioritizes evidence cited by findings and never includes result table rows', () => {
  const table = { columns: [{ name: 'secret_col', type: 'string' as const }], rows: [['RAW_TABLE_ROW_VALUE']], truncated: false };
  const run = makeRun([
    evidence('ev-1', 'ssh-1', 'log_tail', 100, 'first excerpt', table),
    evidence('ev-2', 'mysql-1', 'database_status', 200, 'cited excerpt'),
    evidence('ev-3', 'ssh-1', 'log_tail', 300, 'third excerpt'),
    reportEvent(),
  ]);
  const lines = keyEvidenceExcerpts(run, report, project);
  assert.equal(lines[0], '- database_status @ mysql/opsdemo-mysql (2026-01-01T00:00:00.200Z): cited excerpt');
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => !line.includes('RAW_TABLE_ROW_VALUE')));
});

test('buildSkillDraftPrompt includes symptom, report, calls and evidence with required sections guidance', () => {
  const run = makeRun([
    toolStart('log_tail', 'ssh-1', 100, '/var/log/app.log'),
    evidence('ev-2', 'mysql-1', 'database_status', 200, 'cited excerpt'),
    reportEvent(),
  ]);
  const { system, user } = buildSkillDraftPrompt(run, project);
  assert.match(system, /## Workflow/);
  assert.match(system, /ONLY read-only operations/);
  assert.match(system, /JSON object only/);
  assert.match(user, /Symptom: "payment route fails"/);
  assert.match(user, /Final report:/);
  assert.match(user, /Tool calls \(in order, up to 60\):/);
  assert.match(user, /Key evidence excerpts \(redacted, truncated\):/);
  assert.match(user, /cited excerpt/);
});

test('parseSkillDraft parses bare and fenced json and rejects invalid drafts', () => {
  const draft = { name: 'app-config-missing', description: 'when config missing', content: '## Goal\nx' };
  assert.deepEqual(parseSkillDraft(JSON.stringify(draft)), draft);
  assert.deepEqual(parseSkillDraft(`\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``), draft);
  assert.throws(() => parseSkillDraft('not json'), /模型未返回 JSON 草稿/);
  assert.throws(() => parseSkillDraft(JSON.stringify({ name: 'x', description: 'y' })), /content/);
  assert.throws(() => parseSkillDraft(JSON.stringify({ ...draft, content: 'a'.repeat(8001) })), /content/);
});

test('assertDraftOperations rejects operations not used by this run', () => {
  const run = makeRun([toolStart('database_status', 'mysql-1', 100)]);
  assert.doesNotThrow(() => assertDraftOperations('Use `database_status` then `analyze`.', run));
  assert.throws(() => assertDraftOperations('Use sql_query to run EXPLAIN', run), /sql_query/);
});

test('generateSkillDraft passes the prompt to complete and returns validated draft', async () => {
  const run = makeRun([
    toolStart('log_tail', 'ssh-1', 100, '/var/log/app.log'),
    evidence('ev-2', 'mysql-1', 'database_status', 200, 'cited excerpt'),
    reportEvent(),
  ]);
  let captured: { system: string; user: string } | undefined;
  const draft = await generateSkillDraft({
    complete: async (system, user) => { captured = { system, user }; return JSON.stringify({ name: 'config-missing', description: 'd', content: '## Goal\nUse `log_tail`.' }); },
    run, project,
  });
  assert.deepEqual(draft, { name: 'config-missing', description: 'd', content: '## Goal\nUse `log_tail`.' });
  assert.match(captured?.user ?? '', /payment route fails/);
});

test('generateSkillDraft propagates complete errors', async () => {
  const run = makeRun([reportEvent()]);
  await assert.rejects(
    () => generateSkillDraft({ complete: async () => { throw new Error('network down'); }, run, project }),
    /network down/,
  );
});
