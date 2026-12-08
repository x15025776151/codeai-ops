import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { DiagnosticAgentPort } from './agent.js';
import type { Project, Run } from '../shared/contracts.js';
let startServer: typeof import('./main.js').startServer;

let appServer: Server;
let url: string;
let token: string;
let root: string;
let repo: string;
let releaseAgent: (() => void) | undefined;
let holdAgent = false;
const agent: DiagnosticAgentPort = {
  engine: 'test',
  async run(prompt) {
    if (holdAgent) await new Promise<void>(resolve => { releaseAgent = resolve; });
    return JSON.stringify({ findings: [{ cause: prompt.includes('Continue the existing') ? '结合上一轮继续排查' : '首轮诊断', confidence: 'low', evidenceIds: [] }], gaps: [], nextSteps: [], changeDrafts: [] });
  },
};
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
  await writeFile(path.join(repo, 'passwords.yml'), 'password: secret-value');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
  process.env.CODEAI_OPS_HOME = path.join(root, 'data');
  process.env.CODEAI_OPS_TOKEN = 'local-test-token';
  process.env.NODE_ENV = 'test';
  ({ startServer } = await import('./main.js'));
  const runtime = await startServer({ restoreState: false, agent });
  token = runtime.token;
  appServer = runtime.app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => appServer.once('listening', resolve));
  const address = appServer.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  url = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => appServer.close(() => resolve()));
  delete process.env.CODEAI_OPS_HOME;
  delete process.env.CODEAI_OPS_TOKEN;
  delete process.env.NODE_ENV;
});

test('local API requires its installation bearer token', async () => {
  const denied = await fetch(`${url}/api/v1/projects`);
  assert.equal(denied.status, 401);
  const allowed = await fetch(`${url}/api/v1/projects`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(allowed.status, 200);
});

test('project scan lists source files and excludes credential-like paths', async () => {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const created = await fetch(`${url}/api/v1/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'test', path: repo }) });
  assert.equal(created.status, 201);
  const project = (await created.json() as { data: { id: string } }).data;
  const scanned = await fetch(`${url}/api/v1/projects/${project.id}/scan`, { method: 'POST', headers });
  assert.equal(scanned.status, 200);
  const result = await scanned.json() as { data: { candidates: string[]; stacks: string[] } };
  assert.ok(result.data.stacks.includes('Node.js') === false);
  assert.ok(result.data.candidates.every(file => !/password/i.test(file)));
});

test('API creates and resumes one conversation, replays turn events and rejects concurrent changes', async () => {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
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
  assert.match(second.turns?.at(-1)?.content ?? '', /上一轮/);
  assert.equal(second.events.filter(event => event.type === 'report').length, 2);
  const replay = await (await fetch(`${url}/api/v1/runs/${run.id}/events?after=${first.events.length}`, { headers })).text();
  assert.match(replay, /event: turn/);
  assert.match(replay, /请继续确认影响范围/);
  assert.deepEqual(second.events.map(event => event.seq), second.events.map((_, index) => index + 1));
});

test('restart restores an interrupted legacy conversation for a new follow-up', async () => {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
  const interrupted: Run = { id: 'a82f8cb4-4f47-407f-8781-4f0ea76484ea', projectId: projects[0].id, symptom: '重启前的诊断', engine: 'claude', createdAt: new Date().toISOString(), status: 'running', events: [] };
  await writeFile(path.join(root, 'data/state.json'), JSON.stringify({ projects, runs: [interrupted] }));
  await startServer({ restoreState: true, agent });
  const restored = (await (await fetch(`${url}/api/v1/runs/${interrupted.id}`, { headers })).json() as { data: Run }).data;
  assert.equal(restored.status, 'cancelled');
  assert.equal(restored.turns?.[0].content, interrupted.symptom);
  const resumed = await fetch(`${url}/api/v1/runs/${interrupted.id}/followups`, { method: 'POST', headers, body: JSON.stringify({ message: '服务恢复了，请继续' }) });
  assert.equal(resumed.status, 202);
  const replay = await (await fetch(`${url}/api/v1/runs/${interrupted.id}/events`, { headers })).text();
  assert.match(replay, /服务恢复了，请继续/);
  assert.match(replay, /"status":"completed"/);
});
