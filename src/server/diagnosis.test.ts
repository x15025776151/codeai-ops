import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { Project, Report, ResultTable, Run, Resource, ToolInput } from '../shared/contracts.js';
import { toolInput } from '../shared/contracts.js';
import { appendEvent, classifyDiagnosisError, diagnose, restoreConversation } from './diagnosis.js';
import type { DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './connectors.js';
import { resolveResourceId } from './collectors/index.js';
import { configureWorktreeDir } from './repoWorktree.js';

const report: Report = { findings: [{ cause: '数据库连接池耗尽', confidence: 'high', evidenceIds: [] }], gaps: ['待确认影响范围'], nextSteps: ['检查连接泄漏'], changeDrafts: ['调整前记录当前配置'] };
const secrets: SecretStore = { get: async () => '', set: async () => undefined, delete: async () => undefined };
const project: Project = { id: 'p', name: 'project', repositories: [{ id: 'repo-1', name: 'repo', path: '/repo' }], resources: [] };
const createRun = (): Run => ({ id: 'r', projectId: 'p', engine: 'claude', symptom: '订单接口超时', createdAt: new Date().toISOString(), status: 'running', events: [], turns: [] });

test('follow-up reconstructs prior conversation, full report and evidence for either engine', async () => {
  const run = createRun();
  const evidenceId = 'bcba9a46-7791-4b25-939b-9c464c0d702b';
  appendEvent(run, { type: 'evidence', evidence: { id: evidenceId, at: run.createdAt, operation: 'database_status', excerpt: 'Threads_connected=100' } });
  const prompts: string[] = [];
  const contexts: Array<{ mode: string; systemPrompt?: string }> = [];
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    run: async ({ prompt, context }) => {
      prompts.push(prompt);
      if (context) contexts.push(context);
      return JSON.stringify({ ...report, findings: [{ ...report.findings[0], evidenceIds: [evidenceId] }] });
    },
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'completed');
  assert.match(contexts[0]?.systemPrompt ?? '', /pre-loaded inventory/i);
  assert.match(contexts[0]?.systemPrompt ?? '', /run concurrently/i);
  assert.match(prompts[0], /Pre-loaded inventory/);
  assert.match(contexts[0]?.systemPrompt ?? '', /incident diagnostic assistant/i);
  assert.doesNotMatch(prompts[0], /incident diagnostic assistant/i);
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit, '如何确认影响范围？', true), 'completed');
  assert.doesNotMatch(prompts[1], /Pre-loaded inventory/);
  assert.equal(contexts[1]?.systemPrompt, contexts[0]?.systemPrompt);
  assert.match(prompts[1], /如何确认影响范围/);
  assert.match(prompts[1], /待确认影响范围/);
  assert.match(prompts[1], /调整前记录当前配置/);
  assert.match(prompts[1], /Threads_connected=100/);
  assert.deepEqual(run.turns?.map(turn => turn.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(run.turns?.[3].report?.findings[0].confidence, 'high');
  assert.match(run.turns?.[1]?.content ?? '', /1 项发现 · 1 份修复草案 · 1 项核验步骤/);
  assert.match(run.turns?.[3]?.content ?? '', /1 项发现 · 1 份修复草案 · 1 项核验步骤/);
  assert.equal(run.events.filter(event => event.type === 'report').length, 2);
});

test('general mode answers code-and-live questions without incident framing', async () => {
  const run: Run = { ...createRun(), mode: 'general' };
  const prompts: string[] = [];
  const contexts: Array<{ mode: string; systemPrompt?: string }> = [];
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    run: async ({ prompt, context }) => { prompts.push(prompt); if (context) contexts.push(context); return JSON.stringify(report); },
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'completed');
  assert.match(contexts[0]?.systemPrompt ?? '', /read-only engineering analyst/);
  assert.doesNotMatch(prompts[0], /incident diagnostic assistant/i);
  assert.match(contexts[0]?.systemPrompt ?? '', /repo_search/);
  assert.match(contexts[0]?.systemPrompt ?? '', /EXPLAIN/);
  assert.equal(contexts[0]?.mode, 'general');
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit, '这个索引方案影响哪些查询？', true), 'completed');
  assert.match(prompts[1], /Continue the existing read-only analysis conversation/);
  assert.match(prompts[1], /这个索引方案影响哪些查询/);
  assert.equal(contexts[1]?.mode, 'general');
  assert.equal(contexts[1]?.systemPrompt, contexts[0]?.systemPrompt);
});

test('legacy single-turn runs restore report and can continue without native agent session', () => {
  const run = createRun();
  Reflect.deleteProperty(run, 'turns');
  appendEvent(run, { type: 'report', report });
  restoreConversation(run);
  const ids = run.turns?.map(turn => turn.id);
  assert.equal(run.turns?.length, 2);
  assert.deepEqual(run.turns?.[1].report, report);
  restoreConversation(run);
  assert.deepEqual(run.turns?.map(turn => turn.id), ids);
});

test('diagnosis prompt and inventory expose the production revision', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'ops-production-'));
  const git = (...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { stdio: 'ignore' });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
  });
  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const ok = true;');
    await git('init'); await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const run = createRun();
    const promoted: Project = { ...project, repositories: [{ id: 'repo-1', name: 'repo', path: repo, productionCommits: { default: 'abcdef1234567' } }] };
    const prompts: string[] = [];
    let inventory = '';
    const agent: DiagnosticAgentPort = { engine: 'test', async run({ prompt, collect }) { prompts.push(prompt); inventory = await collect({ operation: 'inventory' }); return JSON.stringify(report); } };
    await diagnose(run, promoted, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.match(prompts[0], /abcdef1234567/);
    assert.match(inventory, /abcdef1234567/);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('inventory includes repository layout', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'ops-inventory-layout-'));
  const git = (...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { stdio: 'ignore' });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
  });
  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, 'docs'), { recursive: true });
    await mkdir(path.join(repo, '.hidden'), { recursive: true });
    await writeFile(path.join(repo, 'README.md'), '# hi\n');
    await git('init'); await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const run = createRun();
    const withRepo: Project = { ...project, repositories: [{ id: 'repo-1', name: 'repo', path: repo }] };
    let inventory = '';
    const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect }) { inventory = await collect({ operation: 'inventory' }); return JSON.stringify(report); } };
    await diagnose(run, withRepo, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    const value = JSON.parse(JSON.parse(inventory).excerpt) as { repositories: Array<{ layout?: { top?: string[]; truncated?: boolean }; cbm?: unknown }> };
    const entry = value.repositories[0];
    assert.deepEqual(entry.layout?.top, ['docs/', 'src/', 'README.md']);
    assert.equal(entry.layout?.truncated, false);
    assert.equal(entry.cbm, undefined);
    assert.ok(!(entry.layout?.top ?? []).some(item => item.includes('.hidden')));
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('repo_diff collects the diff between the production commit and HEAD', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'ops-repodiff-'));
  const git = (...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { stdio: 'ignore' });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
  });
  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const ok = false;\n');
    await git('init'); await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const base = (await promisify(execFile)('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const ok = true;\n');
    await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'change');
    const run = createRun();
    const promoted: Project = { ...project, repositories: [{ id: 'repo-1', name: 'repo', path: repo, productionCommits: { default: base } }] };
    let evidenceText = '';
    const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect }) { evidenceText = await collect({ operation: 'repo_diff' }); return JSON.stringify(report); } };
    await diagnose(run, promoted, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.match(evidenceText, /src\/app\.ts/);
    assert.match(evidenceText, /\+export const ok = true;/);
    const evidence = run.events.find(event => event.type === 'evidence');
    assert.ok(evidence?.type === 'evidence');
    assert.equal(evidence.evidence.operation, 'repo_diff');
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('multiple repositories are exposed in prompt and inventory and addressed by repoId', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-multi-'));
  const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
  });
  try {
    const first = path.join(root, 'order');
    const second = path.join(root, 'payment');
    for (const [dir, file, content] of [[first, 'order.ts', 'export const order = true;'], [second, 'payment.ts', 'export const payment = true;']] as const) {
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await writeFile(path.join(dir, 'src', file), content);
      await git(dir, 'init'); await git(dir, 'add', '.');
      await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    }
    const paymentHead = (await promisify(execFile)('git', ['-C', second, 'rev-parse', 'HEAD'])).stdout.trim();
    configureWorktreeDir(() => path.join(root, 'worktrees'));
    const multi: Project = {
      id: 'p', name: 'shop', resources: [],
      repositories: [
        { id: 'repo-order', name: 'order-service', path: first, description: '订单履约' },
        { id: 'repo-pay', name: 'payment-service', path: second, description: '支付回调', productionCommits: { default: paymentHead } },
      ],
    };
    const run = createRun();
    const prompts: string[] = [];
    const outputs: string[] = [];
    let inventory = '';
    const agent: DiagnosticAgentPort = {
      engine: 'test',
      async run({ prompt, collect }) {
        prompts.push(prompt);
        inventory = await collect({ operation: 'inventory' });
        outputs.push(await collect({ operation: 'repo_read', repoId: 'repo-order', argument: 'src/order.ts' }));
        outputs.push(await collect({ operation: 'repo_read', repoId: 'repo-pay', argument: 'src/payment.ts' }));
        outputs.push(await collect({ operation: 'repo_search', argument: 'payment' }));
        return JSON.stringify(report);
      },
    };
    const status = await diagnose(run, multi, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.equal(status, 'completed');
    assert.match(prompts[0], /order-service/);
    assert.match(prompts[0], /订单履约/);
    assert.match(prompts[0], /payment-service/);
    assert.ok(prompts[0].includes(paymentHead));
    assert.match(prompts[0], /repoId/);
    const summary = JSON.parse((JSON.parse(inventory) as { excerpt: string }).excerpt) as { resources: unknown[]; repositories: Array<{ id: string; name: string; description?: string; productionCommit: string | null; head: string | null; error?: string }> };
    assert.equal(summary.repositories.length, 2);
    assert.equal(summary.repositories[0].description, '订单履约');
    assert.equal(summary.repositories[1].productionCommit, paymentHead);
    assert.ok(summary.repositories.every(repository => typeof repository.head === 'string'));
    assert.match(outputs[0], /export const order = true;/);
    assert.match(outputs[1], /export const payment = true;/);
    assert.match(outputs[2], /Collection failed for repo_search: repoId is required/);
    assert.match(outputs[2], /repo-order \(order-service\)/);
    assert.match(outputs[2], /repo-pay \(payment-service\)/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repo_diff uses the selected repository production commit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-multidiff-'));
  const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
  });
  try {
    const first = path.join(root, 'order');
    const second = path.join(root, 'payment');
    await mkdir(path.join(first, 'src'), { recursive: true });
    await writeFile(path.join(first, 'src', 'order.ts'), 'export const ok = false;\n');
    await git(first, 'init'); await git(first, 'add', '.');
    await git(first, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const base = (await promisify(execFile)('git', ['-C', first, 'rev-parse', 'HEAD'])).stdout.trim();
    await mkdir(path.join(second), { recursive: true });
    await writeFile(path.join(second, 'app.ts'), 'export const ok = true;\n');
    await git(second, 'init'); await git(second, 'add', '.');
    await git(second, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const multi: Project = {
      ...project,
      repositories: [
        { id: 'repo-order', name: 'order-service', path: first, productionCommits: { default: base } },
        { id: 'repo-pay', name: 'payment-service', path: second },
      ],
    };
    const outputs: Record<string, string> = {};
    const agent: DiagnosticAgentPort = {
      engine: 'test',
      async run({ collect }) {
        outputs.order = await collect({ operation: 'repo_diff', repoId: 'repo-order' });
        outputs.pay = await collect({ operation: 'repo_diff', repoId: 'payment-service' });
        return JSON.stringify(report);
      },
    };
    const run = createRun();
    assert.equal(await diagnose(run, multi, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); }), 'completed');
    assert.match(outputs.order, /生产 commit 与 HEAD 之间没有差异/);
    assert.match(outputs.pay, /Collection failed for repo_diff: 仓库「payment-service」在资源组「default」未配置生产 commit/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository tools read the selected resource group production commit via worktree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-envcommit-'));
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { stdio: 'ignore' });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
  });
  try {
    configureWorktreeDir(() => path.join(root, 'worktrees'));
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const version = 1;\n');
    await git('init'); await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v1');
    const v1 = (await promisify(execFile)('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const version = 2;\n');
    await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v2');
    const scoped: Project = {
      ...project,
      repositories: [{ id: 'repo-1', name: 'repo', path: repo, productionCommits: { prod: v1 } }],
    };
    const output: { read?: string; search?: string; prompt?: string } = {};
    const agent: DiagnosticAgentPort = {
      engine: 'test',
      async run({ prompt, collect }) {
        output.prompt = prompt;
        output.read = await collect({ operation: 'repo_read', argument: 'src/app.ts' });
        output.search = await collect({ operation: 'repo_search', argument: 'version = 1' });
        return JSON.stringify(report);
      },
    };
    const prodRun: Run = { ...createRun(), environment: 'prod' };
    assert.equal(await diagnose(prodRun, scoped, agent, secrets, new AbortController().signal, event => { appendEvent(prodRun, event); }), 'completed');
    assert.ok(output.prompt?.includes(v1));
    assert.match(output.read ?? '', /export const version = 1;/);
    assert.doesNotMatch(output.read ?? '', /version = 2/);
    assert.match(output.search ?? '', /src\/app\.ts/);
    const defaultRun: Run = { ...createRun() };
    assert.equal(await diagnose(defaultRun, scoped, agent, secrets, new AbortController().signal, event => { appendEvent(defaultRun, event); }), 'completed');
    assert.ok(!output.prompt?.includes(v1));
    assert.match(output.read ?? '', /export const version = 2;/);
    assert.match(output.search ?? '', /No matches for/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('structured change drafts are kept as objects and redacted while legacy strings still parse', async () => {
  const run = createRun();
  const structured: Report = {
    ...report,
    changeDrafts: [
      { title: '调大连接池', target: 'datasource.yml', proposal: 'password=secret-value', impact: '降低等待', verification: '观察 P95', rollback: '恢复原值' },
      '调整前记录当前配置',
    ],
  };
  const agent: DiagnosticAgentPort = { engine: 'test', run: async () => JSON.stringify(structured) };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); }), 'completed');
  const reportEvent = run.events.find(event => event.type === 'report');
  assert.ok(reportEvent?.type === 'report');
  const drafts = reportEvent.report.changeDrafts;
  assert.equal(drafts.length, 2);
  assert.equal(typeof drafts[0], 'object');
  if (typeof drafts[0] !== 'string') {
    assert.equal(drafts[0].title, '调大连接池');
    assert.equal(drafts[0].target, 'datasource.yml');
    assert.match(drafts[0].proposal, /password=\[REDACTED\]/);
  }
  assert.equal(drafts[1], '调整前记录当前配置');
});

test('permission denials from the engine surface as events', async () => {
  const run = createRun();
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ callbacks }) {
      callbacks?.onDenied?.({ toolName: 'Bash', toolInput: { command: 'ls /etc' }, reason: 'Tool unavailable' });
      return JSON.stringify(report);
    },
  };
  await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  const denied = run.events.find(event => event.type === 'permission_denied');
  assert.ok(denied?.type === 'permission_denied');
  assert.equal(denied.toolName, 'Bash');
  assert.match(denied.toolInput ?? '', /ls .etc/);
  assert.equal(denied.reason, 'Tool unavailable');
});

test('diagnosis failures surface the real reason with a category', async () => {
  assert.equal(classifyDiagnosisError(new Error('HTTP 401 Unauthorized: invalid api key')), 'auth');
  assert.equal(classifyDiagnosisError(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })), 'timeout');
  assert.equal(classifyDiagnosisError(new Error('fetch failed: ECONNREFUSED')), 'network');
  assert.equal(classifyDiagnosisError(new Error('报告不是合法的 JSON')), 'parse');
  assert.equal(classifyDiagnosisError(new Error('引擎在采集过程中提前退出（未收到结构化报告）')), 'engine');
  assert.equal(classifyDiagnosisError(new Error('model unavailable')), 'engine');
  assert.equal(classifyDiagnosisError('unexpected string'), 'unknown');
  const run = createRun();
  const agent: DiagnosticAgentPort = { engine: 'test', run: async () => { throw new Error('HTTP 401 Unauthorized: invalid api key'); } };
  const status = await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'failed');
  const error = run.events.find(event => event.type === 'error');
  assert.ok(error?.type === 'error');
  assert.equal(error.category, 'auth');
  assert.match(error.message, /401/);
});

test('failed or cancelled turn keeps previous report and marks the failed turn', async () => {
  const run = createRun();
  appendEvent(run, { type: 'report', report });
  restoreConversation(run);
  const agent: DiagnosticAgentPort = { engine: 'test', run: async () => { throw new Error('model unavailable'); } };
  const status = await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); }, '请进一步检查', true);
  assert.equal(status, 'failed');
  const failedUser = run.turns?.at(-2);
  assert.equal(failedUser?.role, 'user');
  assert.equal(failedUser?.content, '请进一步检查');
  assert.equal(failedUser?.status, 'failed');
  const failedAssistant = run.turns?.at(-1);
  assert.equal(failedAssistant?.role, 'assistant');
  assert.equal(failedAssistant?.status, 'failed');
  assert.equal(failedAssistant?.report, undefined);
  assert.match(failedAssistant?.error ?? '', /model unavailable/);
  assert.equal(run.events.filter(event => event.type === 'report').length, 1);
});

test('failed turn is excluded from the next follow-up context', async () => {
  const run = createRun();
  const prompts: string[] = [];
  let fail = true;
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ prompt }) {
      prompts.push(prompt);
      if (fail) throw new Error('model unavailable');
      return JSON.stringify(report);
    },
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'failed');
  fail = false;
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit, '再试一次', true), 'completed');
  assert.ok(prompts[1].includes('Recent turns (up to 12): []. Latest complete report: null'), prompts[1]);
  assert.equal(prompts[1].includes('本轮诊断失败'), false);
  assert.deepEqual(run.turns?.map(turn => `${turn.role}:${turn.status}`), ['user:failed', 'assistant:failed', 'user:completed', 'assistant:completed']);
});

test('cancelled turn records a cancelled placeholder without a report', async () => {
  const run = createRun();
  const controller = new AbortController();
  const agent: DiagnosticAgentPort = { engine: 'test', run: async () => { controller.abort(); throw new Error('aborted'); } };
  const status = await diagnose(run, project, agent, secrets, controller.signal, event => { appendEvent(run, event); });
  assert.equal(status, 'cancelled');
  assert.equal(run.turns?.at(-2)?.status, 'cancelled');
  assert.equal(run.turns?.at(-1)?.status, 'cancelled');
  assert.equal(run.turns?.at(-1)?.content, '本轮已取消');
  assert.equal(run.events.some(event => event.type === 'report'), false);
});

test('failed collection returns the real reason and keeps the run completed', async () => {
  const run = createRun();
  const ssh: Resource = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'ssh', name: 'host', host: '127.0.0.1', port: 22, username: 'ops',
    fingerprint: `SHA256:${'a'.repeat(43)}`, logs: ['/var/log/app.log'], units: [], environment: 'default',
  };
  const projectWithHost: Project = { ...project, resources: [ssh] };
  let failed = '';
  let invalid = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      failed = await collect({ operation: 'log_tail', resourceId: ssh.id, argument: '/etc/passwd' });
      invalid = await collect({ operation: 'bogus' } as unknown as ToolInput);
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, projectWithHost, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.match(failed, /Collection failed for log_tail: Log path not allowed/);
  assert.match(failed, /\/var\/log\/app\.log/);
  assert.match(invalid, /Invalid tool input/);
  const failures = run.events.filter(event => event.type === 'tool_error');
  assert.equal(failures.length, 2);
  assert.ok(failures.every(event => event.type === 'tool_error' && event.message.length > 0));
  assert.equal(run.events.filter(event => event.type === 'evidence').length, 0);
});

test('collector executes every tool call without a call budget', async () => {
  const run = createRun();
  const results: string[] = [];
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      for (let index = 0; index < 20; index++) {
        results.push(await collect({ operation: 'repo_search', argument: '' }));
      }
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.equal(results.length, 20);
  assert.ok(results.every(result => !/budget exhausted/i.test(result)));
});

test('collection emits tool_start with argument and correlates the outcome by callId', async () => {
  const run = createRun();
  const ssh: Resource = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'ssh', name: 'host', host: '127.0.0.1', port: 22, username: 'ops',
    fingerprint: `SHA256:${'a'.repeat(43)}`, logs: ['/var/log/app.log'], units: [], environment: 'default',
  };
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      await collect({ operation: 'log_tail', resourceId: ssh.id, argument: '/etc/passwd' });
      await collect({ operation: 'bogus' } as unknown as ToolInput);
      return JSON.stringify(report);
    },
  };
  await diagnose(run, { ...project, resources: [ssh] }, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  const start = run.events.find(event => event.type === 'tool_start');
  assert.ok(start?.type === 'tool_start');
  assert.equal(start.operation, 'log_tail');
  assert.equal(start.resourceId, ssh.id);
  assert.equal(start.argument, '/etc/passwd');
  const failure = run.events.find(event => event.type === 'tool_error' && event.callId);
  assert.ok(failure?.type === 'tool_error');
  assert.equal(failure.callId, start.callId);
  const invalid = run.events.find(event => event.type === 'tool_error' && !event.callId);
  assert.ok(invalid?.type === 'tool_error');
});

test('skill_read returns the project skill body without registering evidence', async () => {
  const run = createRun();
  const projectWithSkill: Project = {
    ...project,
    skills: [{ id: '22222222-2222-4222-8222-222222222222', name: 'custom-skill', description: 'custom desc', content: '## Workflow\nDo the thing' }],
  };
  let body = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      body = await collect({ operation: 'skill_read', skillId: 'custom-skill' });
      return JSON.stringify(report);
    },
  };
  await diagnose(run, projectWithSkill, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.match(body, /<skill id="22222222-2222-4222-8222-222222222222"/);
  assert.match(body, /Do the thing/);
  assert.equal(run.events.filter(event => event.type === 'evidence').length, 0);
  const start = run.events.find(event => event.type === 'tool_start' && event.operation === 'skill_read');
  assert.ok(start?.type === 'tool_start');
  assert.equal(start.argument, 'custom-skill');
  const done = run.events.find(event => event.type === 'tool_done' && event.callId === start.callId);
  assert.ok(done?.type === 'tool_done', 'skill_read 成功必须发 tool_done 收口 tool_start');
  assert.equal(run.events.filter(event => event.type === 'tool_done').length, 1);
});

test('skill_read with an unknown skill reports a tool_error and lets the turn complete', async () => {
  const run = createRun();
  let reply = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      reply = await collect({ operation: 'skill_read', skillId: 'missing-skill' });
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.match(reply, /Unknown skill/);
  assert.ok(run.events.some(event => event.type === 'tool_error' && event.operation === 'skill_read'));
  assert.equal(run.events.filter(event => event.type === 'evidence').length, 0);
});

test('diagnose filters injected builtin skills by mode and enabled environment resources', async () => {
  const mysqlEnabled = { id: '33333333-3333-4333-8333-333333333331', kind: 'mysql' as const, name: 'orders-db', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders', environment: 'default', enabled: true };
  const redisDisabled = { id: '33333333-3333-4333-8333-333333333332', kind: 'redis' as const, mode: 'standalone' as const, name: 'cache', host: '127.0.0.1', port: 6379, environment: 'default', enabled: false };
  const nginxOtherEnv = { id: '33333333-3333-4333-8333-333333333333', kind: 'nginx' as const, name: 'gw', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'d'.repeat(43)}`, logFiles: [], nginxBinary: 'nginx', environment: 'staging', enabled: true };
  const scoped: Project = { ...project, resources: [mysqlEnabled, redisDisabled, nginxOtherEnv] };

  let incidentPrompt = '';
  await diagnose(createRun(), scoped, {
    engine: 'test',
    async run({ prompt }) { incidentPrompt = prompt; return JSON.stringify(report); },
  }, secrets, new AbortController().signal, () => undefined);
  assert.match(incidentPrompt, /mysql-slow-query/);
  assert.match(incidentPrompt, /app-exception/);
  assert.doesNotMatch(incidentPrompt, /redis-memory-pressure/);
  assert.doesNotMatch(incidentPrompt, /nginx-upstream-error/);

  let dataPrompt = '';
  await diagnose({ ...createRun(), mode: 'data' }, scoped, {
    engine: 'test',
    async run({ prompt }) { dataPrompt = prompt; return JSON.stringify(report); },
  }, secrets, new AbortController().signal, () => undefined);
  assert.match(dataPrompt, /large-table-safe-aggregation/);
  assert.doesNotMatch(dataPrompt, /mysql-slow-query/);
  assert.doesNotMatch(dataPrompt, /app-exception/);
});

test('diagnose in data mode injects data catalog index, trims non-SQL resources from inventory, and supports data_catalog_read', async () => {
  const mysqlEnabled = { id: '33333333-3333-4333-8333-333333333341', kind: 'mysql' as const, name: 'orders-db', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders', environment: 'default', enabled: true };
  const redisEnabled = { id: '33333333-3333-4333-8333-333333333342', kind: 'redis' as const, mode: 'standalone' as const, name: 'cache', host: '127.0.0.1', port: 6379, environment: 'default', enabled: true };
  const scoped: Project = {
    ...project,
    resources: [mysqlEnabled, redisEnabled],
    dataCatalog: {
      tables: [{ id: '11111111-1111-4111-8111-111111111111', table: 'orders', summary: '订单主表', tier: 'detail', requiredFilterColumns: ['created_at'], preferredChunkColumn: 'created_at', preferredChunkMode: 'time' }],
      metrics: [{ id: '22222222-2222-4222-8222-222222222222', name: '有效 GMV', aliases: [], definition: '已支付订单总额', sourceTables: ['orders'], additive: true }],
      templates: [],
    },
  };
  const run = { ...createRun(), mode: 'data' as const };
  let capturedPrompt = '';
  let catalogReply = '';
  let capturedToolDesc = '';
  const status = await diagnose(run, scoped, {
    engine: 'test',
    async run({ prompt, collect, context }) {
      capturedPrompt = prompt;
      capturedToolDesc = context?.toolDescription ?? '';
      catalogReply = await collect({ operation: 'data_catalog_read', argument: 'table:orders' });
      return JSON.stringify(report);
    },
  }, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.match(capturedPrompt, /Project data catalog/);
  assert.match(capturedPrompt, /orders-db/);
  assert.doesNotMatch(capturedPrompt, /"name":"cache"/, 'data mode inventory omits non-SQL resources');
  assert.doesNotMatch(capturedToolDesc, /redis_read/, 'data mode toolDescription omits Redis');
  assert.match(catalogReply, /created_at/);
  assert.ok(run.events.some(event => event.type === 'tool_start' && event.operation === 'data_catalog_read'));
  assert.ok(run.events.some(event => event.type === 'tool_done'));
});

test('streaming text deltas are buffered at newline boundaries and flushed at run end', async () => {
  const run = createRun();
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ callbacks }) {
      callbacks?.onText?.('正在');
      callbacks?.onText?.('检查连接池');
      callbacks?.onText?.('。\n');
      callbacks?.onText?.('接下来看日志');
      return JSON.stringify(report);
    },
  };
  const texts: string[] = [];
  await diagnose(run, project, agent, secrets, new AbortController().signal, event => {
    if (event.type === 'text') texts.push(event.text);
  });
  assert.deepEqual(texts, ['正在检查连接池。\n', '接下来看日志']);
});

test('usage snapshots are emitted as events while the agent runs', async () => {
  const run = createRun();
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ callbacks }) {
      callbacks?.onUsage?.({ inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 50 });
      callbacks?.onUsage?.({ inputTokens: 3000, cacheReadTokens: 4000, outputTokens: 60 });
      return JSON.stringify(report);
    },
  };
  await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  const usage = run.events.filter(event => event.type === 'usage');
  assert.equal(usage.length, 2);
  assert.deepEqual(usage[1].usage, { inputTokens: 3000, cacheReadTokens: 4000, outputTokens: 60 });
});

const sshResource = (id: string, name = 'host'): Resource => ({
  id, kind: 'ssh', name, host: '127.0.0.1', port: 22, username: 'ops',
  fingerprint: `SHA256:${'a'.repeat(43)}`, logs: ['/var/log/app.log'], units: [], environment: 'default',
});
const mysqlResource: Resource = { id: '22222222-2222-4222-8222-222222222222', kind: 'mysql', name: 'orders', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders', environment: 'default' };

test('resolveResourceId matches id and unique name, reports clear error otherwise', () => {
  const first = sshResource('11111111-1111-4111-8111-111111111111', 'host');
  const duplicate = sshResource('33333333-3333-4333-8333-333333333333', 'host');
  const projectWithResources: Project = { ...project, resources: [first, duplicate, mysqlResource] };
  assert.deepEqual(resolveResourceId(projectWithResources, first.id), { ok: true, id: first.id });
  assert.deepEqual(resolveResourceId(projectWithResources, 'orders'), { ok: true, id: mysqlResource.id });
  const ambiguous = resolveResourceId(projectWithResources, 'host');
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.match(ambiguous.message, /ambiguous/);
    assert.match(ambiguous.message, /Available resources:/);
  }
  const missing = resolveResourceId(project, 'nope');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.message, /not found/);
});

test('toolInput accepts non-UUID resourceId and rejects empty string', () => {
  assert.equal(toolInput.safeParse({ operation: 'host_read', resourceId: 'opsdemo-ssh' }).success, true);
  assert.equal(toolInput.safeParse({ operation: 'host_read', resourceId: '' }).success, false);
  assert.equal(toolInput.safeParse({ operation: 'host_read', resourceId: 'x'.repeat(121) }).success, false);
});

test('unknown resourceId returns actionable failure instead of Invalid UUID', async () => {
  const run = createRun();
  const host = sshResource('11111111-1111-4111-8111-111111111111');
  let collected = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      collected = await collect({ operation: 'host_read', resourceId: 'opsdemo-ssh' });
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, { ...project, resources: [host] }, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.match(collected, /Unknown resourceId "opsdemo-ssh"/);
  assert.match(collected, /Available resources:/);
  const error = run.events.find(event => event.type === 'tool_error');
  assert.ok(error?.type === 'tool_error');
  assert.doesNotMatch(error.message, /Invalid UUID/);
  assert.match(error.message, /Available resources:/);
});

test('resourceId given as unique resource name resolves to the resource UUID in events', async () => {
  const run = createRun();
  const host = sshResource('11111111-1111-4111-8111-111111111111', 'opsdemo-ssh');
  let collected = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      collected = await collect({ operation: 'log_tail', resourceId: 'opsdemo-ssh', argument: '/etc/passwd' });
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, { ...project, resources: [host] }, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  const start = run.events.find(event => event.type === 'tool_start');
  assert.ok(start?.type === 'tool_start');
  assert.equal(start.resourceId, host.id);
  const error = run.events.find(event => event.type === 'tool_error' && event.callId);
  assert.ok(error?.type === 'tool_error');
  assert.equal(error.resourceId, host.id);
  assert.match(error.message, /Log path not allowed/);
  assert.doesNotMatch(error.message, /Invalid UUID|Unknown resourceId/);
  assert.doesNotMatch(collected, /Invalid UUID|Unknown resourceId/);
});

test('report parsing drops non-UUID evidenceIds instead of failing the turn', async () => {
  const run = createRun();
  const evidenceId = 'bcba9a46-7791-4b25-939b-9c464c0d702b';
  appendEvent(run, { type: 'evidence', evidence: { id: evidenceId, at: run.createdAt, operation: 'inventory', excerpt: 'ok' } });
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    run: async () => JSON.stringify({ ...report, findings: [{ ...report.findings[0], evidenceIds: ['evidence-1', evidenceId, 'not-a-uuid'] }] }),
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'completed');
  const emitted = run.events.filter(event => event.type === 'report').at(-1);
  assert.ok(emitted?.type === 'report');
  assert.deepEqual(emitted.report.findings[0].evidenceIds, [evidenceId]);
  assert.equal(emitted.report.findings[0].confidence, 'high');
  assert.equal(run.events.some(event => event.type === 'error'), false);
});

test('report with only non-UUID evidenceIds degrades confidence to low', async () => {
  const run = createRun();
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    run: async () => JSON.stringify({ ...report, findings: [{ ...report.findings[0], evidenceIds: ['evidence-1', 'fake'] }] }),
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'completed');
  const emitted = run.events.filter(event => event.type === 'report').at(-1);
  assert.ok(emitted?.type === 'report');
  assert.deepEqual(emitted.report.findings[0].evidenceIds, []);
  assert.equal(emitted.report.findings[0].confidence, 'low');
  assert.equal(run.events.some(event => event.type === 'error'), false);
});

test('report summary and finding title are kept and excerpted', async () => {
  const run = createRun();
  const withSummary: Report = { ...report, summary: '连接池耗尽导致超时', findings: [{ ...report.findings[0], title: '连接池耗尽' }] };
  const agent: DiagnosticAgentPort = { engine: 'test', run: async () => JSON.stringify(withSummary) };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); }), 'completed');
  const emitted = run.events.find(event => event.type === 'report');
  assert.ok(emitted?.type === 'report');
  assert.equal(emitted.report.summary, '连接池耗尽导致超时');
  assert.equal(emitted.report.findings[0].title, '连接池耗尽');
});

test('diagnosis inventory and resource resolution are scoped to the selected resource group', async () => {
  const defaultHost = sshResource('11111111-1111-4111-8111-111111111111', 'host-default');
  const prodHost: Resource = { ...sshResource('44444444-4444-4444-8444-444444444444', 'host-prod'), environment: 'prod' };
  const prodDb: Resource = { ...mysqlResource, id: '55555555-5555-4555-8555-555555555555', name: 'orders-prod', environment: 'prod' };
  const scopedProject: Project = { ...project, resources: [defaultHost, prodHost, prodDb] };
  const run: Run = { ...createRun(), environment: 'prod' };
  let inventoryExcerpt = '';
  let crossEnvResult = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      inventoryExcerpt = (JSON.parse(await collect({ operation: 'inventory' })) as { excerpt: string }).excerpt;
      crossEnvResult = await collect({ operation: 'host_read', resourceId: defaultHost.id, argument: 'load' });
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, scopedProject, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  const resources = (JSON.parse(inventoryExcerpt) as { resources: Array<{ name: string }> }).resources;
  assert.deepEqual(resources.map(resource => resource.name), ['host-prod', 'orders-prod']);
  assert.match(crossEnvResult, /Invalid resourceId/);
  assert.match(crossEnvResult, /host-prod/);
  assert.doesNotMatch(crossEnvResult, /host-default/);
  assert.equal(run.events.some(event => event.type === 'evidence' && event.evidence.operation === 'host_read'), false);
});

test('disabled resource is hidden from the agent within the selected environment', async () => {
  const enabledHost: Resource = { ...sshResource('44444444-4444-4444-8444-444444444445', 'host-enabled'), environment: 'prod' };
  const disabledDb: Resource = { ...mysqlResource, id: '55555555-5555-4555-8555-555555555556', name: 'orders-prod-off', environment: 'prod', enabled: false };
  const scopedProject: Project = { ...project, resources: [enabledHost, disabledDb] };
  const run: Run = { ...createRun(), environment: 'prod' };
  let inventoryExcerpt = '';
  let disabledResult = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      inventoryExcerpt = (JSON.parse(await collect({ operation: 'inventory' })) as { excerpt: string }).excerpt;
      disabledResult = await collect({ operation: 'sql_query', resourceId: disabledDb.id, argument: 'SELECT 1' });
      return JSON.stringify(report);
    },
  };
  const status = await diagnose(run, scopedProject, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  const resources = (JSON.parse(inventoryExcerpt) as { resources: Array<{ name: string; environment: string }> }).resources;
  assert.deepEqual(resources.map(resource => [resource.name, resource.environment]), [['host-enabled', 'prod']]);
  assert.match(disabledResult, /Invalid resourceId/);
  assert.doesNotMatch(disabledResult, /orders-prod-off/);
});

test('disabled repository is hidden from the agent', async () => {
  const repoA = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-enabled-'));
  const repoB = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-disabled-'));
  try {
    for (const dir of [repoA, repoB]) {
      await writeFile(path.join(dir, 'index.js'), 'export const ok = true;');
      await new Promise<void>((resolve, reject) => {
        const child = spawn('git', ['-C', dir, 'init'], { stdio: 'ignore' });
        child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
      });
    }
    const projectWithRepos: Project = {
      ...project,
      repositories: [
        { id: 'repo-enabled', name: 'enabled-repo', path: repoA },
        { id: 'repo-disabled', name: 'disabled-repo', path: repoB, enabled: false },
      ],
    };
    const run = createRun();
    let inventoryExcerpt = '';
    let disabledRepoResult = '';
    let promptText = '';
    const agent: DiagnosticAgentPort = {
      engine: 'test',
      async run({ prompt, collect }) {
        promptText = prompt;
        inventoryExcerpt = (JSON.parse(await collect({ operation: 'inventory' })) as { excerpt: string }).excerpt;
        disabledRepoResult = await collect({ operation: 'repo_search', repoId: 'disabled-repo', argument: 'ok' });
        return JSON.stringify(report);
      },
    };
    const status = await diagnose(run, projectWithRepos, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.equal(status, 'completed');
    const repositories = (JSON.parse(inventoryExcerpt) as { repositories: Array<{ id: string; name: string }> }).repositories;
    assert.deepEqual(repositories.map(repository => repository.name), ['enabled-repo']);
    assert.match(disabledRepoResult, /Unknown repoId/);
    assert.doesNotMatch(promptText, /disabled-repo/);
  } finally {
    await rm(repoA, { recursive: true, force: true });
    await rm(repoB, { recursive: true, force: true });
  }
});

test('http_call evidence keeps responses larger than the default 8KB excerpt cap', async () => {
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('z'.repeat(20 * 1024)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const httpResource: Resource = {
      id: 'http-1', kind: 'http', name: 'metrics', environment: 'default', baseUrl: `http://127.0.0.1:${address.port}`,
      auth: 'none', allowedMethods: ['GET'], allowedPaths: [], docs: '',
    };
    const run = createRun();
    let evidenceText = '';
    const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect }) { evidenceText = await collect({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/big' }); return JSON.stringify(report); } };
    const status = await diagnose(run, { ...project, resources: [httpResource] }, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.equal(status, 'completed');
    const evidence = JSON.parse(evidenceText) as { excerpt: string };
    assert.ok(evidence.excerpt.length > 20 * 1024, 'http evidence should not be cut at 8192 bytes');
    assert.doesNotMatch(evidence.excerpt, /OUTPUT TRUNCATED/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('follow-up emits context_truncated when prior turns exceed the conversation budget', async () => {
  const run = createRun();
  // 预置 14 轮已完成对话，超出 CONVERSATION_BUDGET.maxTurns(12)，追问时必然裁剪
  for (let index = 0; index < 28; index++) {
    run.turns!.push({
      id: `turn-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      content: `第 ${index} 轮内容`, status: 'completed',
    });
  }
  const agent: DiagnosticAgentPort = { engine: 'test', async run() { return JSON.stringify(report); } };
  await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); }, '继续排查', true);
  const truncation = run.events.find(event => event.type === 'context_truncated');
  assert.ok(truncation?.type === 'context_truncated', 'context_truncated event was not emitted');
  assert.ok(truncation.turns > 0, 'dropped turn count should be positive');
});

test('no context_truncated event when prior conversation fits the budget', async () => {
  const run = createRun();
  run.turns!.push({ id: 'u', role: 'user', at: new Date().toISOString(), content: '首轮问题', status: 'completed' });
  const agent: DiagnosticAgentPort = { engine: 'test', async run() { return JSON.stringify(report); } };
  await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); }, '继续', true);
  assert.equal(run.events.filter(event => event.type === 'context_truncated').length, 0);
});


/** 假 Grafana：/api/ds/query 返回两条 series，时间点部分重叠以验证对齐。 */
function fakeGrafanaServer() {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/ds/query')) {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: { A: { frames: [
        { schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'p99', type: 'number' }] }, data: { values: [[1, 3], [10, 30]] } },
        { schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'errors', type: 'number' }] }, data: { values: [[1, 2], [1, 2]] } },
      ] } } }));
      return;
    }
    res.writeHead(404); res.end();
  });
  return server;
}

test('grafana_query evidence keeps a result table and evidence_read pages it by id', async () => {
  const server = fakeGrafanaServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const grafana: Resource = {
      id: 'graf-1', kind: 'grafana', name: 'grafana', environment: 'default', baseUrl: `http://127.0.0.1:${address.port}`,
      auth: 'none', allowedDashboards: [], allowedDatasources: ['*'],
    };
    const run = createRun();
    let first = '';
    let second = '';
    const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect }) {
      first = await collect({ operation: 'grafana_query', resourceId: 'graf-1', datasourceUid: 'prom', expr: 'up' });
      const { id } = JSON.parse(first) as { id: string };
      second = await collect({ operation: 'evidence_read', evidenceId: id, columns: ['errors'] });
      return JSON.stringify(report);
    } };
    const status = await diagnose(run, { ...project, resources: [grafana] }, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.equal(status, 'completed');
    const firstEvidence = JSON.parse(first) as { id: string; operation: string; excerpt: string; table?: unknown; tableMeta?: { rows: number; columns: string[]; truncated: boolean } };
    assert.equal(firstEvidence.operation, 'grafana_query');
    assert.equal('table' in firstEvidence, false, 'tool return to LLM must strip raw table');
    assert.deepEqual(firstEvidence.tableMeta, { rows: 3, columns: ['time', 'p99', 'errors'], truncated: false });
    assert.match(firstEvidence.excerpt, /"columns":\["time","p99","errors"\]/);
    assert.match(firstEvidence.excerpt, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/, 'time column is rendered as ISO string');
    const hostEvent = run.events.find(event => event.type === 'evidence' && event.evidence.id === firstEvidence.id);
    assert.ok(hostEvent && hostEvent.type === 'evidence' && hostEvent.evidence.table, 'evidence event carries the table');
    assert.deepEqual(hostEvent.evidence.table.columns.map(column => column.name), ['time', 'p99', 'errors']);
    // 时间点 1、2、3 对齐成 3 行；p99 在 t=2 缺失、errors 在 t=3 缺失，都填 null
    assert.deepEqual(hostEvent.evidence.table.rows, [[1, 10, 1], [2, null, 2], [3, 30, null]]);
    const page = JSON.parse(second) as { operation: string; evidenceId: string; table: ResultTable };
    assert.equal(page.operation, 'evidence_read');
    assert.equal(page.evidenceId, firstEvidence.id);
    assert.deepEqual(page.table.columns, [{ name: 'errors', type: 'number' }]);
    assert.deepEqual(page.table.rows, [[1], [2], [null]]);
    assert.equal(page.table.truncated, false);
    assert.match(page.table.note!, /rows 0-3 of 3/);
    assert.equal(run.events.filter(event => event.type === 'evidence' && event.evidence.operation === 'evidence_read').length, 0, 'evidence_read does not register duplicate evidence');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('evidence_read on an evidence without a table returns an actionable error', async () => {
  const run = createRun();
  let second = '';
  const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect }) {
    // inventory 是本地分支且返回普通对象（非 ResultTable），其证据没有 table
    const first = await collect({ operation: 'inventory' });
    const { id } = JSON.parse(first) as { id: string };
    second = await collect({ operation: 'evidence_read', evidenceId: id });
    return JSON.stringify(report);
  } };
  const status = await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.match(second, /^Collection failed for evidence_read: .*没有结构化结果表/);
  assert.ok(run.events.some(event => event.type === 'tool_error' && event.operation === 'evidence_read'));
});

test('analyze callback transforms a previous result table and registers an analyze evidence that inherits resourceId', async () => {
  const server = fakeGrafanaServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const grafana: Resource = {
      id: 'graf-1', kind: 'grafana', name: 'grafana', environment: 'default', baseUrl: `http://127.0.0.1:${address.port}`,
      auth: 'none', allowedDashboards: [], allowedDatasources: ['*'],
    };
    const run = createRun();
    let analyzed = '';
    const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect, analyze }) {
      const first = JSON.parse(await collect({ operation: 'grafana_query', resourceId: 'graf-1', datasourceUid: 'prom', expr: 'up' })) as { id: string };
      assert.ok(analyze, 'diagnosis must inject the analyze callback');
      analyzed = await analyze!({ evidenceId: first.id, action: 'aggregate', metrics: [{ fn: 'count' }, { fn: 'max', column: 'p99' }] });
      return JSON.stringify(report);
    } };
    const status = await diagnose(run, { ...project, resources: [grafana] }, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
    assert.equal(status, 'completed');
    const result = JSON.parse(analyzed) as { id: string; operation: string; resourceId?: string; table?: unknown; tableMeta?: { rows: number; columns: string[]; truncated: boolean } };
    assert.equal(result.operation, 'analyze');
    assert.equal(result.resourceId, 'graf-1', 'analyze evidence inherits the source resourceId');
    assert.equal('table' in result, false, 'analyze tool return to LLM must strip raw table');
    assert.deepEqual(result.tableMeta, { rows: 1, columns: ['count_rows0', 'max_p99'], truncated: false });
    const starts = run.events.filter(event => event.type === 'tool_start' && event.operation === 'analyze');
    assert.equal(starts.length, 1);
    const analyzeEvent = run.events.find(event => event.type === 'evidence' && event.evidence.id === result.id);
    assert.ok(analyzeEvent && analyzeEvent.type === 'evidence' && analyzeEvent.evidence.table, 'analyze evidence is registered in run events');
    assert.deepEqual(analyzeEvent.evidence.table.columns.map(column => column.name), ['count_rows0', 'max_p99']);
    assert.deepEqual(analyzeEvent.evidence.table.rows, [[3, 30]]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('analyze callback reports invalid input and unknown evidence without failing the turn', async () => {
  const run = createRun();
  const replies: string[] = [];
  const agent: DiagnosticAgentPort = { engine: 'test', async run({ collect, analyze }) {
    await collect({ operation: 'inventory' });
    replies.push(await analyze!({ evidenceId: '00000000-0000-4000-8000-000000000000', action: 'filter' }));
    replies.push(await analyze!({ evidenceId: '00000000-0000-4000-8000-000000000000', action: 'explode' as never }));
    return JSON.stringify(report);
  } };
  const status = await diagnose(run, project, agent, secrets, new AbortController().signal, event => { appendEvent(run, event); });
  assert.equal(status, 'completed');
  assert.match(replies[0], /^Analysis failed: .*没有 id 为/);
  assert.match(replies[1], /^Invalid analyze input:/);
  assert.equal(run.events.filter(event => event.type === 'tool_error' && event.operation === 'analyze').length, 2);
});

test('ungrounded findings are degraded to low confidence and the gap is recorded', async () => {
  const run = createRun();
  let calls = 0;
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    run: async () => {
      calls++;
      return JSON.stringify({ ...report, findings: [{ ...report.findings[0], confidence: 'medium', evidenceIds: [] }] });
    },
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'completed');
  const emitted = run.events.find(event => event.type === 'report');
  assert.ok(emitted?.type === 'report');
  assert.equal(emitted.report.findings[0].confidence, 'low');
  assert.ok(emitted.report.gaps.some(gap => /缺少可引用证据/.test(gap)));
  assert.equal(calls, 1, 'grounding must not trigger extra model calls');
});

test('grounded findings keep their confidence and add no grounding gap', async () => {
  const run = createRun();
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ collect }) {
      const evidence = JSON.parse(await collect({ operation: 'inventory' })) as { id: string };
      return JSON.stringify({
        ...report,
        findings: [{ ...report.findings[0], confidence: 'high', evidenceIds: [evidence.id] }],
        gaps: [],
      });
    },
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, project, agent, secrets, new AbortController().signal, emit), 'completed');
  const emitted = run.events.find(event => event.type === 'report');
  assert.ok(emitted?.type === 'report');
  assert.equal(emitted.report.findings[0].confidence, 'high');
  assert.ok(!emitted.report.gaps.some(gap => /缺少可引用证据/.test(gap)));
});

test('diagnose pre-loads inventory with repo layout on first turn and passes scoped toolDescription', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'ops-preload-inv-'));
  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'index.ts'), 'export const ok = true;\n');
    const scopedProject: Project = {
      id: 'p-preload',
      name: 'preload',
      repositories: [{ id: 'r1', name: 'api', path: repo }],
      resources: [{ id: 'db-1', kind: 'mysql', name: 'orders', environment: 'default', host: '127.0.0.1', port: 3306, username: 'ro', database: 'orders' }],
    };
    const run = createRun();
    let capturedPrompt = '';
    let capturedToolDesc = '';
    let capturedSystem = '';
    const agent: DiagnosticAgentPort = {
      engine: 'test',
      async run({ prompt, context }) {
        capturedPrompt = prompt;
        capturedToolDesc = context?.toolDescription ?? '';
        capturedSystem = context?.systemPrompt ?? '';
        return JSON.stringify(report);
      },
    };
    const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
    assert.equal(await diagnose(run, scopedProject, agent, secrets, new AbortController().signal, emit), 'completed');
    assert.match(capturedPrompt, /Pre-loaded inventory/);
    assert.match(capturedPrompt, /"orders"/);
    assert.match(capturedPrompt, /"src\/"/);
    assert.match(capturedToolDesc, /sql_query/);
    assert.doesNotMatch(capturedToolDesc, /k8s_status/);
    assert.match(capturedSystem, /For MySQL\/PostgreSQL/);
    assert.doesNotMatch(capturedSystem, /For Kubernetes resources/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('diagnose script callback orchestrates repo reads, registers real evidenceIds, and grounds findings', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'ops-script-e2e-'));
  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'a.ts'), 'export const a = "ALPHA";\n');
    await writeFile(path.join(repo, 'src', 'b.ts'), 'export const b = "BETA";\n');
    const execFileAsync = promisify(execFile);
    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['add', '.'], { cwd: repo });
    await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], { cwd: repo });
    const scopedProject: Project = { id: 'p-script', name: 'script-proj', repositories: [{ id: 'r1', name: 'api', path: repo }], resources: [] };
    const run = createRun();
    const agent: DiagnosticAgentPort = {
      engine: 'test',
      async run({ script }) {
        assert.ok(script, 'diagnose must supply script callback');
        const out = await script({
          purpose: 'read all ts files',
          code: `
            const listed = await collect({ operation: 'repo_files', argument: '*.ts' });
            const files = JSON.parse(listed.excerpt).files;
            const reads = await Promise.all(files.map(f => collect({ operation: 'repo_read', argument: f })));
            return reads.map(r => ({ id: r.id, hasAlpha: r.excerpt.includes('ALPHA'), hasBeta: r.excerpt.includes('BETA') }));
          `,
        });
        assert.match(out, /"hasAlpha":true/);
        assert.match(out, /"hasBeta":true/);
        const ids = [...out.matchAll(/"id":"([0-9a-f-]{36})"/g)].map(m => m[1]);
        assert.equal(ids.length, 2);
        return JSON.stringify({ ...report, findings: [{ title: '脚本采集命中', cause: '确认源码内容', confidence: 'high', evidenceIds: ids }], gaps: [] });
      },
    };
    const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
    assert.equal(await diagnose(run, scopedProject, agent, secrets, new AbortController().signal, emit), 'completed');
    const reportEv = run.events.find(event => event.type === 'report');
    assert.ok(reportEv?.type === 'report');
    assert.equal(reportEv.report.findings[0].confidence, 'high');
    assert.ok(run.events.some(event => event.type === 'tool_start' && event.operation === 'script'));
    assert.ok(run.events.filter(event => event.type === 'evidence' && event.evidence.operation === 'repo_read').length === 2);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('diagnose injects active project memories, emits memory_injected, handles memory_read locally and increments hitCount', async () => {
  const projectWithMemories: Project = {
    id: 'p-mem',
    name: 'mem-proj',
    repositories: [],
    resources: [],
    memories: [{
      id: 'mem-1',
      category: 'pitfall',
      title: '慢查询分片规则',
      content: '查询 billing_logs 必须按 biz_date 走 sql_chunked_query',
      status: 'active',
      source: 'auto',
      reviewed: true,
      pinned: true,
      tags: ['billing_logs'],
      hitCount: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    }],
  };
  const run = createRun();
  let seenPrompt = '';
  let readOut = '';
  const agent: DiagnosticAgentPort = {
    engine: 'test',
    async run({ prompt, collect }) {
      seenPrompt = prompt;
      readOut = await collect({ operation: 'memory_read', memoryId: 'mem-1' });
      return JSON.stringify({ ...report, findings: [] });
    },
  };
  const emit = (event: Parameters<typeof appendEvent>[1]) => { appendEvent(run, event); };
  assert.equal(await diagnose(run, projectWithMemories, agent, secrets, new AbortController().signal, emit), 'completed');
  assert.match(seenPrompt, /慢查询分片规则/);
  assert.match(readOut, /sql_chunked_query/);
  assert.ok(run.events.some(event => event.type === 'memory_injected' && event.memories.some(m => m.id === 'mem-1')));
  assert.ok(run.events.some(event => event.type === 'tool_start' && event.operation === 'memory_read'));
  assert.equal(run.events.some(event => event.type === 'evidence' && event.evidence.operation === 'memory_read'), false);
  // 注入 1 次 + memory_read 1 次 = 2
  assert.equal(projectWithMemories.memories?.[0].hitCount, 2);
});
