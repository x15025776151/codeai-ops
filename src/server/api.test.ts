import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { DiagnosticAgentPort } from './agent.js';
import type { Project, Repository, Run } from '../shared/contracts.js';
let startServer: typeof import('./main.js').startServer;

let appServer: Server;
let flushStore: () => Promise<void>;
let url: string;
let root: string;
let repo: string;
let repo2: string;
const releaseAgentWaiters: Array<() => void> = [];
const releaseAgent = () => { while (releaseAgentWaiters.length) releaseAgentWaiters.pop()!(); };
let holdAgent = false;
let failOnce = false;
/** 让 agent 采集一条证据后再阻塞，用于验证证据落盘节流。 */
let collectThenHold = false;
const agent: DiagnosticAgentPort = {
  engine: 'test',
  async run({ prompt, collect, callbacks }) {
    if (collectThenHold) await collect({ operation: 'inventory' });
    if (holdAgent) await new Promise<void>(resolve => { releaseAgentWaiters.push(resolve); });
    if (failOnce) { failOnce = false; throw new Error('model unavailable'); }
    callbacks?.onUsage?.({ inputTokens: 1200, cacheReadTokens: 800, outputTokens: 90 });
    return JSON.stringify({ findings: [{ cause: prompt.includes('Continue the existing') ? '结合上一轮继续排查' : '首轮诊断', confidence: 'low', evidenceIds: [] }], gaps: [], nextSteps: [], changeDrafts: [] });
  },
};

const gitHead = (cwd: string) => execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve() : reject(new Error('git init failed')));
});

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ops-api-'));
  repo = path.join(root, 'repo'); await mkdir(repo);
  await git(repo, 'init');
  await writeFile(path.join(repo, 'index.js'), 'export const ok = true;');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
  repo2 = path.join(root, 'repo-commit'); await mkdir(repo2);
  await git(repo2, 'init');
  await writeFile(path.join(repo2, 'app.js'), 'export const v = 1;');
  await git(repo2, 'add', '.');
  await git(repo2, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
  process.env.CODEAI_OPS_HOME = path.join(root, 'data');
  process.env.NODE_ENV = 'test';
  ({ startServer } = await import('./main.js'));
  const runtime = await startServer({ restoreState: false, agent, token: false });
  flushStore = runtime.flush;
  appServer = runtime.app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => appServer.once('listening', resolve));
  const address = appServer.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  url = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => appServer.close(() => resolve()));
  delete process.env.CODEAI_OPS_HOME;
  delete process.env.NODE_ENV;
});

test('project is created with a local git repository', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'test', repositories: [{ name: 'test', path: repo }] }) });
  assert.equal(created.status, 201);
  const project = (await created.json() as { data: Project }).data;
  assert.equal(project.repositories[0].name, 'test');
});

test('each diagnostic run uses the codeai engine and rejects removed engine APIs', async () => {
  const headers = { 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${url}/api/v1/agent-engine`, { headers })).status, 404);
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: projects[0].id, symptom: '发起默认引擎诊断', modelConsent: true }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  assert.equal(run.engine, 'codeai');
  assert.equal(run.mode, 'incident');
  const invalid = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: projects[0].id, symptom: '旧引擎参数', modelConsent: true, engine: 'claude' }) });
  assert.equal(invalid.status, 400);
  for (let attempt = 0; attempt < 100; attempt++) {
    const saved = (await (await fetch(`${url}/api/v1/runs/${run.id}`)).json() as { data: Run }).data;
    if (saved.status !== 'running') { assert.equal(saved.status, 'completed'); return; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('diagnosis timed out');
});

test('analysis runs persist their mode and reject unknown modes', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const project = projects[0];
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '评估 orders 索引方案', modelConsent: true, mode: 'general' }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  assert.equal(run.mode, 'general');
  const invalid = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '未知模式', modelConsent: true, mode: 'nope' }) });
  assert.equal(invalid.status, 400);
  for (let attempt = 0; attempt < 100; attempt++) {
    const saved = (await (await fetch(`${url}/api/v1/runs/${run.id}`, { headers })).json() as { data: Run }).data;
    if (saved.status !== 'running') {
      assert.equal(saved.status, 'completed');
      assert.equal(saved.mode, 'general');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('analysis timed out');
});

test('runtime endpoint is validated and serialized without credentials', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const pprof = createServer((req, res) => {
    if (req.url === '/debug/pprof/') { res.end('<html><title>/debug/pprof/</title> heap allocs goroutine</html>'); return; }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(resolve => pprof.listen(0, '127.0.0.1', resolve));
  const port = (pprof.address() as { port: number }).port;
  try {
    const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
    const project = projects[0];
    const config = { kind: 'runtime', name: 'go-api', host: '127.0.0.1', port, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none' };
    const created = await fetch(`${url}/api/v1/projects/${project.id}/resources`, { method: 'POST', headers, body: JSON.stringify({ config }) });
    assert.equal(created.status, 201);
    const resource = (await created.json() as { data: Record<string, unknown> }).data;
    assert.equal(resource.provider, 'go-pprof');
    assert.equal('secret' in resource, false);
    const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
    const saved = listed.resources.find(item => item.id === resource.id)!;
    assert.equal(saved.kind, 'runtime');
    if (saved.kind !== 'runtime') throw new Error('expected a runtime resource');
    assert.equal(saved.auth, 'none');
    assert.equal('database' in saved, false);
    assert.equal('secret' in saved, false);
    const rejected = await fetch(`${url}/api/v1/projects/${project.id}/resources`, { method: 'POST', headers, body: JSON.stringify({ config: { ...config, basePath: '/wrong' } }) });
    assert.equal(rejected.status, 422);
  } finally { await new Promise<void>(resolve => pprof.close(() => resolve())); }
});

test('API creates and resumes one conversation, replays turn events and rejects concurrent changes', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const project = projects[0];
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '接口超时，请排查', modelConsent: true }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  const readRun = async () => (await (await fetch(`${url}/api/v1/runs/${run.id}`, { headers })).json() as { data: Run }).data;
  async function completed() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const saved = await readRun();
      if (saved.status !== 'running') return saved;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('diagnosis timed out');
  }
  const first = await completed();
  assert.equal(first.turns?.length, 2);
  holdAgent = true;
  const followup = await fetch(`${url}/api/v1/runs/${run.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '请继续确认影响范围' }) });
  assert.equal(followup.status, 202);
  const duplicate = await fetch(`${url}/api/v1/runs/${run.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '重复提交' }) });
  assert.equal(duplicate.status, 409);
  const deletion = await fetch(`${url}/api/v1/projects/${project.id}`, { method: 'DELETE', headers });
  assert.equal(deletion.status, 409);
  const addition = await fetch(`${url}/api/v1/projects/${project.id}/resources`, { method: 'POST', headers, body: '{}' });
  assert.equal(addition.status, 409);
  holdAgent = false;
  releaseAgent?.();
  const second = await completed();
  assert.equal(second.id, first.id);
  assert.equal(second.turns?.length, 4);
  assert.match(second.turns?.at(-1)?.content ?? '', /本轮诊断完成 · 1 项发现/);
  assert.equal(second.events.filter(event => event.type === 'report').length, 2);
  const usageEvents = second.events.filter(event => event.type === 'usage');
  assert.equal(usageEvents.length, 2);
  assert.deepEqual(usageEvents[0].usage, { inputTokens: 1200, cacheReadTokens: 800, outputTokens: 90 });
  const replay = await (await fetch(`${url}/api/v1/runs/${run.id}/events?after=${first.events.length}`, { headers })).text();
  assert.match(replay, /event: turn/);
  assert.match(replay, /请继续确认影响范围/);
  assert.deepEqual(second.events.map(event => event.seq), second.events.map((_, index) => index + 1));
});

test('repository accepts, validates, updates and clears per-group production commits and description', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const head1 = gitHead(repo2);
  await writeFile(path.join(repo2, 'app.js'), 'export const v = 2;');
  await git(repo2, 'add', '.');
  await git(repo2, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'second');
  const head2 = gitHead(repo2);
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'commit', repositories: [{ name: 'repo-commit', path: repo2, description: '订单服务', productionCommits: { default: head1.slice(0, 7), prod: head1 } }] }) });
  assert.equal(created.status, 201);
  const project = (await created.json() as { data: Project }).data;
  const repository = project.repositories[0];
  assert.equal(repository.description, '订单服务');
  assert.deepEqual(repository.productionCommits, { default: head1, prod: head1 });
  const invalid = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'bad', repositories: [{ name: 'bad', path: repo2, productionCommits: { prod: 'abcdef1' } }] }) });
  assert.equal(invalid.status, 400);
  assert.match(((await invalid.json()) as { error: string }).error, /资源组「prod」.*不存在/);
  const invalidFormat = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'bad2', repositories: [{ name: 'bad2', path: repo2, productionCommits: { prod: 'not-a-sha' } }] }) });
  assert.equal(invalidFormat.status, 400);
  const repositoryUrl = `${url}/api/v1/projects/${project.id}/repositories/${repository.id}`;
  const patched = await fetch(repositoryUrl, { method: 'PATCH', headers, body: JSON.stringify({ productionCommits: { prod: head2.slice(0, 7) }, description: '支付回调' }) });
  assert.equal(patched.status, 200);
  const updated = (await patched.json() as { data: Repository }).data;
  assert.equal(updated.description, '支付回调');
  assert.deepEqual(updated.productionCommits, { default: head1, prod: head2 });
  const rejected = await fetch(repositoryUrl, { method: 'PATCH', headers, body: JSON.stringify({ productionCommits: { prod: 'xyz' } }) });
  assert.equal(rejected.status, 400);
  const missing = await fetch(repositoryUrl, { method: 'PATCH', headers, body: JSON.stringify({ productionCommits: { prod: 'abcdef1' } }) });
  assert.equal(missing.status, 400);
  const clearedProd = await fetch(repositoryUrl, { method: 'PATCH', headers, body: JSON.stringify({ productionCommits: { prod: '' }, description: '' }) });
  assert.equal(clearedProd.status, 200);
  const clearedProdData = (await clearedProd.json() as { data: Repository }).data;
  assert.deepEqual(clearedProdData.productionCommits, { default: head1 });
  assert.equal(clearedProdData.description, undefined);
  const clearedAll = await fetch(repositoryUrl, { method: 'PATCH', headers, body: JSON.stringify({ productionCommits: { default: '' } }) });
  const clearedAllData = (await clearedAll.json() as { data: Repository }).data;
  assert.equal(clearedAllData.productionCommits, undefined);
  const otherProject = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'repo-add', repositories: [{ name: 'repo-add', path: repo }] }) });
  const other = (await otherProject.json() as { data: Project }).data;
  const badAdd = await fetch(`${url}/api/v1/projects/${other.id}/repositories`, { method: 'POST', headers, body: JSON.stringify({ name: 'bad-add', path: repo2, productionCommits: { prod: 'abcdef1' } }) });
  assert.equal(badAdd.status, 400);
  assert.match(((await badAdd.json()) as { error: string }).error, /不存在/);
});

test('project knowledge is saved, cleared and length-validated', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'knowledge', repositories: [{ name: 'repo-knowledge', path: repo2 }] }) });
  assert.equal(created.status, 201);
  const project = (await created.json() as { data: Project }).data;
  assert.equal(project.knowledge, undefined);
  const knowledgeUrl = `${url}/api/v1/projects/${project.id}/knowledge`;
  const saved = await fetch(knowledgeUrl, { method: 'PATCH', headers, body: JSON.stringify({ knowledge: 'newapi 网关 + vLLM NPU' }) });
  assert.equal(saved.status, 200);
  const savedData = (await saved.json() as { data: Project }).data;
  assert.equal(savedData.knowledge, 'newapi 网关 + vLLM NPU');
  const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  assert.equal(listed.find(item => item.id === project.id)?.knowledge, 'newapi 网关 + vLLM NPU');
  const tooLong = await fetch(knowledgeUrl, { method: 'PATCH', headers, body: JSON.stringify({ knowledge: 'x'.repeat(4001) }) });
  assert.equal(tooLong.status, 400);
  const extraField = await fetch(knowledgeUrl, { method: 'PATCH', headers, body: JSON.stringify({ knowledge: 'ok', other: 1 }) });
  assert.equal(extraField.status, 400);
  const cleared = await fetch(knowledgeUrl, { method: 'PATCH', headers, body: JSON.stringify({ knowledge: '' }) });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json() as { data: Project }).data.knowledge, undefined);
  const missing = await fetch(`${url}/api/v1/projects/nope/knowledge`, { method: 'PATCH', headers, body: JSON.stringify({ knowledge: 'x' }) });
  assert.equal(missing.status, 404);
});

test('projects manage multiple repositories with uniqueness and last-repository guards', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'multi', repositories: [{ name: 'order-service', path: repo, description: '订单履约' }] }) });
  assert.equal(created.status, 201);
  const project = (await created.json() as { data: Project }).data;
  const duplicateCreate = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'dup', repositories: [{ name: 'a', path: repo }, { name: 'b', path: repo }] }) });
  assert.equal(duplicateCreate.status, 409);
  const added = await fetch(`${url}/api/v1/projects/${project.id}/repositories`, { method: 'POST', headers, body: JSON.stringify({ name: 'payment-service', path: repo2, description: '支付回调' }) });
  assert.equal(added.status, 201);
  const second = (await added.json() as { data: { id: string; name: string } }).data;
  const duplicatePath = await fetch(`${url}/api/v1/projects/${project.id}/repositories`, { method: 'POST', headers, body: JSON.stringify({ name: 'another', path: repo2 }) });
  assert.equal(duplicatePath.status, 409);
  const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
  assert.equal(listed.repositories.length, 2);
  assert.ok(listed.repositories.some(item => item.name === 'payment-service' && item.description === '支付回调'));
  const removed = await fetch(`${url}/api/v1/projects/${project.id}/repositories/${second.id}`, { method: 'DELETE', headers });
  assert.equal(removed.status, 204);
  const last = await fetch(`${url}/api/v1/projects/${project.id}/repositories/${project.repositories[0].id}`, { method: 'DELETE', headers });
  assert.equal(last.status, 409);
  const missing = await fetch(`${url}/api/v1/projects/${project.id}/repositories/nope/scan`, { method: 'POST', headers });
  assert.equal(missing.status, 404);
});

test('diagnostic session can be deleted once finished but not while running', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const project = projects[0];
  holdAgent = true;
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '删除测试会话', modelConsent: true }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  const blocked = await fetch(`${url}/api/v1/runs/${run.id}`, { method: 'DELETE' });
  assert.equal(blocked.status, 409);
  holdAgent = false; releaseAgent?.();
  let finished = false;
  for (let attempt = 0; attempt < 100 && !finished; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    finished = (await (await fetch(`${url}/api/v1/runs/${run.id}`)).json() as { data: Run }).data.status !== 'running';
  }
  assert.ok(finished, 'diagnosis did not finish');
  const removed = await fetch(`${url}/api/v1/runs/${run.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 204);
  assert.equal((await fetch(`${url}/api/v1/runs/${run.id}`)).status, 404);
  const list = (await (await fetch(`${url}/api/v1/runs`)).json() as { data: Array<Record<string, unknown>> }).data;
  assert.ok(list.every(item => item.id !== run.id));
  assert.ok(list.every(item => !('events' in item) && typeof item.eventCount === 'number' && typeof item.usage === 'object'));
  const runFile = path.join(root, 'data/projects', project.id, 'runs', `${run.id}.json`);
  await assert.rejects(readFile(runFile, 'utf8'));
  const savedProject = JSON.parse(await readFile(path.join(root, 'data/projects', project.id, 'project.json'), 'utf8')) as { version?: number };
  assert.equal(savedProject.version, 6);
});

test('evidence collected during a turn is persisted before the turn finishes so a restart can replay it', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const project = projects[0];
  collectThenHold = true; holdAgent = true;
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '证据落盘测试', modelConsent: true }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  // 采集→落盘是异步的，轮询单条会话分片文件直到出现本轮证据或超时
  let persisted = false;
  const runFile = path.join(root, 'data/projects', project.id, 'runs', `${run.id}.json`);
  for (let attempt = 0; attempt < 100 && !persisted; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    const saved = JSON.parse(await readFile(runFile, 'utf8').catch(() => '{}')) as { run?: Run };
    persisted = !!saved.run?.events.some(event => event.type === 'evidence');
  }
  holdAgent = false; collectThenHold = false; releaseAgent?.();
  assert.ok(persisted, 'evidence was not persisted while the turn was still running');
});

test('diagnostic run can be exported as markdown', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: projects[0].id, symptom: '导出测试', modelConsent: true }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  for (let attempt = 0; attempt < 100; attempt++) {
    const saved = (await (await fetch(`${url}/api/v1/runs/${run.id}`, { headers })).json() as { data: Run }).data;
    if (saved.status !== 'running') { assert.equal(saved.status, 'completed'); break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const exported = await fetch(`${url}/api/v1/runs/${run.id}/export.md`);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type') ?? '', /text\/markdown/);
  const text = await exported.text();
  assert.match(text, /# 运维诊断报告：导出测试/);
  assert.match(text, /首轮诊断/);
  assert.equal((await fetch(`${url}/api/v1/runs/missing/export.md`)).status, 404);
});

test('failed follow-up turn can be retried by replacing the failed pair', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: projects[0].id, symptom: '重试测试会话', modelConsent: true }) });
  assert.equal(created.status, 202);
  const initial = (await created.json() as { data: Run }).data;
  const readRun = async (id: string) => (await (await fetch(`${url}/api/v1/runs/${id}`, { headers })).json() as { data: Run }).data;
  async function settle(id: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const saved = await readRun(id);
      if (saved.status !== 'running') return saved;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('diagnosis timed out');
  }
  const first = await settle(initial.id);
  assert.equal(first.turns?.length, 2);
  failOnce = true;
  const failedFollowup = await fetch(`${url}/api/v1/runs/${initial.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '这轮会失败' }) });
  assert.equal(failedFollowup.status, 202);
  const failed = await settle(initial.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.turns?.length, 4);
  const failedUser = failed.turns![2];
  const failedAssistant = failed.turns![3];
  assert.equal(failedUser.status, 'failed');
  assert.equal(failedAssistant.status, 'failed');
  assert.match(failedAssistant.error ?? '', /model unavailable/);
  const missing = await fetch(`${url}/api/v1/runs/${initial.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ retryTurnId: 'not-a-turn' }) });
  assert.equal(missing.status, 400);
  const retried = await fetch(`${url}/api/v1/runs/${initial.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ retryTurnId: failedUser.id }) });
  assert.equal(retried.status, 202);
  const afterRetry = await settle(initial.id);
  assert.equal(afterRetry.status, 'completed');
  assert.equal(afterRetry.turns?.length, 4);
  assert.equal(afterRetry.turns![2].content, '这轮会失败');
  assert.equal(afterRetry.turns![2].status, 'completed');
  assert.equal(afterRetry.turns![3].status, 'completed');
  assert.equal(afterRetry.turns![3].report !== undefined, true);
});

test('follow-ups are rejected after reaching the maximum number of turns', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const created = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: projects[0].id, symptom: '轮数上限测试', modelConsent: true }) });
  assert.equal(created.status, 202);
  const run = (await created.json() as { data: Run }).data;
  const settle = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const saved = (await (await fetch(`${url}/api/v1/runs/${run.id}`, { headers })).json() as { data: Run }).data;
      if (saved.status !== 'running') return saved;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('diagnosis timed out');
  };
  await settle();
  for (let round = 1; round < 20; round++) {
    const response = await fetch(`${url}/api/v1/runs/${run.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: `追问 ${round}` }) });
    assert.equal(response.status, 202, `round ${round}`);
    const settled = await settle();
    assert.equal(settled.status, 'completed', `round ${round}`);
  }
  const blocked = await fetch(`${url}/api/v1/runs/${run.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '超出上限' }) });
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json() as { error: string }).error, /最大对话轮数/);
});

test('fault-lab routes are not exposed unless explicitly enabled', async () => {
  assert.equal((await fetch(`${url}/api/v1/test-environment/status`)).status, 404);
});

test('restart restores an interrupted legacy conversation for a new follow-up', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const interrupted = { id: 'a82f8cb4-4f47-407f-8781-4f0ea76484ea', projectId: projects[0].id, symptom: '重启前的诊断', engine: 'claude', createdAt: new Date().toISOString(), status: 'running', events: [] };
  // 等待上一轮诊断收尾时排队的 persist 全部落盘，避免它在本例写入 state.json 之后把文件覆盖回去
  await flushStore();
  await writeFile(path.join(root, 'data/state.json'), JSON.stringify({ projects, runs: [interrupted] }));
  await startServer({ restoreState: true, agent });
  const restored = (await (await fetch(`${url}/api/v1/runs/${interrupted.id}`, { headers })).json() as { data: Run }).data;
  assert.equal(restored.status, 'cancelled');
  assert.equal(restored.engine, 'codeai');
  assert.equal(restored.turns?.[0].content, interrupted.symptom);
  const resumed = await fetch(`${url}/api/v1/runs/${interrupted.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '服务恢复了，请继续' }) });
  assert.equal(resumed.status, 202);
  const replay = await (await fetch(`${url}/api/v1/runs/${interrupted.id}/events`, { headers })).text();
  assert.match(replay, /服务恢复了，请继续/);
  assert.match(replay, /"status":"completed"/);
});

test('legacy single-repository state migrates to a repositories array', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const legacyId = 'b4b0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a11';
  const legacyPath = await realpath(repo);
  const legacyProject = { id: legacyId, name: 'legacy', path: legacyPath, productionCommit: 'abcdef1', resources: [] };
  await flushStore();
  await writeFile(path.join(root, 'data/state.json'), JSON.stringify({ version: 2, projects: [legacyProject], runs: [] }));
  await startServer({ restoreState: true, agent });
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const migrated = projects.find(item => item.id === legacyId);
  assert.ok(migrated);
  assert.equal(migrated.repositories.length, 1);
  assert.equal(migrated.repositories[0].name, 'legacy');
  assert.equal(migrated.repositories[0].path, legacyPath);
  assert.equal(migrated.repositories[0].productionCommits?.default, 'abcdef1');
  assert.equal('productionCommit' in migrated.repositories[0], false);
  assert.equal('path' in migrated, false);
  assert.equal('productionCommit' in migrated, false);
});

test('runs bind the selected resource group and reject unknown groups', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const pprof = createServer((req, res) => {
    if (req.url === '/debug/pprof/') { res.end('<html><title>/debug/pprof/</title> heap allocs goroutine</html>'); return; }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(resolve => pprof.listen(0, '127.0.0.1', resolve));
  const port = (pprof.address() as { port: number }).port;
  try {
    const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
    const project = projects[0];
    const config = { kind: 'runtime', name: 'go-api-prod', host: '127.0.0.1', port, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'prod' };
    const created = await fetch(`${url}/api/v1/projects/${project.id}/resources`, { method: 'POST', headers, body: JSON.stringify({ config }) });
    assert.equal(created.status, 201);
    const resource = (await created.json() as { data: Record<string, unknown> }).data;
    assert.equal(resource.environment, 'prod');
    const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
    assert.equal(listed.resources.find(item => item.id === resource.id)?.environment, 'prod');

    const unknown = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '未知资源组', modelConsent: true, environment: 'nope' }) });
    assert.equal(unknown.status, 400);

    const createdRun = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '生产环境诊断', modelConsent: true, environment: 'prod' }) });
    assert.equal(createdRun.status, 202);
    const run = (await createdRun.json() as { data: Run }).data;
    assert.equal(run.environment, 'prod');
    for (let attempt = 0; attempt < 100; attempt++) {
      const saved = (await (await fetch(`${url}/api/v1/runs/${run.id}`, { headers })).json() as { data: Run }).data;
      if (saved.status !== 'running') { assert.equal(saved.status, 'completed'); break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    const toggled = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(resource.id)}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
    assert.equal(toggled.status, 200);
    assert.equal((await toggled.json() as { data: { enabled?: boolean } }).data.enabled, false);
    const afterDisable = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
    assert.equal(afterDisable.resources.find(item => item.id === resource.id)?.enabled, false);

    const invalidToggle = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(resource.id)}`, { method: 'PATCH', headers, body: JSON.stringify({}) });
    assert.equal(invalidToggle.status, 400);

    const missingResource = await fetch(`${url}/api/v1/projects/${project.id}/resources/not-a-resource`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
    assert.equal(missingResource.status, 404);

    const reenabled = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(resource.id)}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: true }) });
    assert.equal(reenabled.status, 200);
    assert.equal((await reenabled.json() as { data: { enabled?: boolean } }).data.enabled, true);
  } finally { await new Promise<void>(resolve => pprof.close(() => resolve())); }
});

test('duplicating a resource copies config under a new id in the chosen group, disabled', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const pprof = createServer((req, res) => {
    if (req.url === '/debug/pprof/') { res.end('<html><title>/debug/pprof/</title> heap allocs goroutine</html>'); return; }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(resolve => pprof.listen(0, '127.0.0.1', resolve));
  const port = (pprof.address() as { port: number }).port;
  try {
    const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
    const project = projects[0];
    const beforeCount = project.resources.length;
    const config = { kind: 'runtime', name: 'go-api', host: '127.0.0.1', port, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'prod' };
    const created = await fetch(`${url}/api/v1/projects/${project.id}/resources`, { method: 'POST', headers, body: JSON.stringify({ config }) });
    assert.equal(created.status, 201);
    const source = (await created.json() as { data: Record<string, unknown> }).data;

    const badBody = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(source.id)}/duplicate`, { method: 'POST', headers, body: JSON.stringify({}) });
    assert.equal(badBody.status, 400);
    const missing = await fetch(`${url}/api/v1/projects/${project.id}/resources/not-a-resource/duplicate`, { method: 'POST', headers, body: JSON.stringify({ environment: 'staging' }) });
    assert.equal(missing.status, 404);

    const duplicated = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(source.id)}/duplicate`, { method: 'POST', headers, body: JSON.stringify({ environment: 'staging' }) });
    assert.equal(duplicated.status, 201);
    const copy = (await duplicated.json() as { data: Record<string, unknown> }).data;
    assert.equal(copy.name, 'go-api-copy');
    assert.equal(copy.environment, 'staging');
    assert.equal(copy.enabled, false);
    assert.notEqual(copy.id, source.id);

    const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
    assert.equal(listed.resources.length, beforeCount + 2);
    assert.equal(listed.resources.find(item => item.id === copy.id)?.environment, 'staging');
    assert.equal(listed.resources.find(item => item.id === source.id)?.environment, 'prod');
  } finally { await new Promise<void>(resolve => pprof.close(() => resolve())); }
});

test('ssh jump host with an enabled dependent cannot be disabled', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projectId = 'a1b2c3d4-1111-4222-8333-444455556666';
  const sshId = 'a1b2c3d4-1111-4222-8333-444455556667';
  const depId = 'a1b2c3d4-1111-4222-8333-444455556668';
  const projectPath = await realpath(repo);
  const ssh = { id: sshId, kind: 'ssh', name: 'jump-host', host: '127.0.0.1', port: 22222, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: ['/var/log/app.log'], units: [], environment: 'default' };
  const dependent = { id: depId, kind: 'mysql', name: 'orders-db', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders', via: sshId, environment: 'default' };
  const savedProject = { id: projectId, name: 'ssh-deps', repositories: [{ id: 'b1b2c3d4-1111-4222-8333-444455556669', name: 'repo', path: projectPath }], resources: [ssh, dependent] };
  await flushStore();
  await writeFile(path.join(root, 'data/state.json'), JSON.stringify({ version: 4, projects: [savedProject], runs: [] }));
  await startServer({ restoreState: true, agent });
  const blocked = await fetch(`${url}/api/v1/projects/${projectId}/resources/${sshId}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json() as { error: string }).error, /SSH/);
  const disableDependent = await fetch(`${url}/api/v1/projects/${projectId}/resources/${depId}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
  assert.equal(disableDependent.status, 200);
  const disableSsh = await fetch(`${url}/api/v1/projects/${projectId}/resources/${sshId}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
  assert.equal(disableSsh.status, 200);
});

test('repository toggle persists the enabled flag', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'toggle-repo', repositories: [{ name: 'repo-a', path: repo }, { name: 'repo-b', path: repo2 }] }) });
  assert.equal(created.status, 201);
  const project = (await created.json() as { data: Project }).data;
  const repoA = project.repositories[0];
  const patched = await fetch(`${url}/api/v1/projects/${project.id}/repositories/${repoA.id}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json() as { data: Project['repositories'][number] }).data.enabled, false);
  const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
  assert.equal(listed.repositories.find(item => item.id === repoA.id)?.enabled, false);
  const reenabled = await fetch(`${url}/api/v1/projects/${project.id}/repositories/${repoA.id}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: true }) });
  assert.equal(reenabled.status, 200);
  assert.equal((await reenabled.json() as { data: Project['repositories'][number] }).data.enabled, true);
  const empty = await fetch(`${url}/api/v1/projects/${project.id}/repositories/${repoA.id}`, { method: 'PATCH', headers, body: JSON.stringify({}) });
  assert.equal(empty.status, 400);
});

test('legacy resources and runs without an environment default to default', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const legacyProjectId = 'c5c0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a22';
  const legacyPath = await realpath(repo);
  const resource = { id: 'd6d0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a33', kind: 'mysql', name: 'legacy-db', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders' };
  const legacyK8s = { id: 'a9e0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a66', kind: 'kubernetes', name: 'legacy-k8s', host: '127.0.0.1', port: 8443, scheme: 'https', basePath: '', namespace: 'default', workloads: [], environment: 'default' };
  const legacyProject = { id: legacyProjectId, name: 'legacy-env', repositories: [{ id: 'e7e0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a44', name: 'legacy-env', path: legacyPath }], resources: [resource, legacyK8s] };
  const legacyRun = { id: 'f8f0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a55', projectId: legacyProjectId, symptom: '旧版诊断', engine: 'claude', createdAt: new Date().toISOString(), status: 'completed', events: [] };
  // 等待上一轮诊断收尾时排队的 persist 落盘，避免它在本例写入 state.json 之后把文件覆盖回去
  await flushStore();
  await writeFile(path.join(root, 'data/state.json'), JSON.stringify({ version: 3, projects: [legacyProject], runs: [legacyRun] }));
  await startServer({ restoreState: true, agent });
  const restoredProject = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === legacyProjectId)!;
  assert.equal(restoredProject.resources[0].environment, 'default');
  const restoredK8s = restoredProject.resources.find(item => item.kind === 'kubernetes');
  assert.ok(restoredK8s && restoredK8s.kind === 'kubernetes');
  assert.equal(restoredK8s.api, 'dashboard');
  assert.deepEqual(restoredK8s.logFiles, []);
  const restoredRun = (await (await fetch(`${url}/api/v1/runs/${legacyRun.id}`, { headers })).json() as { data: Run }).data;
  assert.equal(restoredRun.environment, 'default');
  assert.equal(restoredRun.engine, 'codeai');
});

test('legacy skill bindings, skills and skill events are dropped on restore', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projectId = 'b7b0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a77';
  const projectPath = await realpath(repo);
  const runId = 'c8c0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a88';
  const at = new Date().toISOString();
  const legacyProject = {
    id: projectId, name: 'legacy-skills',
    repositories: [{ id: 'd9d0aa55-8a3d-4d0f-9a2d-4b0f0f4f5a99', name: 'repo', path: projectPath }],
    resources: [],
    skillBindings: [{ id: 'ea0aa55-8a3d-4d0f-9a2d-4b0f0f4f5aa0', environment: 'prod', skillId: 'fb0aa55-8a3d-4d0f-9a2d-4b0f0f4f5bb1', params: { appid: 'app-1' } }],
  };
  const legacyRun = {
    id: runId, projectId, symptom: '旧版技能诊断', engine: 'claude', createdAt: at, status: 'completed',
    events: [
      { seq: 1, at, type: 'skill_start', callId: 'call-1', skill: 'api-metrics', capability: 'query' },
      { seq: 2, at, type: 'evidence', callId: 'call-1', evidence: { id: '2a2a2a2a-1111-4222-8333-444455556666', at, operation: 'skill', excerpt: 'ok', skill: 'api-metrics', capability: 'query' } },
    ],
  };
  // 等待上一轮诊断收尾时排队的 persist 落盘，避免它在本例写入 state.json 之后把文件覆盖回去
  await flushStore();
  await writeFile(path.join(root, 'data/state.json'), JSON.stringify({
    version: 5, projects: [legacyProject], runs: [legacyRun],
    skills: [{ id: 'fb0aa55-8a3d-4d0f-9a2d-4b0f0f4f5bb1', name: 'api-metrics', description: 'legacy', instructions: 'x', createdAt: at }],
  }));
  await startServer({ restoreState: true, agent });
  const restored = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === projectId)!;
  assert.ok(restored);
  assert.equal('skillBindings' in restored, false);
  const runResponse = await fetch(`${url}/api/v1/runs/${runId}`, { headers });
  assert.equal(runResponse.status, 200);
  const exported = await fetch(`${url}/api/v1/runs/${runId}/export.md`, { headers });
  assert.equal(exported.status, 200);
  assert.match(await exported.text(), /旧版技能诊断/);
});

test('fs directory browser lists subdirectories and rejects invalid paths', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const listing = await fetch(`${url}/api/v1/fs/directories?path=${encodeURIComponent(root)}`, { headers });
  assert.equal(listing.status, 200);
  const data = (await listing.json() as { data: { path: string; parent: string | null; directories: Array<{ name: string; path: string }>; roots: string[] } }).data;
  assert.equal(path.basename(data.path), path.basename(root));
  assert.ok(data.directories.some(entry => entry.name === 'repo'));
  assert.ok(data.directories.every(entry => path.isAbsolute(entry.path)));
  assert.ok(data.roots.length > 0);
  const missing = await fetch(`${url}/api/v1/fs/directories?path=${encodeURIComponent(path.join(root, 'missing-dir'))}`, { headers });
  assert.equal(missing.status, 400);
  assert.match((await missing.json() as { error: string }).error, /无法读取目录/);
});

test('invalid repository path reports the underlying git reason', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const notRepo = path.join(root, 'not-a-repo'); await mkdir(notRepo);
  const response = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'bad', repositories: [{ name: 'bad', path: notRepo }] }) });
  assert.equal(response.status, 400);
  const body = await response.json() as { error: string };
  assert.ok(body.error.startsWith('Select a readable local Git repository: '));
  assert.ok(body.error.length > 'Select a readable local Git repository: '.length);
});

async function createParallelProject(headers: { 'Content-Type': string }, name: string): Promise<Project> {
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name, repositories: [{ name: 'repo', path: repo }] }) });
  assert.equal(created.status, 201);
  return (await created.json() as { data: Project }).data;
}

async function waitForHold(count: number) {
  for (let attempt = 0; attempt < 100 && releaseAgentWaiters.length < count; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(releaseAgentWaiters.length >= count, 'agent did not hold');
}

async function waitForSettled(runId: string, headers: { 'Content-Type': string }): Promise<Run> {
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    const saved = (await (await fetch(`${url}/api/v1/runs/${runId}`, { headers })).json() as { data: Run }).data;
    if (saved.status !== 'running') return saved;
  }
  throw new Error(`run ${runId} did not settle`);
}

test('a project can run multiple diagnoses in parallel', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const project = await createParallelProject(headers, 'parallel-diagnosis');
  holdAgent = true;
  const first = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '并行诊断 A', modelConsent: true }) });
  assert.equal(first.status, 202);
  await waitForHold(1);
  const second = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '并行诊断 B', modelConsent: true }) });
  assert.equal(second.status, 202);
  await waitForHold(2);
  const runA = (await first.json() as { data: Run }).data;
  const runB = (await second.json() as { data: Run }).data;
  holdAgent = false; releaseAgent();
  assert.equal((await waitForSettled(runA.id, headers)).status, 'completed');
  assert.equal((await waitForSettled(runB.id, headers)).status, 'completed');
});

test('a completed session accepts follow-ups while another diagnosis is running', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const project = await createParallelProject(headers, 'parallel-followup');
  const done = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '已完成会话', modelConsent: true }) });
  assert.equal(done.status, 202);
  const doneRun = (await done.json() as { data: Run }).data;
  assert.equal((await waitForSettled(doneRun.id, headers)).status, 'completed');
  holdAgent = true;
  const blocking = await fetch(`${url}/api/v1/runs`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, symptom: '阻塞中的会话', modelConsent: true }) });
  assert.equal(blocking.status, 202);
  const blockingRun = (await blocking.json() as { data: Run }).data;
  await waitForHold(1);
  const followup = await fetch(`${url}/api/v1/runs/${doneRun.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '并行追问' }) });
  assert.equal(followup.status, 202);
  const sameRun = await fetch(`${url}/api/v1/runs/${blockingRun.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '同会话并发追问' }) });
  assert.equal(sameRun.status, 409);
  holdAgent = false; releaseAgent();
  assert.equal((await waitForSettled(doneRun.id, headers)).status, 'completed');
  assert.equal((await waitForSettled(blockingRun.id, headers)).status, 'completed');
});

test('resource health check routes return 404 for unknown resource and check saved HTTP resources', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const mockApi = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  let closed = false;
  const closeMock = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>(resolve => mockApi.close(() => resolve()));
  };
  await new Promise<void>(resolve => mockApi.listen(0, '127.0.0.1', resolve));
  const addr = mockApi.address();
  if (!addr || typeof addr === 'string') throw new Error('missing mock addr');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const project = await createParallelProject(headers, 'health-check-project');
    const created = await fetch(`${url}/api/v1/projects/${project.id}/resources`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        config: { kind: 'http', name: 'orders-api', environment: 'prod', baseUrl, auth: 'none', allowedMethods: ['GET'], allowedPaths: ['/*'], docs: '' },
      }),
    });
    assert.equal(created.status, 201);
    const resource = (await created.json() as { data: { id: string } }).data;

    const missing = await fetch(`${url}/api/v1/projects/${project.id}/resources/00000000-0000-4000-8000-000000000000/check`, { method: 'POST', headers });
    assert.equal(missing.status, 404);

    const okCheck = await fetch(`${url}/api/v1/projects/${project.id}/resources/${resource.id}/check`, { method: 'POST', headers });
    assert.equal(okCheck.status, 200);
    const okData = (await okCheck.json() as { data: { resourceId: string; ok: boolean; latencyMs: number } }).data;
    assert.equal(okData.resourceId, resource.id);
    assert.equal(okData.ok, true);
    assert.ok(okData.latencyMs >= 0);

    await closeMock();
    const batch = await fetch(`${url}/api/v1/projects/${project.id}/resources/check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ environment: 'prod' }),
    });
    assert.equal(batch.status, 200);
    const batchData = (await batch.json() as { data: Array<{ resourceId: string; ok: boolean; error?: string }> }).data;
    assert.equal(batchData.length, 1);
    assert.equal(batchData[0].resourceId, resource.id);
    assert.equal(batchData[0].ok, false);
    assert.ok(batchData[0].error);
  } finally {
    await closeMock();
  }
});

test('project memories CRUD, verify refresh, approve-all, and run recommendation work end-to-end', async () => {
  const headers = { 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Array<{ id: string }> }).data;
  const projectId = projects[0].id;

  const initial = await fetch(`${url}/api/v1/projects/${projectId}/memories`, { headers });
  assert.equal(initial.status, 200);

  const created = await fetch(`${url}/api/v1/projects/${projectId}/memories`, {
    method: 'POST', headers,
    body: JSON.stringify({ category: 'pitfall', title: '避免全表扫描', content: '订单明细表查询请加 created_at 范围', pinned: true, tags: ['mysql'] }),
  });
  assert.equal(created.status, 201);
  const mem = (await created.json() as { data: { id: string; pinned: boolean; status: string; verifiedAt?: string } }).data;
  assert.equal(mem.pinned, true);
  assert.equal(mem.status, 'active');
  assert.ok(mem.verifiedAt);

  const verified = await fetch(`${url}/api/v1/projects/${projectId}/memories/${mem.id}/verify`, { method: 'POST', headers });
  assert.equal(verified.status, 200);
  assert.ok((await verified.json() as { data: { verifiedAt?: string } }).data.verifiedAt);

  const approveAll = await fetch(`${url}/api/v1/projects/${projectId}/memories/approve-all`, { method: 'POST', headers, body: '{}' });
  assert.equal(approveAll.status, 200);
  assert.equal((await approveAll.json() as { data: { approvedCount: number } }).data.approvedCount, 0);

  const patched = await fetch(`${url}/api/v1/projects/${projectId}/memories/${mem.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ status: 'archived', pinned: false }),
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json() as { data: { status: string } }).data.status, 'archived');

  const deleted = await fetch(`${url}/api/v1/projects/${projectId}/memories/${mem.id}`, { method: 'DELETE', headers });
  assert.equal(deleted.status, 204);
});
