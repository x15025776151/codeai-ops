import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './connectors.js';
import type { Project, Run, RunSummary } from '../shared/contracts.js';
import { MODEL_SECRET_ID, type EnvBundle, type EnvImportResult, type EnvImportSummary } from '../shared/envTransfer.js';

let startServer: typeof import('./main.js').startServer;
let appServer: Server;
let url: string;
let root: string;
let repo: string;
let releaseAgent: (() => void) | undefined;
let holdAgent = false;
const secretValues = new Map<string, string>();
const secrets: SecretStore = {
  get: async id => { const value = secretValues.get(id); if (value === undefined) throw new Error('missing'); return value; },
  set: async (id, value) => { secretValues.set(id, value); },
  delete: async id => { secretValues.delete(id); },
};
const agent: DiagnosticAgentPort = {
  engine: 'test',
  async run() {
    if (holdAgent) await new Promise<void>(resolve => { releaseAgent = resolve; });
    return JSON.stringify({ findings: [], gaps: [], nextSteps: [], changeDrafts: [] });
  },
};
const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve() : reject(new Error('git init failed')));
});

async function request<T>(method: string, route: string, body?: unknown) {
  const response = await fetch(`${url}${route}`, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => ({})) as { data?: T; error?: string };
  return { status: response.status, data: payload.data as T, error: payload.error };
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ops-env-api-'));
  repo = path.join(root, 'repo');
  await mkdir(repo);
  await git(repo, 'init');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(repo, 'index.js'), 'export const ok = true;');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
  process.env.CODEAI_OPS_HOME = path.join(root, 'data');
  process.env.NODE_ENV = 'test';
  ({ startServer } = await import('./main.js'));
  const runtime = await startServer({ restoreState: false, agent, secrets, token: false });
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

test('env export, validate and replace-import round trip with encrypted secrets', async () => {
  const firstProject = await request<Project>('POST', '/api/v1/projects', { name: 'first', repositories: [{ name: 'first', path: repo }] });
  assert.equal(firstProject.status, 201);
  const oldProject = await request<Project>('POST', '/api/v1/projects', { name: 'old', repositories: [{ name: 'old', path: repo }] });
  assert.equal(oldProject.status, 201);

  const model = await request('PUT', '/api/v1/model-config', { provider: 'p', baseUrl: 'https://example.test', model: 'm', apiKey: 'model-key-123' });
  assert.equal(model.status, 200);

  const exported = await request<EnvBundle>('POST', '/api/v1/env/export', { includeModelConfig: true, includeSecrets: true, passphrase: 'pass-123456' });
  assert.equal(exported.status, 200);
  const bundle = exported.data;
  assert.equal(bundle.format, 'codeai-ops-env');
  assert.equal(bundle.projects.length, 2);
  assert.ok(bundle.secrets?.encrypted);
  assert.ok(!JSON.stringify(bundle).includes('model-key-123'));

  const validated = await request<EnvImportSummary>('POST', '/api/v1/env/import/validate', { bundle, passphrase: 'pass-123456' });
  assert.equal(validated.status, 200);
  assert.equal(validated.data.projects.length, 2);
  assert.ok(validated.data.projects.every(project => project.repositories.every(repository => repository.exists)));
  assert.deepEqual(validated.data.secrets, { included: true, decryptedOk: true });

  const wrongPassphrase = await request('POST', '/api/v1/env/import/validate', { bundle, passphrase: 'wrong-pass' });
  assert.equal(wrongPassphrase.status, 400);
  assert.match(wrongPassphrase.error ?? '', /口令错误或密文已损坏/);

  const onlyFirst: EnvBundle = { ...bundle, projects: bundle.projects.filter(project => project.name === 'first') };
  const imported = await request<EnvImportResult>('POST', '/api/v1/env/import', { bundle: onlyFirst, passphrase: 'pass-123456', mode: 'replace' });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.applied.projects, 1);

  const projects = await request<Project[]>('GET', '/api/v1/projects');
  assert.deepEqual(projects.data.map(project => project.name), ['first']);
  assert.equal(secretValues.get(MODEL_SECRET_ID), 'model-key-123');
});

test('import returns 409 while a diagnostic is running and accepts remapped repository paths', async () => {
  const projects = await request<Project[]>('GET', '/api/v1/projects');
  const project = projects.data[0];
  holdAgent = true;
  const created = await request<Run>('POST', '/api/v1/runs', { projectId: project.id, symptom: '诊断', modelConsent: true, engine: 'claude' });
  assert.equal(created.status, 202);

  const bundle: EnvBundle = {
    format: 'codeai-ops-env', version: 1, exportedAt: '',
    projects: [{ id: project.id, name: project.name, repositories: [{ id: project.repositories[0].id, name: 'repo', path: '/definitely/missing' }], resources: [] }],
  };
  const blocked = await request('POST', '/api/v1/env/import', { bundle, mode: 'merge' });
  assert.equal(blocked.status, 409);

  releaseAgent?.();
  releaseAgent = undefined;
  holdAgent = false;
  for (let attempt = 0; attempt < 200; attempt++) {
    const saved = await request<Run>('GET', `/api/v1/runs/${created.data.id}`);
    if (saved.data.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const runs = await request<RunSummary[]>('GET', '/api/v1/runs');
  assert.equal(runs.data.find(item => item.id === created.data.id)?.status, 'completed');

  const merged = await request<EnvImportResult>('POST', '/api/v1/env/import', {
    bundle, mode: 'merge', repoPaths: { [project.repositories[0].id]: repo },
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.applied.repositories, 1);
  assert.equal(merged.data.warnings.length, 0);
});

test('env export can be scoped to selected projects', async () => {
  const projects = await request<Project[]>('GET', '/api/v1/projects');
  const first = projects.data.find(project => project.name === 'first');
  assert.ok(first);
  const exported = await request<EnvBundle>('POST', '/api/v1/env/export', { projectIds: [first.id], includeModelConfig: true, includeSecrets: true, passphrase: 'pass-123456' });
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.data.projects.map(project => project.name), ['first']);

  const missing = await request('POST', '/api/v1/env/export', { projectIds: ['00000000-0000-0000-0000-000000000000'] });
  assert.equal(missing.status, 400);
  assert.match(missing.error ?? '', /项目不存在/);

  const empty = await request('POST', '/api/v1/env/export', { projectIds: [] });
  assert.equal(empty.status, 400);
});
