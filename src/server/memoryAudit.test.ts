import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project } from '../shared/contracts.js';
import { auditProjectMemories, buildMemoryAuditPrompt } from './memoryAudit.js';

function makeProject(): Project {
  return {
    id: 'p-audit',
    name: 'orders-platform',
    repositories: [{ id: 'r1', name: 'orders-api', path: '/tmp/orders-api', productionCommits: { prod: '2222222' } }],
    resources: [{ id: 'db1', kind: 'mysql', name: 'orders-db', environment: 'prod', host: '10.0.0.1', port: 3306, username: 'ro', database: 'orders' }],
    knowledge: '订单主库已升级至 MySQL 8.0',
    memories: [
      {
        id: 'm1', category: 'pitfall', title: '订单表分片查询', content: '查 orders 表请走 sql_chunked_query',
        status: 'active', source: 'manual', reviewed: true, pinned: false, tags: ['mysql'],
        hitCount: 5, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', verifiedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'm2', category: 'pitfall', title: 'orders 大表不要全扫', content: '查 orders 表避免全表扫描，走分片',
        status: 'active', source: 'auto', reviewed: true, pinned: false, tags: ['orders'],
        hitCount: 0, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', verifiedAt: '2026-08-01T00:00:00.000Z',
        sourceResourceIds: ['deleted-db'],
      },
    ],
  };
}

test('buildMemoryAuditPrompt includes freshness/staleReasons and active resources', () => {
  const { system, user } = buildMemoryAuditPrompt(makeProject(), Date.parse('2026-12-30T00:00:00.000Z'));
  assert.match(system, /NEVER use action="add"/);
  assert.match(user, /resource_removed/);
  assert.match(user, /orders-db/);
});

test('auditProjectMemories rejects fabricated add ops and keeps valid update/supersede cleanup proposals', async () => {
  const project = makeProject();
  const ops = await auditProjectMemories({
    project,
    complete: async () => JSON.stringify({
      operations: [
        { action: 'add', confidence: 'high', category: 'fact', title: '捏造的新事实', content: '体检不允许新增' },
        { action: 'update', targetMemoryId: 'm1', confidence: 'high', category: 'pitfall', title: 'orders 大表分片查询', content: '查 orders 表禁止全扫，请按时间走 sql_chunked_query', reason: '合并 m1 与 m2 重复条目' },
        { action: 'supersede', targetMemoryId: 'm2', confidence: 'high', category: 'pitfall', title: '归档重复/失效条目', content: '', reason: '已合并入 m1 且关联资源已删除' },
      ],
    }),
  });
  assert.equal(ops.length, 2);
  assert.deepEqual(ops.map(op => op.action), ['update', 'supersede']);
  assert.deepEqual(ops.map(op => op.targetMemoryId), ['m1', 'm2']);
});

test('auditProjectMemories retries once to repair malformed JSON output', async () => {
  let calls = 0;
  const project = makeProject();
  const ops = await auditProjectMemories({
    project,
    complete: async () => {
      calls++;
      if (calls === 1) return '{"operations":[{"action":"supersede","targetMemoryId":"m2"';
      return JSON.stringify({
        operations: [{ action: 'supersede', targetMemoryId: 'm2', confidence: 'high', category: 'pitfall', title: '归档失效条目', content: '', reason: '关联资源已删除' }],
      });
    },
  });
  assert.equal(calls, 2);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].targetMemoryId, 'm2');
});
