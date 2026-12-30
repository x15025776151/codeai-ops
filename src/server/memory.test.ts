import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessMemoryFreshness, type Project, type ProjectMemory } from '../shared/contracts.js';
import {
  HOT_MEMORY_MAX,
  buildMemoryPromptContext,
  eligibleMemories,
  lexicalJaccard,
  readProjectMemory,
  tokenizeForMemory,
  touchMemoryHits,
} from './memory.js';

function makeMemory(overrides: Partial<ProjectMemory> & { id: string; title: string; content: string }): ProjectMemory {
  return {
    category: 'pitfall',
    status: 'active',
    source: 'auto',
    reviewed: true,
    pinned: false,
    tags: [],
    hitCount: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeProject(memories: ProjectMemory[]): Project {
  return {
    id: 'p1',
    name: 'orders-platform',
    repositories: [{ id: 'repo-1', name: 'orders-api', path: '/tmp/orders-api' }],
    resources: [
      { id: 'res-db', kind: 'mysql', name: 'orders-db', environment: 'prod', host: '10.0.0.1', port: 3306, username: 'ro', database: 'orders' },
      { id: 'res-redis', kind: 'redis', mode: 'standalone', name: 'staging-cache', environment: 'staging', host: '10.0.0.2', port: 6379 },
    ],
    memories,
  };
}

test('tokenizeForMemory handles English identifiers and Chinese 2-grams', () => {
  const tokens = tokenizeForMemory('排查 billing_logs 慢查询与连接池超时');
  assert.ok(tokens.has('billing_logs'));
  assert.ok(tokens.has('billing'));
  assert.ok(tokens.has('慢查'));
  assert.ok(tokens.has('查询'));
  assert.ok(tokens.has('连接'));
  assert.ok(lexicalJaccard('billing_logs 慢查询走分片', 'billing_logs 慢查询请走分片') > 0.5);
});

test('eligibleMemories filters by status, environment, mode and resourceKinds', () => {
  const project = makeProject([
    makeMemory({ id: 'm-ok', title: 'prod mysql pitfall', content: 'use biz_date filter', environment: 'prod', modes: ['data'], resourceKinds: ['mysql'] }),
    makeMemory({ id: 'm-pending', title: 'pending', content: 'not active', status: 'pending' }),
    makeMemory({ id: 'm-archived', title: 'archived', content: 'old', status: 'archived' }),
    makeMemory({ id: 'm-other-env', title: 'staging only', content: 'redis staging', environment: 'staging' }),
    makeMemory({ id: 'm-other-mode', title: 'incident only', content: 'incident note', modes: ['incident'] }),
    makeMemory({ id: 'm-other-kind', title: 'k8s only', content: 'pod logs', resourceKinds: ['kubernetes'] }),
    makeMemory({ id: 'm-global-repo', title: 'repo shortcut', content: 'entry in cmd/server', environment: '*', resourceKinds: ['repo'] }),
  ]);
  const eligible = eligibleMemories(project, { mode: 'data', environment: 'prod' });
  assert.deepEqual(eligible.map(m => m.id).sort(), ['m-global-repo', 'm-ok']);
});

test('buildMemoryPromptContext ranks pinned and query-relevant memories into Tier 1 and spills excess into Tier 2 index', () => {
  const memories: ProjectMemory[] = [
    makeMemory({ id: 'm-pin', title: '全局置顶口径', content: 'GMV 默认剔除测试商户 999', category: 'preference', pinned: true }),
    makeMemory({ id: 'm-hit', title: 'billing_logs 分片避坑', content: 'billing_logs 查询必须按 biz_date 走 sql_chunked_query，直接 COUNT 会超时', category: 'pitfall', tags: ['billing_logs', 'mysql'] }),
  ];
  for (let i = 0; i < HOT_MEMORY_MAX + 6; i++) {
    memories.push(makeMemory({
      id: `m-extra-${i}`,
      title: `通用背景事实条目 ${i} 号`,
      content: `这是第 ${i} 条用于测试分层预算溢出的普通背景记录，包含足够长度的说明文字以便触发热记忆字符或条数预算裁剪。`,
      category: 'fact',
    }));
  }
  const project = makeProject(memories);
  const ctx = buildMemoryPromptContext(project, { mode: 'data', environment: 'prod', query: '统计 billing_logs 上周订单量' });

  assert.ok(ctx.injected.length <= HOT_MEMORY_MAX);
  assert.equal(ctx.injected[0].id, 'm-pin', 'pinned memory ranks first');
  assert.equal(ctx.injected[1].id, 'm-hit', 'query-relevant pitfall ranks second');
  assert.ok(ctx.remainingCount > 0, 'excess memories spill to Tier 2');
  assert.match(ctx.promptSection, /NOT as authoritative live evidence/);
  assert.match(ctx.promptSection, /memory_read/);
});

test('readProjectMemory supports id, category, keyword search and records hits', () => {
  const project = makeProject([
    makeMemory({ id: 'm1', category: 'pitfall', title: 'Nginx 配置位置', content: '生产配置在 /etc/nginx/conf.d/gw.conf' }),
    makeMemory({ id: 'm2', category: 'shortcut', title: '订单表归档规则', content: '历史订单按月归档到 orders_yyyymm' }),
  ]);
  const hits: string[] = [];
  const byId = readProjectMemory(project, 'm1', { onHit: ids => hits.push(...ids) });
  assert.match(byId, /\/etc\/nginx\/conf\.d\/gw\.conf/);
  assert.deepEqual(hits, ['m1']);

  const byCategory = readProjectMemory(project, 'shortcut');
  assert.match(byCategory, /orders_yyyymm/);
  assert.doesNotMatch(byCategory, /gw\.conf/);

  const byKeyword = readProjectMemory(project, '归档');
  assert.match(byKeyword, /orders_yyyymm/);

  assert.throws(() => readProjectMemory(project, 'nonexistent-xyz'), /No project memory matched/);

  assert.equal(touchMemoryHits(project, ['m1']), true);
  assert.equal(project.memories?.[0].hitCount, 1);
  assert.ok(project.memories?.[0].lastUsedAt);
});

test('assessMemoryFreshness detects expiry, removed/disabled resources, commit drift, and downranks stale items', () => {
  const nowMs = Date.parse('2026-12-30T00:00:00.000Z');
  const project: Project = {
    id: 'p-fresh',
    name: 'orders',
    repositories: [{ id: 'repo-1', name: 'orders-api', path: '/tmp/orders-api', productionCommits: { prod: 'bbbbbbb' } }],
    resources: [
      { id: 'res-live', kind: 'mysql', name: 'orders-db', environment: 'prod', host: '10.0.0.1', port: 3306, username: 'ro', database: 'orders' },
      { id: 'res-off', kind: 'redis', mode: 'standalone', name: 'cache', environment: 'prod', host: '10.0.0.2', port: 6379, enabled: false },
    ],
  };

  const fresh = makeMemory({ id: 'f1', title: '新鲜记忆', content: 'mysql 查询规范', environment: 'prod', verifiedAt: '2026-12-25T00:00:00.000Z', sourceResourceIds: ['res-live'], sourceRepoCommits: { 'repo-1': 'bbbbbbb' } });
  assert.equal(assessMemoryFreshness(fresh, project, nowMs).level, 'fresh');

  const commitDrift = makeMemory({ id: 'c1', title: '代码漂移', content: '路径规则', environment: 'prod', verifiedAt: '2026-12-25T00:00:00.000Z', sourceRepoCommits: { 'repo-1': 'aaaaaaa' } });
  const commitRes = assessMemoryFreshness(commitDrift, project, nowMs);
  assert.equal(commitRes.level, 'aging');
  assert.ok(commitRes.reasons.some(r => r.code === 'commit_changed' && r.detail === 'orders-api'));

  const disabledRes = makeMemory({ id: 'd1', title: '禁用资源', content: '缓存说明', environment: 'prod', verifiedAt: '2026-12-25T00:00:00.000Z', sourceResourceIds: ['res-off'] });
  assert.equal(assessMemoryFreshness(disabledRes, project, nowMs).level, 'aging');

  const removedRes = makeMemory({ id: 'r1', title: '资源已删', content: 'mysql 旧库说明', environment: 'prod', verifiedAt: '2026-12-25T00:00:00.000Z', sourceResourceIds: ['res-deleted'] });
  assert.equal(assessMemoryFreshness(removedRes, project, nowMs).level, 'stale');

  const expired = makeMemory({ id: 'e1', title: '超期旧记忆', content: 'mysql 查询规范', environment: 'prod', verifiedAt: '2026-09-01T00:00:00.000Z' });
  assert.equal(assessMemoryFreshness(expired, project, nowMs).level, 'stale');

  project.memories = [expired, fresh];
  const ctx = buildMemoryPromptContext(project, { mode: 'data', environment: 'prod', query: 'mysql 查询规范', nowMs });
  assert.equal(ctx.injected[0].id, 'f1', 'fresh memory outranks stale memory with identical content');
  assert.match(ctx.promptSection, /staleWarning/);
  const readOut = readProjectMemory(project, 'e1', { nowMs });
  assert.match(readOut, /Warning: stale:/);
});
