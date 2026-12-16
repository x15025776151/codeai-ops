import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Resource } from '../shared/contracts.js';
import { COLLECTORS, findRemoteCollector } from './collectors/index.js';

const ssh: Resource = { id: 'ssh', kind: 'ssh', name: 'host', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [] };
const mysql: Resource = { id: 'db', kind: 'mysql', name: 'orders', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders' };
const redis: Resource = { id: 'cache', kind: 'redis', name: 'cache', host: '127.0.0.1', port: 6379 };
const runtime: Resource = { id: 'go', kind: 'runtime', name: 'go-api', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none' };

test('collector registry dispatches remote operations by resource kind', () => {
  assert.equal(findRemoteCollector(ssh, 'host_read')?.id, 'ssh');
  assert.equal(findRemoteCollector(ssh, 'sql_query'), undefined);
  assert.equal(findRemoteCollector(mysql, 'sql_query')?.id, 'sql');
  assert.equal(findRemoteCollector(mysql, 'host_read'), undefined);
  assert.equal(findRemoteCollector(redis, 'redis_read')?.id, 'redis');
  assert.equal(findRemoteCollector(runtime, 'runtime_status')?.id, 'runtime');
  assert.equal(findRemoteCollector(redis, 'runtime_read'), undefined);
  assert.ok(COLLECTORS.find(collector => collector.id === 'repo')?.operations.includes('repo_diff'));
});
