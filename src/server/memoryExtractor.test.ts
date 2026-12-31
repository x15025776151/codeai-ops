import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, ProjectMemory, Run } from '../shared/contracts.js';
import {
  buildExtractionDigest,
  extractRunMemories,
  parseAndSanitizeExtractedOps,
  recommendMemoryExtraction,
} from './memoryExtractor.js';

function makeProject(memories: ProjectMemory[] = []): Project {
  return {
    id: 'proj-1',
    name: 'payments',
    repositories: [{ id: 'r1', name: 'pay-api', path: '/tmp/pay-api' }],
    resources: [{ id: 'db1', kind: 'mysql', name: 'pay-db', environment: 'prod', host: '10.0.0.1', port: 3306, username: 'ro', database: 'pay' }],
    memories,
  };
}

function makeCompletedRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    projectId: 'proj-1',
    symptom: '统计上个月支付失败率',
    engine: 'codeai',
    mode: 'data',
    environment: 'prod',
    createdAt: '2026-12-30T10:00:00.000Z',
    status: 'completed',
    turns: [
      { id: 't1', role: 'user', content: '统计上个月支付失败率', at: '2026-12-30T10:00:00.000Z', status: 'completed' },
      { id: 't2', role: 'assistant', content: '完成', at: '2026-12-30T10:01:00.000Z', status: 'completed' },
    ],
    events: [
      { seq: 1, at: '2026-12-30T10:00:00.500Z', type: 'memory_injected', memories: [{ id: 'mem-existing', title: 'pay_logs 全表扫描超时', category: 'pitfall' }] },
      { seq: 2, at: '2026-12-30T10:00:01.000Z', type: 'tool_start', callId: 'c1', operation: 'sql_query', resourceId: 'db1', argument: 'SELECT COUNT(*) FROM pay_logs' },
      { seq: 3, at: '2026-12-30T10:00:02.000Z', type: 'tool_error', callId: 'c1', operation: 'sql_query', resourceId: 'db1', message: 'EXPLAIN guard blocked full table scan on pay_logs' },
      { seq: 4, at: '2026-12-30T10:00:03.000Z', type: 'tool_start', callId: 'c2', operation: 'sql_chunked_query', resourceId: 'db1', argument: 'time [2026-11-01, 2026-12-01)' },
      { seq: 5, at: '2026-12-30T10:00:04.000Z', type: 'evidence', callId: 'c2', evidence: { id: 'ev-1', resourceId: 'db1', operation: 'sql_chunked_query', at: '2026-12-30T10:00:04.000Z', excerpt: 'total=10000, failed=120' } },
      { seq: 6, at: '2026-12-30T10:00:05.000Z', type: 'report', report: { summary: '失败率 1.2%', findings: [{ title: '上月支付失败率', cause: '120 / 10000 = 1.2%', confidence: 'high', evidenceIds: ['ev-1'] }], gaps: [], nextSteps: [], changeDrafts: [] } },
    ],
    ...overrides,
  };
}

test('recommendMemoryExtraction detects error recovery, injected memory friction, multi-turn, and blocks lab/running runs', () => {
  const run = makeCompletedRun();

  const rec = recommendMemoryExtraction(run);
  assert.equal(rec.recommended, true);
  assert.ok(rec.signals.some(s => s.startsWith('error_recovery')));
  assert.ok(rec.signals.includes('injected_memory_friction'));
  assert.ok(rec.reasons.length >= 2);

  assert.equal(recommendMemoryExtraction({ ...run, scenarioId: 'mysql-slow' }).recommended, false);
  assert.equal(recommendMemoryExtraction(run, { isTestProject: true }).recommended, false);
  assert.equal(recommendMemoryExtraction({ ...run, status: 'running' }).recommended, false);

  const withFollowup = makeCompletedRun({
    turns: [
      ...run.turns!,
      { id: 't3', role: 'user', content: '记得剔除测试商户 merchant_id=999', at: '2026-12-30T10:03:00.000Z', status: 'completed' },
    ],
  });
  assert.ok(recommendMemoryExtraction(withFollowup).signals.some(s => s.startsWith('multi_turn')));
});

test('buildExtractionDigest highlights injected memories, tool_error -> recovery pairs and user turns', () => {
  const existing: ProjectMemory = {
    id: 'mem-existing', category: 'pitfall', title: 'pay_logs 全表扫描超时',
    content: '查询 pay_logs 必须按 created_at 走 sql_chunked_query', status: 'active',
    source: 'manual', reviewed: true, pinned: false, tags: ['pay_logs'], hitCount: 1,
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', verifiedAt: '2026-09-01T00:00:00.000Z',
  };
  const digest = buildExtractionDigest(makeCompletedRun(), makeProject([existing]));
  assert.match(digest, /Memories injected into THIS run/);
  assert.match(digest, /"freshness":"stale"/);
  assert.match(digest, /FAILED sql_query @ mysql\/pay-db/);
  assert.match(digest, /RECOVERED via sql_chunked_query/);
  assert.match(digest, /统计上个月支付失败率/);
});

test('parseAndSanitizeExtractedOps redacts secrets, validates confirm/update targets, and deduplicates near-identical adds', () => {
  const existing: ProjectMemory[] = [{
    id: 'mem-existing',
    category: 'pitfall',
    title: 'pay_logs 全表扫描超时',
    content: '查询 pay_logs 必须按 created_at 走 sql_chunked_query 避免触发全表扫描拦截',
    status: 'active',
    source: 'manual',
    reviewed: true,
    pinned: false,
    tags: ['pay_logs'],
    hitCount: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }];

  const raw = JSON.stringify({
    operations: [
      { action: 'add', confidence: 'high', category: 'pitfall', title: 'pay_logs 全表扫描超时', content: '查询 pay_logs 必须按 created_at 走 sql_chunked_query 避免触发全表扫描拦截', tags: ['pay_logs'] },
      { action: 'add', confidence: 'high', category: 'fact', title: '支付接口校验方式', content: '调用时带 Bearer secret-token-123456 并且联系 ops@example.com 确认权限', environment: 'PROD', modes: ['incident', 'general'], resourceKinds: ['HTTP'], tags: ['http'] },
      { action: 'update', targetMemoryId: 'missing-id', confidence: 'high', category: 'fact', title: '无效更新', content: '不应保留' },
      { action: 'confirm', targetMemoryId: 'mem-existing', confidence: 'high', category: 'pitfall', reason: '本次实测再次验证分片规则有效' },
    ],
  });

  const ops = parseAndSanitizeExtractedOps(raw, existing);
  assert.equal(ops.length, 2);
  assert.equal(ops[0].action, 'add');
  assert.equal(ops[0].environment, 'prod');
  assert.deepEqual(ops[0].resourceKinds, ['http']);
  assert.match(ops[0].content, /Bearer \[REDACTED\]/);
  assert.match(ops[0].content, /\[EMAIL\]/);
  assert.equal(ops[1].action, 'confirm');
  assert.equal(ops[1].targetMemoryId, 'mem-existing');
  assert.equal(ops[1].title, 'pay_logs 全表扫描超时');
});

test('extractRunMemories calls complete and returns sanitized operations', async () => {
  const ops = await extractRunMemories({
    run: makeCompletedRun(),
    project: makeProject(),
    complete: async () => '```json\n{"operations":[{"action":"add","confidence":"high","category":"pitfall","title":"pay_logs 走分片查询","content":"pay_logs 禁止全表 COUNT，改用 sql_chunked_query 按时间分片","environment":"prod","modes":["data"],"resourceKinds":["mysql"],"tags":["mysql"]}]}\n```',
  });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].title, 'pay_logs 走分片查询');
});

test('parseAndSanitizeExtractedOps tolerates verbose LLM output and gracefully truncates/normalizes fields', () => {
  const longSentence = '排查支付回调超时时先检查网关日志与数据库慢查询索引，避免直接扫描全表。'.repeat(20);
  const raw = JSON.stringify({
    operations: [{
      action: 'add',
      targetMemoryId: null,
      confidence: 'HIGH',
      category: 'pitfall',
      title: '这是一个模型生成的超长经验标题'.repeat(6),
      content: longSentence,
      environment: null,
      modes: ['all'],
      resourceKinds: ['MySQL', ''],
      tags: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', ''],
      reason: '因为本次排查踩坑了很长的原因描述'.repeat(12),
    }],
  });
  const ops = parseAndSanitizeExtractedOps(raw, []);
  assert.equal(ops.length, 1);
  assert.ok(ops[0].title.length <= 80);
  assert.ok(ops[0].content.length <= 500);
  assert.ok(ops[0].content.endsWith('。'), 'prefers sentence boundary when truncating');
  assert.equal(ops[0].confidence, 'high');
  assert.equal(ops[0].modes, undefined);
  assert.deepEqual(ops[0].resourceKinds, ['mysql']);
  assert.equal(ops[0].tags.length, 6);
  assert.ok((ops[0].reason?.length ?? 0) <= 160);
});

test('buildExtractionDigest does not duplicate injected memories inside existingMemories', () => {
  const injected: ProjectMemory = {
    id: 'mem-existing', category: 'pitfall', title: 'pay_logs 全表扫描超时',
    content: '查询 pay_logs 必须按 created_at 走 sql_chunked_query', status: 'active',
    source: 'manual', reviewed: true, pinned: false, tags: ['pay_logs'], hitCount: 1,
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', verifiedAt: '2026-09-01T00:00:00.000Z',
  };
  const other: ProjectMemory = {
    id: 'mem-other', category: 'fact', title: '其他记忆',
    content: '另一条有效记忆', status: 'active',
    source: 'manual', reviewed: true, pinned: false, tags: [], hitCount: 0,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', verifiedAt: '2026-12-01T00:00:00.000Z',
  };
  const digest = buildExtractionDigest(makeCompletedRun(), makeProject([injected, other]));
  assert.equal(digest.split('"mem-existing"').length - 1, 1);
  assert.match(digest, /"mem-other"/);
});

test('extractRunMemories parses <think> + invalid escapes + trailing commas in a single call without retry', async () => {
  let calls = 0;
  const ops = await extractRunMemories({
    run: makeCompletedRun(),
    project: makeProject(),
    complete: async () => {
      calls++;
      return '<think>草稿 {"operations":[]}</think>\n{\n  "operations": [{\n    "action": "add",\n    "confidence": "high",\n    "category": "pitfall",\n    "title": "正则过滤日志",\n    "content": "匹配 \\d+ 超时日志走 sql_chunked_query",\n    "tags": ["mysql",],\n  },]\n}';
    },
  });
  assert.equal(calls, 1);
  assert.equal(ops.length, 1);
  assert.match(ops[0].content, /\\d\+/);
});

test('extractRunMemories performs one repair retry on unparseable output and succeeds', async () => {
  let calls = 0;
  let repairPrompt = '';
  const ops = await extractRunMemories({
    run: makeCompletedRun(),
    project: makeProject(),
    complete: async (_system, user) => {
      calls++;
      if (calls === 1) return '{"operations":[{"action":"add","title":"带 "未转义引号" 的标题","content":"truncated';
      repairPrompt = user;
      return JSON.stringify({
        operations: [{ action: 'add', confidence: 'high', category: 'pitfall', title: '修复后的标题', content: '修复后的内容', tags: ['mysql'] }],
      });
    },
  });
  assert.equal(calls, 2);
  assert.match(repairPrompt, /模型未返回合法的 JSON 结构/);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].title, '修复后的标题');
});

test('extractRunMemories surfaces an accurate Chinese error when repair retry also fails', async () => {
  let calls = 0;
  await assert.rejects(
    extractRunMemories({
      run: makeCompletedRun(),
      project: makeProject(),
      complete: async () => { calls++; return '{"operations": broken'; },
    }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /模型未返回合法的 JSON 结构/);
      assert.doesNotMatch(error.message, /报告不是合法的 JSON/);
      return true;
    },
  );
  assert.equal(calls, 2);
});

test('extractRunMemories does not retry when complete throws a timeout or network error', async () => {
  let calls = 0;
  await assert.rejects(
    extractRunMemories({
      run: makeCompletedRun(),
      project: makeProject(),
      complete: async () => { calls++; throw new Error('模型请求超时（超过 120s）'); },
    }),
    /模型请求超时/,
  );
  assert.equal(calls, 1);
});
