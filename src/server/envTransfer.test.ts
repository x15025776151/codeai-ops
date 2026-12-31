import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Project, Resource, Run } from '../shared/contracts.js';
import { ENV_BUNDLE_FORMAT, ENV_BUNDLE_VERSION, envExportInput, MODEL_SECRET_ID, type EnvBundle } from '../shared/envTransfer.js';
import type { SecretStore } from './connectors.js';
import { analyzeEnvBundle, applyEnvBundle, buildEnvBundle, decryptSecrets, encryptSecrets } from './envTransfer.js';

function memoryStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const store: SecretStore = {
    get: async id => { const value = values.get(id); if (value === undefined) throw new Error('missing'); return value; },
    set: async (id, value) => { values.set(id, value); },
    delete: async id => { values.delete(id); },
  };
  return { store, values };
}

const runtimeResource = (id: string): Resource => ({
  id, kind: 'runtime', name: 'pprof', host: '127.0.0.1', port: 6060,
  provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'default',
});

const project = (id: string, overrides: Partial<Project> = {}): Project => ({
  id, name: `项目-${id}`, repositories: [{ id: `${id}-repo`, name: 'repo', path: '/ok/repo' }], resources: [], ...overrides,
});

const run = (id: string, projectId: string): Run => ({ id, projectId, symptom: 's', engine: 'codeai', createdAt: '', status: 'completed', events: [] });

const fakeModelConfig = {
  read: async () => ({
    config: { provider: 'p', protocol: 'anthropic-messages' as const, baseUrl: 'https://example.test', model: 'm', contextWindow: 200_000, keyConfigured: true, source: 'prototype' as const },
    stored: { id: 'default', name: 'p', provider: 'p', protocol: 'anthropic-messages' as const, baseUrl: 'https://example.test', model: 'm' },
    apiKey: 'model-key',
  }),
};

test('secrets encrypt and decrypt with passphrase and reject wrong passphrase', () => {
  const encrypted = encryptSecrets({ a: '1', b: '2' }, 'passphrase-1');
  assert.deepEqual(decryptSecrets(encrypted, 'passphrase-1'), { a: '1', b: '2' });
  assert.throws(() => decryptSecrets(encrypted, 'wrong-pass'), /口令错误或密文已损坏/);
  assert.throws(() => decryptSecrets(encrypted, undefined), /口令错误或密文已损坏/);
});

test('env export input requires a passphrase to include secrets', () => {
  assert.throws(() => envExportInput.parse({ includeSecrets: true }));
  assert.throws(() => envExportInput.parse({ includeSecrets: true, passphrase: '123' }));
  assert.equal(envExportInput.parse({ includeSecrets: true, passphrase: '123456' }).includeSecrets, true);
  assert.throws(() => envExportInput.parse({ projectIds: [] }));
  assert.deepEqual(envExportInput.parse({ projectIds: ['p1'] }).projectIds, ['p1']);
});

test('buildEnvBundle only includes secrets for provided projects', async () => {
  const { store } = memoryStore({ 'res-a': 'pw-a', 'res-b': 'pw-b', [MODEL_SECRET_ID]: 'model-key' });
  const projects = [project('pa', { resources: [runtimeResource('res-a')] }), project('pb', { resources: [runtimeResource('res-b')] })];
  const bundle = await buildEnvBundle({ projects: [projects[0]], secrets: store, modelConfig: fakeModelConfig, includeModelConfig: true, includeSecrets: true, passphrase: 'secret-pass' });
  assert.deepEqual(bundle.projects.map(item => item.id), ['pa']);
  assert.deepEqual(decryptSecrets(bundle.secrets!.data, 'secret-pass'), { 'res-a': 'pw-a', [MODEL_SECRET_ID]: 'model-key' });
});

test('buildEnvBundle includes model config and encrypted secrets only when requested', async () => {
  const { store } = memoryStore({ 'res-1': 'pw-1', [MODEL_SECRET_ID]: 'model-key' });
  const projects = [project('p1', { resources: [runtimeResource('res-1')] })];
  const plain = await buildEnvBundle({ projects, secrets: store, modelConfig: fakeModelConfig, includeModelConfig: true, includeSecrets: false });
  assert.equal(plain.modelConfig?.model, 'm');
  assert.equal(plain.secrets, undefined);
  assert.equal(plain.projects[0].resources.length, 1);

  const withSecrets = await buildEnvBundle({ projects, secrets: store, modelConfig: fakeModelConfig, includeModelConfig: true, includeSecrets: true, passphrase: 'secret-pass' });
  assert.ok(withSecrets.secrets?.encrypted);
  assert.deepEqual(decryptSecrets(withSecrets.secrets!.data, 'secret-pass'), { 'res-1': 'pw-1', [MODEL_SECRET_ID]: 'model-key' });
  await assert.rejects(() => analyzeEnvBundle(withSecrets, 'wrong-pass'), /口令错误或密文已损坏/);

  const noModel = await buildEnvBundle({ projects, secrets: store, modelConfig: fakeModelConfig, includeModelConfig: false, includeSecrets: false });
  assert.equal(noModel.modelConfig, undefined);
});

test('analyzeEnvBundle validates format and reports missing repository paths', async () => {
  const bundle: EnvBundle = {
    format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
    projects: [{ id: 'p1', name: 'one', repositories: [{ id: 'r1', name: 'repo', path: '/missing/repo' }], resources: [] }],
  };
  const resolveRepo = async (input: string) => { if (input.startsWith('/ok/')) return input; throw new Error('missing'); };
  const analyzed = await analyzeEnvBundle(bundle, undefined, resolveRepo);
  assert.equal(analyzed.summary.projects[0].repositories[0].exists, false);
  assert.deepEqual(analyzed.summary.secrets, { included: false, decryptedOk: false });
  await assert.rejects(() => analyzeEnvBundle({ ...bundle, format: 'nope' }, undefined, resolveRepo), /不是有效的 Ops 环境包文件/);
  await assert.rejects(() => analyzeEnvBundle({ ...bundle, version: 99 }, undefined, resolveRepo), /不支持的环境包版本/);
});

test('applyEnvBundle merge skips unusable repositories and invalid resources with warnings', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-merge-'));
  try {
    const existing = { projects: new Map([['keep', project('keep')]]), runs: new Map([['run-keep', run('run-keep', 'keep')]]), evaluations: new Map<string, Run>() };
    const { store } = memoryStore();
    const bundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [
        {
          id: 'p1', name: '新项目',
          repositories: [{ id: 'r1', name: 'repo', path: '/bad/path' }, { id: 'r2', name: 'repo-ok', path: '/ok/repo' }],
          resources: [runtimeResource('res-ok') as unknown as Record<string, unknown>, { id: 'res-bad', kind: 'runtime', name: 'bad' }],
        },
        { id: 'p2', name: '无仓库项目', repositories: [{ id: 'r3', name: 'repo', path: '/bad/other' }], resources: [] },
      ],
    };
    const saved: unknown[] = [];
    const result = await applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async (stored, apiKey) => { saved.push({ stored, apiKey }); } },
      persist: async () => {}, dataDir,
      resolveRepo: async input => { if (input.startsWith('/ok/')) return input; throw new Error('bad'); },
    });
    assert.deepEqual(result.applied, { projects: 1, repositories: 1, resources: 1 });
    assert.ok(result.warnings.some(warning => warning.includes('路径不可用')));
    assert.ok(result.warnings.some(warning => warning.includes('格式无效')));
    assert.ok(result.warnings.some(warning => warning.includes('没有可用仓库')));
    assert.ok(existing.projects.has('keep'));
    assert.equal(existing.projects.get('p1')?.repositories[0].path, '/ok/repo');
    assert.equal(existing.projects.has('p2'), false);
    assert.ok(existing.runs.has('run-keep'));
    assert.equal(saved.length, 0);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('applyEnvBundle replace clears other projects, deletes stale secrets and backs up state', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-replace-'));
  try {
    await writeFile(path.join(dataDir, 'state.json'), '{}');
    await mkdir(path.join(dataDir, 'projects', 'old'), { recursive: true });
    await writeFile(path.join(dataDir, 'projects', 'old', 'project.json'), '{}');
    const existing = {
      projects: new Map([['old', project('old', { resources: [runtimeResource('old-res')] })]]),
      runs: new Map([['run-old', run('run-old', 'old')]]),
      evaluations: new Map<string, Run>(),
    };
    const { store, values } = memoryStore({ 'old-res': 'old-pw' });
    const saved: Array<{ stored: unknown; apiKey?: string }> = [];
    const bundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [{ id: 'p1', name: 'new', repositories: [{ id: 'r1', name: 'repo', path: '/ok/repo' }], resources: [runtimeResource('new-res') as unknown as Record<string, unknown>] }],
      modelConfig: { provider: 'p', baseUrl: 'https://example.test', model: 'm' },
    };
    const result = await applyEnvBundle({
      bundle, mode: 'replace', repoPaths: {}, existing, secrets: store,
      secretValues: { 'new-res': 'new-pw', [MODEL_SECRET_ID]: 'model-key', 'unknown-res': 'ignored' },
      modelConfig: { save: async (stored, apiKey) => { saved.push({ stored, apiKey }); } },
      persist: async () => {}, dataDir, resolveRepo: async input => input,
    });
    assert.equal(result.applied.projects, 1);
    assert.equal(existing.projects.has('old'), false);
    assert.equal(existing.runs.has('run-old'), false);
    assert.equal(values.has('old-res'), false);
    assert.equal(values.get('new-res'), 'new-pw');
    assert.equal(values.has(MODEL_SECRET_ID), false, 'model API key is owned by modelConfig.save, not duplicated to legacy slot');
    assert.equal(values.has('unknown-res'), false);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].apiKey, 'model-key');
    assert.ok((await readdir(dataDir)).some(file => file.startsWith('state.json.bak-')));
    assert.ok((await readdir(dataDir)).some(file => file.startsWith('state-backup-')));
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('applyEnvBundle restores in-memory state when persist fails', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-fail-'));
  try {
    const existing = { projects: new Map([['keep', project('keep')]]), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    const { store } = memoryStore();
    const bundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [{ id: 'p1', name: '新', repositories: [{ id: 'r1', name: 'repo', path: '/ok/repo' }], resources: [] }],
    };
    await assert.rejects(() => applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async () => undefined },
      persist: async () => { throw new Error('disk full'); }, dataDir, resolveRepo: async input => input,
    }), /disk full/);
    assert.ok(existing.projects.has('keep'));
    assert.equal(existing.projects.has('p1'), false);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('env bundle round-trips project knowledge and accepts legacy bundles without it', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-knowledge-'));
  try {
    const source = project('p-knowledge', { knowledge: '部署拓扑说明' });
    const { store } = memoryStore();
    const bundle = await buildEnvBundle({ projects: [source], secrets: store, modelConfig: fakeModelConfig, includeModelConfig: false, includeSecrets: false });
    assert.equal(bundle.projects[0].knowledge, '部署拓扑说明');
    const existing = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async () => undefined },
      persist: async () => {}, dataDir,
      resolveRepo: async input => input,
    });
    assert.equal(existing.projects.get('p-knowledge')?.knowledge, '部署拓扑说明');
    const legacyBundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [{ id: 'p-legacy-k', name: '旧包', repositories: [{ id: 'r-legacy-k', name: 'repo', path: '/ok/repo' }], resources: [] }],
    };
    const legacy = await analyzeEnvBundle(legacyBundle, undefined, async input => input);
    assert.equal(legacy.bundle.projects[0].knowledge, undefined);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('env bundle round-trips project skills and omits the field when empty', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-skills-'));
  try {
    const skill = { id: 'skill-1', name: 'my-skill', description: 'desc', content: '## Workflow\nstep' };
    const source = project('p-skills', { skills: [skill] });
    const { store } = memoryStore();
    const bundle = await buildEnvBundle({ projects: [source], secrets: store, modelConfig: fakeModelConfig, includeModelConfig: false, includeSecrets: false });
    assert.deepEqual(bundle.projects[0].skills, [skill]);
    const existing = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async () => undefined },
      persist: async () => {}, dataDir,
      resolveRepo: async input => input,
    });
    assert.deepEqual(existing.projects.get('p-skills')?.skills, [skill]);
    const plain = await buildEnvBundle({ projects: [project('p-plain')], secrets: store, modelConfig: fakeModelConfig, includeModelConfig: false, includeSecrets: false });
    assert.equal('skills' in plain.projects[0], false);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('env bundle round-trips resource and repository enabled flags', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-toggle-'));
  try {
    const source = project('p-toggle', {
      repositories: [
        { id: 'r-on', name: 'repo-on', path: '/ok/repo-on' },
        { id: 'r-off', name: 'repo-off', path: '/ok/repo-off', enabled: false },
      ],
      resources: [{ ...runtimeResource('res-toggle'), enabled: false }],
    });
    const { store } = memoryStore();
    const bundle = await buildEnvBundle({ projects: [source], secrets: store, modelConfig: fakeModelConfig, includeModelConfig: false, includeSecrets: false });
    assert.equal(bundle.projects[0].resources[0].enabled, false);
    assert.equal(bundle.projects[0].repositories.find(item => item.id === 'r-off')?.enabled, false);
    assert.equal(bundle.projects[0].repositories.find(item => item.id === 'r-on')?.enabled, undefined);

    const existing = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async () => undefined },
      persist: async () => {}, dataDir,
      resolveRepo: async input => input,
    });
    const applied = existing.projects.get('p-toggle')!;
    assert.equal(applied.resources[0].enabled, false);
    assert.equal(applied.repositories.find(item => item.id === 'r-off')?.enabled, false);

    const legacyBundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [{ id: 'p-legacy', name: '旧包', repositories: [{ id: 'r-legacy', name: 'repo', path: '/ok/repo' }], resources: [] }],
    };
    const legacyExisting = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({
      bundle: legacyBundle, mode: 'merge', repoPaths: {}, existing: legacyExisting, secrets: store,
      modelConfig: { save: async () => undefined },
      persist: async () => {}, dataDir,
      resolveRepo: async input => input,
    });
    const legacyApplied = legacyExisting.projects.get('p-legacy')!;
    assert.equal(legacyApplied.repositories[0].enabled, undefined);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string) {
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { stdio: 'ignore' });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

test('env bundle round-trips per-group production commits and accepts legacy bundles', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-commits-'));
  try {
    const repoDir = path.join(dataDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'app.js'), 'export const ok = true;\n');
    const sha = initGitRepo(repoDir);
    const source = project('p-commits', { repositories: [{ id: 'r-commits', name: 'repo', path: repoDir, productionCommits: { default: sha, prod: sha } }] });
    const { store } = memoryStore();
    const bundle = await buildEnvBundle({ projects: [source], secrets: store, modelConfig: fakeModelConfig, includeModelConfig: false, includeSecrets: false });
    assert.deepEqual(bundle.projects[0].repositories[0].productionCommits, { default: sha, prod: sha });

    const existing = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({ bundle, mode: 'merge', repoPaths: {}, existing, secrets: store, modelConfig: { save: async () => undefined }, persist: async () => {}, dataDir, resolveRepo: async input => input });
    assert.deepEqual(existing.projects.get('p-commits')?.repositories[0].productionCommits, { default: sha, prod: sha });

    const legacyBundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [{ id: 'p-legacy-commits', name: '旧包', repositories: [{ id: 'r-legacy-commits', name: 'repo', path: repoDir, productionCommit: sha }], resources: [] }],
    };
    const legacyExisting = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    const legacyResult = await applyEnvBundle({ bundle: legacyBundle, mode: 'merge', repoPaths: {}, existing: legacyExisting, secrets: store, modelConfig: { save: async () => undefined }, persist: async () => {}, dataDir, resolveRepo: async input => input });
    assert.deepEqual(legacyExisting.projects.get('p-legacy-commits')?.repositories[0].productionCommits, { default: sha });
    assert.equal(legacyResult.warnings.length, 0);

    const missingBundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [{ id: 'p-missing', name: '缺失', repositories: [{ id: 'r-missing', name: 'repo', path: repoDir, productionCommits: { prod: 'abcdef1' } }], resources: [] }],
    };
    const missingExisting = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    const missingResult = await applyEnvBundle({ bundle: missingBundle, mode: 'merge', repoPaths: {}, existing: missingExisting, secrets: store, modelConfig: { save: async () => undefined }, persist: async () => {}, dataDir, resolveRepo: async input => input });
    assert.equal(missingExisting.projects.get('p-missing')?.repositories[0].productionCommits, undefined);
    assert.ok(missingResult.warnings.some(warning => warning.includes('资源组「prod」') && warning.includes('不存在于仓库历史中')));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('env bundle carries the model context window and defaults legacy bundles to 200k', async () => {
  const modelConfig = {
    read: async () => ({
      config: { provider: 'p', protocol: 'anthropic-messages' as const, baseUrl: 'https://example.test', model: 'm', contextWindow: 500_000, keyConfigured: true, source: 'prototype' as const },
      stored: { id: 'default', name: 'p', provider: 'p', protocol: 'anthropic-messages' as const, baseUrl: 'https://example.test', model: 'm', contextWindow: 500_000 },
      apiKey: 'model-key',
    }),
  };
  const { store } = memoryStore();
  const bundle = await buildEnvBundle({ projects: [project('p-cw')], secrets: store, modelConfig, includeModelConfig: true, includeSecrets: false });
  assert.equal(bundle.modelConfig?.contextWindow, 500_000);

  const analyzed = await analyzeEnvBundle(bundle, undefined, async input => input);
  assert.equal(analyzed.summary.modelConfig?.contextWindow, 500_000);

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-context-window-'));
  try {
    const saved: Array<Record<string, unknown>> = [];
    const existing = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async stored => { saved.push(stored as unknown as Record<string, unknown>); } },
      persist: async () => {}, dataDir, resolveRepo: async input => input,
    });
    assert.equal(saved[0].contextWindow, 500_000);

    const legacyBundle: EnvBundle = {
      format: ENV_BUNDLE_FORMAT, version: ENV_BUNDLE_VERSION, exportedAt: '',
      projects: [],
      modelConfig: { provider: 'p', baseUrl: 'https://example.test', model: 'm' },
    };
    const legacySaved: Array<Record<string, unknown>> = [];
    await applyEnvBundle({
      bundle: legacyBundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async stored => { legacySaved.push(stored as unknown as Record<string, unknown>); } },
      persist: async () => {}, dataDir, resolveRepo: async input => input,
    });
    assert.equal(legacySaved[0].contextWindow, undefined);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('env bundle exports/imports active memories and memoryPolicy while excluding transient pending proposals', async () => {
  const { store } = memoryStore();
  const base = project('p-mem');
  base.memoryPolicy = 'review';
  base.memories = [
    {
      id: 'm-active', category: 'pitfall', title: '有效经验', content: '避坑说明',
      status: 'active', source: 'auto', reviewed: true, pinned: true, tags: ['mysql'],
      hitCount: 3, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'm-pending', category: 'fact', title: '待审暂存', content: '不应导出',
      status: 'pending', source: 'auto', reviewed: false, pinned: false, tags: [],
      proposalKind: 'add', hitCount: 0, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];
  const bundle = await buildEnvBundle({ projects: [base], secrets: store, modelConfig: { read: async () => ({ config: { provider: 'p', protocol: 'anthropic-messages', baseUrl: '', model: '', contextWindow: 200_000, keyConfigured: false, source: 'missing' } }) }, includeModelConfig: false, includeSecrets: false });
  assert.equal(bundle.projects[0].memoryPolicy, 'review');
  assert.deepEqual(bundle.projects[0].memories?.map(m => m.id), ['m-active']);

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-env-mem-'));
  try {
    const existing = { projects: new Map<string, Project>(), runs: new Map<string, Run>(), evaluations: new Map<string, Run>() };
    await applyEnvBundle({
      bundle, mode: 'merge', repoPaths: {}, existing, secrets: store,
      modelConfig: { save: async () => {} }, persist: async () => {}, dataDir, resolveRepo: async input => input,
    });
    const imported = existing.projects.get('p-mem');
    assert.equal(imported?.memoryPolicy, 'review');
    assert.deepEqual(imported?.memories?.map(m => m.id), ['m-active']);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
