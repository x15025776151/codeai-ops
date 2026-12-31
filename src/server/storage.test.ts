import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { Project } from '../shared/contracts.js';
import type { StorageInfo, StorageMigrationResult } from '../shared/storage.js';
import { readLocationPointer, resolveDataDir, validateTarget } from './storage.js';
import type { DiagnosticAgentPort } from './agent.js';

let startServer: typeof import('./main.js').startServer;
let appServer: Server;
let url: string;
let root: string;
let home: string;
let defaultDir: string;
let repo: string;
const savedHome = process.env.HOME;
const savedUserProfile = process.env.USERPROFILE;

const agent: DiagnosticAgentPort = {
  engine: 'test',
  async run() { return JSON.stringify({ findings: [], gaps: [], nextSteps: [], changeDrafts: [] }); },
};
const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve() : reject(new Error('git init failed')));
});

async function call<T>(method: string, route: string, body?: unknown) {
  const response = await fetch(`${url}${route}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({})) as { data?: T; error?: string };
  return { status: response.status, data: payload.data, error: payload.error };
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ops-storage-'));
  home = path.join(root, 'home');
  await mkdir(home);
  defaultDir = path.join(home, '.codeai-ops');
  repo = path.join(root, 'repo');
  await mkdir(repo);
  await git(repo, 'init');
  await writeFile(path.join(repo, 'index.js'), 'export const ok = true;');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CODEAI_OPS_HOME;
  process.env.NODE_ENV = 'test';
  await mkdir(defaultDir, { recursive: true });
  await writeFile(path.join(defaultDir, 'state.json'), JSON.stringify({ version: 4, projects: [], runs: [], evaluations: [] }));
  ({ startServer } = await import('./main.js'));
  const runtime = await startServer({ agent, token: false });
  appServer = runtime.app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => appServer.once('listening', resolve));
  const address = appServer.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  url = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => appServer.close(() => resolve()));
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
  delete process.env.NODE_ENV;
});

test('storage info reports default directory when no env or pointer exists', async () => {
  const result = await call<StorageInfo>('GET', '/api/v1/storage');
  assert.equal(result.status, 200);
  assert.equal(result.data?.dataDir, defaultDir);
  assert.equal(result.data?.defaultDir, defaultDir);
  assert.equal(result.data?.source, 'default');
  assert.equal(result.data?.envLocked, false);
});

test('validateTarget rejects relative paths, current-dir children and non-empty directories', async () => {
  await assert.rejects(validateTarget(defaultDir, 'relative/dir'), /绝对路径/);
  await assert.rejects(validateTarget(defaultDir, path.join(defaultDir, 'nested')), /不能是当前数据目录或其子目录/);
  await assert.rejects(validateTarget(defaultDir, defaultDir), /不能是当前数据目录或其子目录/);
  const occupied = path.join(root, 'occupied');
  await mkdir(occupied);
  await writeFile(path.join(occupied, 'file.txt'), 'x');
  await assert.rejects(validateTarget(defaultDir, occupied), /必须为空目录/);
  const fresh = path.join(root, 'fresh');
  assert.equal(await validateTarget(defaultDir, fresh), path.resolve(fresh));
});

test('readLocationPointer ignores corrupt pointers and resolveDataDir honours CODEAI_OPS_HOME', async () => {
  const pointerDir = path.join(root, 'pointer-home');
  await mkdir(pointerDir);
  await writeFile(path.join(pointerDir, 'location.json'), '{not json');
  assert.equal(await readLocationPointer(pointerDir), undefined);
  await writeFile(path.join(pointerDir, 'location.json'), JSON.stringify({ dataDir: 'relative/path' }));
  assert.equal(await readLocationPointer(pointerDir), undefined);
  process.env.CODEAI_OPS_HOME = path.join(root, 'env-home');
  try {
    const resolved = await resolveDataDir();
    assert.equal(resolved.envLocked, true);
    assert.equal(resolved.source, 'env');
    assert.equal(resolved.dir, path.join(root, 'env-home'));
  } finally { delete process.env.CODEAI_OPS_HOME; }
});

async function readProjectNames(dataDir: string): Promise<string[]> {
  const projectsDir = path.join(dataDir, 'projects');
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const raw = JSON.parse(await readFile(path.join(projectsDir, entry.name, 'project.json'), 'utf8')) as { project: { name: string } };
    names.push(raw.project.name);
  }
  return names.sort();
}

test('migrating copies data, skips worktrees cache, switches the active directory and keeps the old copy', async () => {
  const target = path.join(root, 'migrated');
  const created = await call<Project>('POST', '/api/v1/projects', { name: 'before-migration', repositories: [{ name: 'repo', path: repo }] });
  assert.equal(created.status, 201);
  // 预置顶层 worktrees 缓存目录，迁移时应跳过避免在新数据目录制造失效的 git worktree 孤立残留
  await mkdir(path.join(defaultDir, 'worktrees', 'repo-hash', 'deadbeef'), { recursive: true });
  await writeFile(path.join(defaultDir, 'worktrees', 'repo-hash', 'deadbeef', 'cached.txt'), 'stale');
  const oldNames = await readProjectNames(defaultDir);

  const migrated = await call<StorageMigrationResult>('POST', '/api/v1/storage/migrate', { targetDir: target });
  assert.equal(migrated.status, 200, migrated.error);
  assert.equal(migrated.data?.dataDir, target);
  assert.equal(migrated.data?.previousDir, defaultDir);
  assert.equal(migrated.data?.keptOldCopy, true);
  assert.ok((migrated.data?.migratedFiles ?? 0) >= 1);

  assert.deepEqual(await readProjectNames(target), ['before-migration']);
  assert.deepEqual(await readProjectNames(defaultDir), oldNames);
  assert.equal(await readLocationPointer(defaultDir), target);
  await assert.rejects(readFile(path.join(target, 'location.json'), 'utf8'));
  await assert.rejects(readFile(path.join(target, 'worktrees', 'repo-hash', 'deadbeef', 'cached.txt'), 'utf8'));

  const info = await call<StorageInfo>('GET', '/api/v1/storage');
  assert.equal(info.data?.dataDir, target);
  assert.equal(info.data?.source, 'pointer');

  const second = await call<Project>('POST', '/api/v1/projects', { name: 'after-migration', repositories: [{ name: 'repo', path: repo }] });
  assert.equal(second.status, 201);
  assert.deepEqual(await readProjectNames(target), ['after-migration', 'before-migration']);
  assert.deepEqual(await readProjectNames(defaultDir), oldNames);
});

test('migrate rejects invalid targets with 400', async () => {
  const info = await call<StorageInfo>('GET', '/api/v1/storage');
  assert.equal(info.data?.source, 'pointer');
  const relative = await call('POST', '/api/v1/storage/migrate', { targetDir: 'not-absolute' });
  assert.equal(relative.status, 400);
  const nested = await call('POST', '/api/v1/storage/migrate', { targetDir: path.join(info.data!.dataDir, 'child') });
  assert.equal(nested.status, 400);
  const occupied = path.join(root, 'occupied');
  const nonEmpty = await call('POST', '/api/v1/storage/migrate', { targetDir: occupied });
  assert.equal(nonEmpty.status, 400);
  const invalid = await call('POST', '/api/v1/storage/migrate', {});
  assert.equal(invalid.status, 400);
});
