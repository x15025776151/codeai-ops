import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import type { Project, Run, RunShareSummary, SharedRunSnapshot } from '../shared/contracts.js';

const TOKEN = 'share-test-token-0123456789abcdefghijklm';
let appServer: Server;
let baseUrl = '';
let projectsMap: Map<string, Project>;
let runsMap: Map<string, Run>;

function authHeaders() {
  return { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
}

before(async () => {
  process.env.CODEAI_OPS_HOME = await mkdtemp(path.join(os.tmpdir(), 'ops-share-'));
  process.env.NODE_ENV = 'test';
  const { startServer } = await import('./main.js');
  const runtime = await startServer({ restoreState: false, token: TOKEN });
  projectsMap = runtime.projects;
  runsMap = runtime.runs;
  appServer = runtime.app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => appServer.once('listening', resolve));
  const address = appServer.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => appServer.close(() => resolve()));
  delete process.env.CODEAI_OPS_HOME;
  delete process.env.NODE_ENV;
});

function seedRun(id: string): Run {
  const projectId = '11111111-1111-4111-8111-111111111111';
  const resourceId = '22222222-2222-4222-8222-222222222222';
  projectsMap.set(projectId, {
    id: projectId,
    name: 'orders-platform',
    repositories: [{ id: 'repo-1', name: 'orders', path: '/tmp/orders' }],
    resources: [{ id: resourceId, kind: 'mysql', name: 'orders-db', environment: 'prod', host: '10.0.0.8', port: 3306, username: 'reader', database: 'orders' }],
  });
  const run: Run = {
    id,
    projectId,
    symptom: '订单接口超时 password=supersecret',
    engine: 'codeai',
    mode: 'incident',
    environment: 'prod',
    createdAt: '2026-12-31T10:00:00.000Z',
    status: 'completed',
    turns: [
      { id: 't1', role: 'user', content: '排查订单接口超时', at: '2026-12-31T10:00:01.000Z' },
      {
        id: 't2',
        role: 'assistant',
        content: '诊断完成',
        at: '2026-12-31T10:01:00.000Z',
        status: 'completed',
        report: {
          summary: '数据库连接池耗尽，联系 ops@example.com',
          findings: [{ title: '连接池耗尽', cause: 'Threads_connected=100 Bearer secret-tok-999999', confidence: 'high', evidenceIds: ['ev-1'] }],
          gaps: [],
          nextSteps: ['核对 max_connections'],
          changeDrafts: [],
        },
      },
    ],
    events: [
      {
        seq: 1,
        at: '2026-12-31T10:00:30.000Z',
        type: 'evidence',
        evidence: {
          id: 'ev-1',
          resourceId,
          operation: 'database_status',
          at: '2026-12-31T10:00:30.000Z',
          excerpt: 'Threads_connected=100 token=abc123456',
        },
      },
    ],
  };
  runsMap.set(run.id, run);
  return run;
}

test('share lifecycle: create, public read with redaction & headers, markdown export, revoke and auto-cleanup on run delete', async () => {
  const run = seedRun('run-share-1');

  // 创建分享（含证据）
  const createRes = await fetch(`${baseUrl}/api/v1/runs/${run.id}/shares`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ expiresIn: '7d', includeEvidence: true }),
  });
  assert.equal(createRes.status, 201);
  const { data: created } = await createRes.json() as { data: RunShareSummary };
  assert.ok(created.token.length >= 24);
  assert.ok(created.expiresAt);

  // 公开只读访问（无需 Bearer Token）
  const publicRes = await fetch(`${baseUrl}/api/public/shares/${created.token}`);
  assert.equal(publicRes.status, 200);
  assert.equal(publicRes.headers.get('cache-control'), 'no-store');
  assert.equal(publicRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(publicRes.headers.get('referrer-policy'), 'no-referrer');
  const { data: snapshot } = await publicRes.json() as { data: SharedRunSnapshot };
  assert.equal(snapshot.projectName, 'orders-platform');
  assert.doesNotMatch(snapshot.symptom, /supersecret/);
  assert.doesNotMatch(snapshot.turns[1].report?.summary ?? '', /ops@example\.com/);
  assert.doesNotMatch(snapshot.turns[1].report?.findings[0].cause ?? '', /secret-tok-999999/);
  assert.equal(snapshot.evidence.length, 1);
  assert.equal(snapshot.evidence[0].resourceLabel, 'orders-db (mysql)');
  assert.doesNotMatch(snapshot.evidence[0].excerpt, /abc123456/);

  // 公开导出 Markdown
  const mdRes = await fetch(`${baseUrl}/api/public/shares/${created.token}/export.md`);
  assert.equal(mdRes.status, 200);
  const md = await mdRes.text();
  assert.match(md, /数据库连接池耗尽/);
  assert.match(md, /orders-db \(mysql\)/);

  // 创建不含证据的分享
  const noEvRes = await fetch(`${baseUrl}/api/v1/runs/${run.id}/shares`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ expiresIn: '24h', includeEvidence: false, title: '管理层摘要' }),
  });
  assert.equal(noEvRes.status, 201);
  const { data: noEvShare } = await noEvRes.json() as { data: RunShareSummary };
  const noEvPublic = await fetch(`${baseUrl}/api/public/shares/${noEvShare.token}`);
  const { data: noEvSnap } = await noEvPublic.json() as { data: SharedRunSnapshot };
  assert.equal(noEvSnap.title, '管理层摘要');
  assert.equal(noEvSnap.evidence.length, 0);

  // 列表应包含 2 条有效分享
  const listRes = await fetch(`${baseUrl}/api/v1/runs/${run.id}/shares`, { headers: authHeaders() });
  assert.equal(listRes.status, 200);
  const { data: list } = await listRes.json() as { data: RunShareSummary[] };
  assert.equal(list.length, 2);

  // 撤销第一条后访问应返回 410 Gone
  const revokeRes = await fetch(`${baseUrl}/api/v1/runs/${run.id}/shares/${created.id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(revokeRes.status, 204);
  const afterRevoke = await fetch(`${baseUrl}/api/public/shares/${created.token}`);
  assert.equal(afterRevoke.status, 410);

  // 未知 token 返回 404
  const unknown = await fetch(`${baseUrl}/api/public/shares/nonexistent-token-0000000000`);
  assert.equal(unknown.status, 404);

  // 删除 Run 自动清理关联分享
  const delRun = await fetch(`${baseUrl}/api/v1/runs/${run.id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(delRun.status, 204);
  const afterRunDel = await fetch(`${baseUrl}/api/public/shares/${noEvShare.token}`);
  assert.equal(afterRunDel.status, 404);
});
