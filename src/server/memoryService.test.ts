import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROJECT_MEMORIES_MAX, assessMemoryFreshness, type Project, type ProjectMemory, type Run } from '../shared/contracts.js';
import { createProjectLock } from './projectLock.js';
import {
  approveAllPendingMemories,
  approvePendingMemory,
  buildRunMemoryView,
  createProjectMemory,
  enforceMemoryCapacity,
  queuePendingProposals,
  rejectPendingMemory,
  runManualMemoryExtraction,
  runProjectMemoryAudit,
  updateProjectMemory,
  verifyProjectMemory,
} from './memoryService.js';

function makeProject(): Project {
  return {
    id: 'p-1',
    name: 'demo',
    repositories: [{ id: 'r-1', name: 'app', path: '/tmp/app', productionCommits: { prod: '1111111' } }],
    resources: [{ id: 'db-1', kind: 'mysql', name: 'orders-db', environment: 'prod', host: '10.0.0.1', port: 3306, username: 'ro', database: 'orders' }],
  };
}

function makeRun(): Run {
  return {
    id: 'run-1',
    projectId: 'p-1',
    symptom: '查询超时',
    engine: 'codeai',
    mode: 'data',
    environment: 'prod',
    createdAt: '2026-12-30T10:00:00.000Z',
    status: 'completed',
    events: [
      { seq: 1, at: '2026-12-30T10:00:01.000Z', type: 'tool_start', callId: 'c1', operation: 'sql_query', resourceId: 'db-1' },
      { seq: 2, at: '2026-12-30T10:00:02.000Z', type: 'report', report: { summary: '完成', findings: [], gaps: [], nextSteps: [], changeDrafts: [] } },
    ],
    turns: [{ id: 'u1', role: 'user', content: '查询超时', at: '2026-12-30T10:00:00.000Z', status: 'completed' }],
  };
}

test('manual extraction always queues proposals as pending (never auto-applies) and records approved items on the run', async () => {
  const project = makeProject();
  const run = makeRun();
  const runs = new Map([[run.id, run]]);
  const deps = { projectLock: createProjectLock(() => false), persist: async () => {}, runs };

  const existing = await createProjectMemory(deps, project, {
    category: 'fact',
    title: '旧日志路径',
    content: '应用日志在 /var/log/old.log',
    environment: 'prod',
  });
  // 模拟过时与代码漂移
  existing.verifiedAt = '2026-09-01T00:00:00.000Z';
  project.repositories[0].productionCommits = { prod: '2222222' };

  const view = await runManualMemoryExtraction({
    ...deps,
    isTestProject: () => false,
    complete: async () => JSON.stringify({
      operations: [
        { action: 'add', confidence: 'high', category: 'pitfall', title: '高置信度避坑', content: '同样必须先待确认', environment: 'prod', resourceKinds: ['mysql'], tags: ['mysql'] },
        { action: 'confirm', targetMemoryId: existing.id, confidence: 'high', category: 'fact', reason: '本次再次确认有效' },
      ],
    }),
  }, run, project);

  assert.equal(view.pending.length, 2);
  assert.equal(view.approved.length, 0);
  // 没有任何新条目自动生效
  assert.equal(project.memories?.filter(m => m.status === 'active').length, 1);

  const confirmProp = view.pending.find(p => p.proposalKind === 'confirm');
  assert.ok(confirmProp);
  await approvePendingMemory(deps, project, confirmProp.id);
  const refreshed = project.memories?.find(m => m.id === existing.id);
  assert.ok(refreshed?.verifiedAt && refreshed.verifiedAt > '2026-12-01');
  assert.equal(refreshed?.sourceRepoCommits?.['r-1'], '2222222');

  const addProp = view.pending.find(p => p.proposalKind === 'add');
  assert.ok(addProp);
  await approvePendingMemory(deps, project, addProp.id);

  // 采纳后在本次对话视图中依然可见（pending 清空，approved 保留全部 2 条）
  const afterView = buildRunMemoryView(run, project);
  assert.equal(afterView.pending.length, 0);
  assert.equal(afterView.approved.length, 2);
  assert.deepEqual(afterView.approved.map(a => a.proposalKind).sort(), ['add', 'confirm']);

  // 后续追问再次提炼时，不覆盖已采纳历史
  await queuePendingProposals(deps, project, [
    { action: 'add', confidence: 'medium', category: 'shortcut', title: '第二轮新增', content: '新发现', tags: [] },
  ], { run });
  const afterSecond = buildRunMemoryView(run, project);
  assert.equal(afterSecond.approved.length, 2);
  assert.equal(afterSecond.pending.length, 1);

  await rejectPendingMemory(deps, project, afterSecond.pending[0].id);
  assert.equal(buildRunMemoryView(run, project).pending.length, 0);
});

test('verifyProjectMemory refreshes verifiedAt, syncs commits, and prunes removed resource IDs; approveAll handles batch', async () => {
  const project = makeProject();
  const deps = { projectLock: createProjectLock(() => false), persist: async () => {} };

  const mem = await createProjectMemory(deps, project, {
    category: 'pitfall', title: '分片规则', content: '按时间分片', environment: 'prod', sourceResourceIds: ['db-1'],
  });
  mem.verifiedAt = '2026-08-01T00:00:00.000Z';
  project.resources = []; // 模拟资源被删除
  project.repositories[0].productionCommits = { prod: '3333333' };
  assert.equal(assessMemoryFreshness(mem, project, Date.parse('2026-12-30T00:00:00.000Z')).level, 'stale');

  const verified = await verifyProjectMemory(deps, project, mem.id);
  assert.equal(verified.sourceResourceIds, undefined, 'removed resource id pruned');
  assert.equal(verified.sourceRepoCommits?.['r-1'], '3333333');
  assert.equal(assessMemoryFreshness(verified, project).level, 'fresh');

  await queuePendingProposals(deps, project, [
    { action: 'add', confidence: 'high', category: 'shortcut', title: '提议 A', content: '内容 A', tags: [] },
    { action: 'supersede', targetMemoryId: mem.id, confidence: 'high', category: 'pitfall', title: '新分片规则', content: '新内容', tags: [] },
  ]);
  const batch = await approveAllPendingMemories(deps, project);
  assert.equal(batch.approvedCount, 2);
  assert.equal(project.memories?.filter(m => m.status === 'pending').length, 0);
  assert.equal(project.memories?.find(m => m.id === mem.id)?.status, 'archived');
});

test('runProjectMemoryAudit queues cleanup proposals as pending without touching active memories', async () => {
  const project = makeProject();
  const deps = { projectLock: createProjectLock(() => false), persist: async () => {} };
  const mem = await createProjectMemory(deps, project, { category: 'fact', title: '旧事实', content: '内容' });

  const proposals = await runProjectMemoryAudit({
    ...deps,
    isTestProject: () => false,
    complete: async () => JSON.stringify({
      operations: [{ action: 'supersede', targetMemoryId: mem.id, confidence: 'high', category: 'fact', title: '归档旧事实', content: '', reason: '已过时' }],
    }),
  }, project);

  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, 'pending');
  assert.equal(project.memories?.find(m => m.id === mem.id)?.status, 'active', 'active memory untouched until approved');
});

test('persist failure rolls back memory mutation cleanly and capacity eviction protects pinned memories', async () => {
  const project = makeProject();
  let failNext = false;
  const deps = {
    projectLock: createProjectLock(() => false),
    persist: async () => { if (failNext) throw new Error('disk full'); },
  };
  const created = await createProjectMemory(deps, project, { category: 'fact', title: '原始标题', content: '原始内容' });
  failNext = true;
  await assert.rejects(() => updateProjectMemory(deps, project, created.id, { title: '不应写入' }), /disk full/);
  assert.equal(project.memories?.[0].title, '原始标题');

  const bulk: ProjectMemory[] = [];
  for (let i = 0; i < PROJECT_MEMORIES_MAX + 5; i++) {
    bulk.push({
      id: `m-${i}`,
      category: 'fact',
      title: `条目 ${i}`,
      content: `内容 ${i}`,
      status: i === 1 ? 'archived' : 'active',
      source: 'auto',
      reviewed: true,
      pinned: i === 0,
      tags: [],
      hitCount: i === 0 ? 0 : i,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
  }
  const capped = enforceMemoryCapacity(bulk);
  assert.equal(capped.length, PROJECT_MEMORIES_MAX);
  assert.ok(capped.some(m => m.id === 'm-0'), 'pinned memory is protected');
  assert.equal(capped.some(m => m.id === 'm-1'), false, 'archived memory evicted first');
});
