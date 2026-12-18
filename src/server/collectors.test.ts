import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, Resource } from '../shared/contracts.js';
import { COLLECTORS, findRemoteCollector } from './collectors/index.js';
import { resolveRepository, repoCollector } from './collectors/repo.js';

const ssh: Resource = { id: 'ssh', kind: 'ssh', name: 'host', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' };
const mysql: Resource = { id: 'db', kind: 'mysql', name: 'orders', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders', environment: 'default' };
const redis: Resource = { id: 'cache', kind: 'redis', name: 'cache', host: '127.0.0.1', port: 6379, environment: 'default' };
const runtime: Resource = { id: 'go', kind: 'runtime', name: 'go-api', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'default' };
const docker: Resource = { id: 'dock', kind: 'docker', name: 'local-docker', transport: 'socket', socketPath: '/var/run/docker.sock', containers: [], environment: 'default' };

test('collector registry dispatches remote operations by resource kind', () => {
  assert.equal(findRemoteCollector(ssh, 'host_read')?.id, 'ssh');
  assert.equal(findRemoteCollector(ssh, 'sql_query'), undefined);
  assert.equal(findRemoteCollector(mysql, 'sql_query')?.id, 'sql');
  assert.equal(findRemoteCollector(mysql, 'host_read'), undefined);
  assert.equal(findRemoteCollector(redis, 'redis_read')?.id, 'redis');
  assert.equal(findRemoteCollector(runtime, 'runtime_status')?.id, 'runtime');
  assert.equal(findRemoteCollector(redis, 'runtime_read'), undefined);
  assert.equal(findRemoteCollector(docker, 'docker_status')?.id, 'docker');
  assert.equal(findRemoteCollector(docker, 'docker_read')?.id, 'docker');
  assert.equal(findRemoteCollector(docker, 'host_read'), undefined);
  assert.equal(findRemoteCollector(ssh, 'docker_read'), undefined);
  const repo = COLLECTORS.find(collector => collector.id === 'repo');
  for (const operation of ['repo_list', 'repo_search', 'repo_read', 'repo_diff', 'repo_log', 'repo_show', 'repo_blame'] as const) {
    assert.ok(repo?.operations.includes(operation), operation);
  }
});

test('resolveRepository matches id and unique name and requires repoId for multiple repositories', () => {
  const single: Project = { id: 'p', name: 'p', resources: [], repositories: [{ id: 'r1', name: 'order-service', path: '/order' }] };
  const singleResolved = resolveRepository(single);
  assert.equal(singleResolved.ok && singleResolved.repository.id, 'r1');
  const withDescription: Project = { ...single, repositories: [{ id: 'r1', name: 'order-service', path: '/order', description: '订单履约' }] };
  const resolved = resolveRepository(withDescription, 'order-service');
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.repository.description, '订单履约');
  const multi: Project = { id: 'p', name: 'p', resources: [], repositories: [{ id: 'r1', name: 'order-service', path: '/order' }, { id: 'r2', name: 'payment-service', path: '/payment' }] };
  const omitted = resolveRepository(multi);
  assert.equal(omitted.ok, false);
  if (!omitted.ok) {
    assert.match(omitted.message, /repoId is required/);
    assert.match(omitted.message, /r1 \(order-service\)/);
    assert.match(omitted.message, /r2 \(payment-service\)/);
  }
  const byId = resolveRepository(multi, 'r2');
  assert.equal(byId.ok && byId.repository.path, '/payment');
  assert.equal(resolveRepository(multi, 'payment-service').ok, true);
  const ambiguousProject: Project = { ...multi, repositories: [{ id: 'r1', name: 'dup', path: '/a' }, { id: 'r2', name: 'dup', path: '/b' }] };
  const ambiguous = resolveRepository(ambiguousProject, 'dup');
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.match(ambiguous.message, /ambiguous/);
  const missing = resolveRepository(multi, 'nope');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.message, /not found/);
});

test('repo collector rejects omitted repoId only when multiple repositories exist', async () => {
  const single: Project = { id: 'p', name: 'p', resources: [], repositories: [{ id: 'r1', name: 'order-service', path: '/missing-repo' }] };
  const result = await repoCollector.collect(single, { operation: 'repo_read', argument: 'src/app.ts' }, { get: async () => '', set: async () => undefined, delete: async () => undefined }, new AbortController().signal).catch(error => `failed: ${(error as Error).message}`);
  // 单仓省略 repoId 会进入 readSource（仓库路径不存在时报 git 错误，而不是 repoId 错误）
  assert.doesNotMatch(result, /repoId is required/);
  const multi: Project = { ...single, repositories: [...single.repositories, { id: 'r2', name: 'payment-service', path: '/missing-repo-2' }] };
  await assert.rejects(repoCollector.collect(multi, { operation: 'repo_read', argument: 'src/app.ts' }, { get: async () => '', set: async () => undefined, delete: async () => undefined }, new AbortController().signal), /repoId is required/);
});
