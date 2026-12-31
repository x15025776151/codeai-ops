import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resourceInput, type Project, type Resource, type Run } from '../shared/contracts.js';
import { ENV_BUNDLE_FORMAT, ENV_BUNDLE_VERSION, type EnvBundle } from '../shared/envTransfer.js';
import { modelProfileInput } from '../shared/modelConfig.js';
import { applyAnalyze } from './analysis.js';
import { hostCommand } from './collectors/index.js';
import { restoreConversation } from './diagnosis.js';
import { applyEnvBundle } from './envTransfer.js';
import { ModelConfigService } from './modelConfig.js';
import { createProjectLock, LockConflictError } from './projectLock.js';
import { diffSource, showSource } from './repository.js';
import { RunEventBus } from './runEvents.js';
import { createSecrets } from './secrets.js';
import { guardReadOnlySql } from './sqlGuard.js';
import { createStore } from './store.js';
import { readableError } from './validationError.js';

const exec = promisify(execFile);

test('P0 security: nginx schema rejects shell metacharacters, SQL enforces strictness, model rejects non-http baseUrl', () => {
  const fp = `SHA256:${'a'.repeat(43)}`;
  assert.throws(() => resourceInput.parse({ kind: 'nginx', name: 'n', host: 'bad host;id', username: 'ops', fingerprint: fp }));
  assert.throws(() => resourceInput.parse({ kind: 'nginx', name: 'n', host: '10.0.0.1', username: 'ops', fingerprint: fp, logFiles: ['/var/log/$(id)/a.log'] }));
  assert.throws(() => resourceInput.parse({ kind: 'nginx', name: 'n', host: '10.0.0.1', username: 'ops', fingerprint: fp, logFiles: ['/var/log/`id`.log'] }));
  assert.throws(() => resourceInput.parse({ kind: 'mysql', name: 'db', host: '10.0.0.1', port: 3306, username: 'ro', database: 'app', extraField: true }));
  assert.throws(() => resourceInput.parse({ kind: 'postgresql', name: 'db', host: '10.0.0.1', port: 5432, username: 'ro', database: 'app', extraField: true }));
  assert.throws(() => modelProfileInput.parse({ name: 'bad', provider: 'p', baseUrl: 'file:///etc/passwd', model: 'm' }));
});

test('P0 security: SSH host_read enforces units & Docker container allowlists and drops test-lab opsdemo probe', () => {
  const host: Extract<Resource, { kind: 'ssh' }> = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'ssh', name: 'h', host: '10.0.0.1', port: 22, username: 'ops',
    fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: ['api.service'], environment: 'default',
  };
  assert.doesNotMatch(hostCommand(host, { operation: 'host_status' }), /opsdemo/);
  assert.throws(() => hostCommand(host, { operation: 'host_read', argument: 'systemd_status other.service' }), /Systemd unit not configured/);
  assert.throws(() => hostCommand(host, { operation: 'host_read', argument: 'journal other.service' }), /Systemd unit not configured/);
  assert.throws(() => hostCommand(host, { operation: 'host_read', argument: 'journal_grep other.service ERR' }), /Systemd unit not configured/);
  assert.throws(() => hostCommand(host, { operation: 'host_read', argument: 'docker_logs secret-box' }, { allowedContainers: ['web-1'] }), /Container not allowed/);
  assert.match(hostCommand(host, { operation: 'host_read', argument: 'docker_logs web-1' }, { allowedContainers: ['web-1'] }), /docker logs/);
});

test('P0 security: sqlGuard blocks PostgreSQL locking variants, SELECT INTO and advisory/file functions', () => {
  assert.throws(() => guardReadOnlySql('SELECT * FROM orders FOR NO KEY UPDATE', 'postgresql'), /Write statements|Locking reads/);
  assert.throws(() => guardReadOnlySql('SELECT * FROM orders FOR KEY SHARE', 'postgresql'), /Locking reads/);
  assert.throws(() => guardReadOnlySql('SELECT * INTO stolen FROM orders', 'postgresql'), /Write statements/);
  assert.throws(() => guardReadOnlySql('SELECT pg_advisory_lock(1)', 'postgresql'), /Session-control or file-access/);
  assert.throws(() => guardReadOnlySql("SELECT pg_stat_file('/etc/passwd')", 'postgresql'), /Session-control or file-access/);
  assert.throws(() => guardReadOnlySql('SELECT pg_ls_waldir()', 'postgresql'), /Session-control or file-access/);
});

test('P0 security: modelConfig.test rejects reusing stored API key when baseUrl changes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-model-sec-'));
  try {
    const secrets = createSecrets(dir);
    const service = new ModelConfigService(dir, secrets);
    await service.create({ name: 'prod', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude', apiKey: 'sk-secret-123' });
    await assert.rejects(
      () => service.test({ baseUrl: 'https://attacker.example', model: 'claude' }),
      /重新填写 API Key/,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('P0 security: repo_diff and repo_show redact .env and secret file patches', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-sec-'));
  try {
    const run = (args: string[]) => exec('git', args, { cwd: dir });
    await run(['init']);
    await run(['config', 'user.email', 'test@example.com']);
    await run(['config', 'user.name', 'Test']);
    await writeFile(path.join(dir, 'app.ts'), 'export const v = 1;\n');
    await writeFile(path.join(dir, '.env'), 'API_KEY=initial\n');
    await run(['add', '-A']);
    await run(['commit', '-m', 'init']);
    const baseSha = (await run(['rev-parse', 'HEAD'])).stdout.trim();
    await writeFile(path.join(dir, 'app.ts'), 'export const v = 2;\n');
    await writeFile(path.join(dir, '.env'), 'API_KEY=super-secret-token\n');
    await run(['add', '-A']);
    await run(['commit', '-m', 'update']);
    const headSha = (await run(['rev-parse', 'HEAD'])).stdout.trim();

    const diff = await diffSource(dir, baseSha, new AbortController().signal);
    assert.match(diff, /export const v = 2/);
    assert.match(diff, /\[redacted non-source or sensitive file\]/);
    assert.doesNotMatch(diff, /super-secret-token/);

    const shown = await showSource(dir, headSha, new AbortController().signal);
    assert.match(shown, /export const v = 2/);
    assert.doesNotMatch(shown, /super-secret-token/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('P0/P2 correctness: readableError reports concrete field errors for multi-variant kinds', () => {
  const redisResult = resourceInput.safeParse({ kind: 'redis', mode: 'cluster', name: 'r', seeds: [{ host: 'bad host', port: 6379 }] });
  assert.equal(redisResult.success, false);
  const redisMsg = readableError(redisResult.error, 'fallback');
  assert.match(redisMsg, /seeds/);
  assert.doesNotMatch(redisMsg, /standalone/);

  const dockerResult = resourceInput.safeParse({ kind: 'docker', transport: 'tcp', name: 'd', host: 'bad host', port: 2375 });
  assert.equal(dockerResult.success, false);
  const dockerMsg = readableError(dockerResult.error, 'fallback');
  assert.match(dockerMsg, /host/);
  assert.doesNotMatch(dockerMsg, /socket/);
});

test('P0 correctness: analysis compare sorts deterministically, allows metric orderBy, and in ignores null', () => {
  const table = {
    columns: [{ name: 'region', type: 'string' as const }, { name: 'latency', type: 'number' as const }],
    rows: [['us', 30], ['eu', 10], ['ap', 20], [null, 50]],
    truncated: false,
  };
  const filtered = applyAnalyze(table, { evidenceId: '11111111-1111-4111-8111-111111111111', action: 'filter', filters: [{ field: 'region', op: 'in', value: ['null', 'eu'] }] });
  assert.deepEqual(filtered.rows, [['eu', 10]]);

  const defaultOrder = applyAnalyze(
    { columns: table.columns, rows: [['us', 30], ['eu', 10], ['ap', 20]], truncated: false },
    { evidenceId: '11111111-1111-4111-8111-111111111111', action: 'compare', groupBy: ['region'], metrics: [{ fn: 'avg', column: 'latency', as: 'avg_lat' }] },
  );
  assert.deepEqual(defaultOrder.rows.map(row => row[0]), ['ap', 'eu', 'us']);

  const byMetric = applyAnalyze(
    { columns: table.columns, rows: [['us', 30], ['eu', 10], ['ap', 20]], truncated: false },
    { evidenceId: '11111111-1111-4111-8111-111111111111', action: 'compare', groupBy: ['region'], metrics: [{ fn: 'avg', column: 'latency', as: 'avg_lat' }], orderBy: [{ column: 'avg_lat', direction: 'asc' }] },
  );
  assert.deepEqual(byMetric.rows.map(row => row[0]), ['eu', 'ap', 'us']);
});

test('P0 correctness: restoreConversation deduplicates turn snapshots by turn.id', () => {
  const run: Run = {
    id: 'r1', projectId: 'p1', symptom: 'slow', engine: 'codeai', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed',
    events: [
      { seq: 1, at: '2026-01-01T00:00:01.000Z', type: 'turn', turn: { id: 't1', role: 'user', content: 'slow', at: '2026-01-01T00:00:01.000Z', status: 'pending' } },
      { seq: 2, at: '2026-01-01T00:00:02.000Z', type: 'turn', turn: { id: 't1', role: 'user', content: 'slow', at: '2026-01-01T00:00:01.000Z', status: 'completed' } },
      { seq: 3, at: '2026-01-01T00:00:03.000Z', type: 'turn', turn: { id: 't2', role: 'assistant', content: 'done', at: '2026-01-01T00:00:03.000Z', status: 'completed' } },
    ],
  };
  restoreConversation(run);
  assert.equal(run.turns?.length, 2);
  assert.equal(run.turns?.[0].status, 'completed');
});

test('P1 concurrency: projectLock enforces mutual exclusion and global barrier', async () => {
  let activeRun = false;
  const lock = createProjectLock(id => activeRun && id === 'p1', () => activeRun);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = lock.run('p1', async () => { await gate; return 'ok'; });
  await assert.rejects(() => lock.run('p1', async () => 'second'), LockConflictError);
  await assert.rejects(() => lock.runGlobal(async () => 'global'), LockConflictError);
  release();
  assert.equal(await first, 'ok');

  let releaseGlobal!: () => void;
  const globalGate = new Promise<void>(resolve => { releaseGlobal = resolve; });
  const maintenance = lock.runGlobal(async () => { await globalGate; return 'migrated'; });
  await assert.rejects(() => lock.run('p1', async () => 'blocked'), LockConflictError);
  releaseGlobal();
  assert.equal(await maintenance, 'migrated');

  activeRun = true;
  await assert.rejects(() => lock.runGlobal(async () => 'blocked-by-run'), LockConflictError);
});

test('P1 persistence: store keeps newest 100 evaluations, throws on corrupt state.json, and retains project with unreachable repo', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-store-hard-'));
  try {
    const store = createStore({ getDataDir: () => dir, isTestProject: () => false });
    const project: Project = { id: 'p1', name: 'proj', repositories: [{ id: 'r1', name: 'repo', path: '/nonexistent/repo-dir' }], resources: [] };
    store.projects.set(project.id, project);
    for (let i = 0; i < 105; i++) {
      const id = `e-${String(i).padStart(3, '0')}`;
      const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      store.evaluations.set(id, { id, projectId: 'p1', symptom: `s-${i}`, engine: 'codeai', createdAt: ts, status: 'completed', events: [] });
    }
    await store.persist();
    const evalFiles = (await readdir(path.join(dir, 'evaluations'))).sort();
    assert.equal(evalFiles.length, 100);
    assert.equal(evalFiles[0], 'e-005.json');
    assert.equal(evalFiles[99], 'e-104.json');

    const restored = createStore({ getDataDir: () => dir, isTestProject: () => false });
    await restored.restore();
    assert.equal(restored.projects.has('p1'), true, 'unreachable repository must not wipe the project');

    await writeFile(path.join(dir, 'projects', 'p1', 'project.json'), '{corrupt json');
    const brokenShard = createStore({ getDataDir: () => dir, isTestProject: () => false });
    await assert.rejects(() => brokenShard.restore());

    await writeFile(path.join(dir, 'state.json'), '{corrupt json');
    const broken = createStore({ getDataDir: () => dir, isTestProject: () => false });
    await assert.rejects(() => broken.restore());
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('P1 persistence: secrets rejects corrupt secrets.json and envTransfer replace refuses empty resolution & preserves old secrets on failure', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-sec-hard-'));
  try {
    await writeFile(path.join(dir, 'secrets.json'), '{broken');
    const secrets = createSecrets(dir);
    await assert.rejects(() => secrets.set('k', 'v'), /已损坏/);

    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-hard-'));
    try {
      const storeMap = new Map([['old-res', 'old-secret']]);
      const memSecrets = {
        get: async (id: string) => { const v = storeMap.get(id); if (!v) throw new Error('Secret not found'); return v; },
        set: async (id: string, value: string) => { storeMap.set(id, value); },
        delete: async (id: string) => { storeMap.delete(id); },
      };
      const existing = {
        projects: new Map<string, Project>([['p-old', { id: 'p-old', name: 'old', repositories: [{ id: 'r0', name: 'r', path: '/old' }], resources: [{ id: 'old-res', kind: 'http', name: 'h', environment: 'default', baseUrl: 'https://a.test', auth: 'none', allowedMethods: ['GET'], allowedPaths: [], docs: '' }] }]]),
        runs: new Map<string, Run>(),
        evaluations: new Map<string, Run>(),
      };
      const emptyResolveBundle: EnvBundle = {
        format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
        projects: [{ id: 'p-new', name: 'new', repositories: [{ id: 'r1', name: 'r', path: '/missing' }], resources: [] }],
      };
      await assert.rejects(() => applyEnvBundle({
        bundle: emptyResolveBundle, mode: 'replace', repoPaths: {}, existing, secrets: memSecrets,
        modelConfig: { save: async () => undefined }, persist: async () => undefined, dataDir,
        resolveRepo: async () => { throw new Error('missing'); },
      }), /覆盖导入中止/);
      assert.equal(existing.projects.has('p-old'), true);

      const failBundle: EnvBundle = {
        format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
        projects: [{ id: 'p-new', name: 'new', repositories: [{ id: 'r1', name: 'r', path: '/ok' }], resources: [{ id: 'new-res', kind: 'http', name: 'h2', environment: 'default', baseUrl: 'https://b.test', auth: 'bearer', allowedMethods: ['GET'], allowedPaths: [], docs: '' }] }],
      };
      await assert.rejects(() => applyEnvBundle({
        bundle: failBundle, secretValues: { 'new-res': 'new-secret' }, mode: 'replace', repoPaths: {}, existing, secrets: memSecrets,
        modelConfig: { save: async () => undefined }, persist: async () => { throw new Error('disk full'); }, dataDir,
        resolveRepo: async input => input,
      }), /disk full/);
      assert.equal(storeMap.get('old-res'), 'old-secret', 'old secrets survive failed persist');
      assert.equal(storeMap.has('new-res'), false, 'new secrets rolled back on failed persist');
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('P1 reliability: RunEventBus prunes empty subscriber sets and survives broken client write', () => {
  const bus = new RunEventBus();
  const broken = { writableEnded: false, destroyed: false, write: () => { throw new Error('EPIPE'); }, end: () => undefined };
  let received = 0;
  const healthy = { writableEnded: false, destroyed: false, write: () => { received++; return true; }, end: () => undefined };
  const run: Run = { id: 'run-1', projectId: 'p1', symptom: 'x', engine: 'codeai', createdAt: '2026-01-01T00:00:00.000Z', status: 'running', events: [] };
  bus.add(run.id, broken as never);
  bus.add(run.id, healthy as never);
  bus.publish(run, { type: 'text', text: 'hello' });
  assert.equal(received, 1);
  bus.remove(run.id, healthy as never);
  assert.equal((bus as unknown as { subscribers: Map<string, Set<unknown>> }).subscribers.size, 0);
});
