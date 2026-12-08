import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
let startServer: typeof import('./main.js').startServer;

let appServer: Server;
let url: string;
let token: string;
let root: string;
let repo: string;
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
  const runtime = await startServer({ restoreState: false });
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
