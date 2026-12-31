import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Project, Run } from '../shared/contracts.js';
import { createStore } from './store.js';
import { hasPersistedOpsState, STATE_VERSION } from './storePersistence.js';

function makeProject(id: string, name: string): Project {
  return {
    id,
    name,
    repositories: [{ id: `repo-${id}`, name: 'repo', path: `/nonexistent/${id}` }],
    resources: [],
  };
}

function makeRun(id: string, projectId: string, createdAt: string, status: Run['status'] = 'completed'): Run {
  return { id, projectId, symptom: `symptom-${id}`, engine: 'codeai', createdAt, status, events: [] };
}

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true; }
  catch { return false; }
}

test('store persists per-project config and per-run files, supports scoped writes and physical deletion', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-store-sharded-'));
  try {
    const store = createStore({ getDataDir: () => dir, isTestProject: () => false });
    const p1 = makeProject('proj-a', 'Project A');
    const p2 = makeProject('proj-b', 'Project B');
    store.projects.set(p1.id, p1);
    store.projects.set(p2.id, p2);
    const r1 = makeRun('run-1', p1.id, '2026-01-01T00:00:01.000Z');
    const r2 = makeRun('run-2', p2.id, '2026-01-01T00:00:02.000Z');
    store.runs.set(r1.id, r1);
    store.runs.set(r2.id, r2);
    await store.persist();

    const p1File = path.join(dir, 'projects', p1.id, 'project.json');
    const p2File = path.join(dir, 'projects', p2.id, 'project.json');
    const r1File = path.join(dir, 'projects', p1.id, 'runs', `${r1.id}.json`);
    const r2File = path.join(dir, 'projects', p2.id, 'runs', `${r2.id}.json`);

    assert.equal(await hasPersistedOpsState(dir), true);
    assert.equal(await exists(path.join(dir, 'state.json')), false);
    assert.equal((JSON.parse(await readFile(p1File, 'utf8')) as { version: number }).version, STATE_VERSION);
    assert.equal((JSON.parse(await readFile(r1File, 'utf8')) as { run: Run }).run.id, r1.id);

    // 增量写单条 run 不触碰其他项目的配置与会话文件
    const p2StatBefore = await stat(p2File);
    const r2StatBefore = await stat(r2File);
    await new Promise(resolve => setTimeout(resolve, 25));
    r1.symptom = 'updated-symptom';
    await store.persist({ kind: 'run', projectId: p1.id, runId: r1.id });
    assert.equal((JSON.parse(await readFile(r1File, 'utf8')) as { run: Run }).run.symptom, 'updated-symptom');
    assert.equal((await stat(p2File)).mtimeMs, p2StatBefore.mtimeMs);
    assert.equal((await stat(r2File)).mtimeMs, r2StatBefore.mtimeMs);

    // 删除单条对话：同步物理删除磁盘上的 run 文件
    store.runs.delete(r1.id);
    await store.persist({ kind: 'deleteRun', projectId: p1.id, runId: r1.id });
    assert.equal(await exists(r1File), false);
    assert.equal(await exists(r2File), true);

    // 删除整个项目：同步清理整个项目目录
    store.projects.delete(p2.id);
    store.runs.delete(r2.id);
    await store.persist();
    assert.equal(await exists(path.join(dir, 'projects', p2.id)), false);

    // 重建 store 恢复后状态一致
    const restored = createStore({ getDataDir: () => dir, isTestProject: () => false });
    await restored.restore();
    assert.deepEqual([...restored.projects.keys()], [p1.id]);
    assert.deepEqual([...restored.runs.keys()], []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store enforces 100-run retention quota independently per project', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-store-quota-'));
  try {
    const store = createStore({ getDataDir: () => dir, isTestProject: () => false });
    const p1 = makeProject('proj-busy', 'Busy');
    const p2 = makeProject('proj-quiet', 'Quiet');
    store.projects.set(p1.id, p1);
    store.projects.set(p2.id, p2);
    const quietRun = makeRun('quiet-1', p2.id, '2026-01-01T00:00:00.000Z');
    store.runs.set(quietRun.id, quietRun);
    for (let i = 0; i < 105; i++) {
      const id = `busy-${String(i).padStart(3, '0')}`;
      const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i + 1)).toISOString();
      store.runs.set(id, makeRun(id, p1.id, ts));
    }
    await store.persist();

    const busyFiles = (await readdir(path.join(dir, 'projects', p1.id, 'runs'))).sort();
    const quietFiles = await readdir(path.join(dir, 'projects', p2.id, 'runs'));
    assert.equal(busyFiles.length, 100);
    assert.equal(busyFiles[0], 'busy-005.json');
    assert.equal(busyFiles[99], 'busy-104.json');
    assert.deepEqual(quietFiles, ['quiet-1.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store migrates legacy single state.json into sharded files and archives the legacy file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-store-migrate-'));
  try {
    const p1 = makeProject('legacy-p1', 'Legacy');
    const r1 = makeRun('legacy-r1', p1.id, '2026-01-01T00:00:01.000Z');
    const e1 = makeRun('legacy-e1', p1.id, '2026-01-01T00:00:02.000Z');
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      version: 5,
      projects: [p1],
      runs: [r1],
      evaluations: [e1],
    }));

    const store = createStore({ getDataDir: () => dir, isTestProject: () => false });
    await store.restore();
    assert.equal(store.projects.size, 1);
    assert.equal(store.runs.size, 1);
    assert.equal(store.evaluations.size, 1);

    assert.equal(await exists(path.join(dir, 'state.json')), false);
    assert.ok((await readdir(dir)).some(name => name.startsWith('state.json.migrated-')));
    assert.equal(await exists(path.join(dir, 'projects', p1.id, 'project.json')), true);
    assert.equal(await exists(path.join(dir, 'projects', p1.id, 'runs', `${r1.id}.json`)), true);
    assert.equal(await exists(path.join(dir, 'evaluations', `${e1.id}.json`)), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
