import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Client } from 'ssh2';
import { currentRunScope, RunScope, withRunScope } from './runScope.js';

class FakeSshClient extends EventEmitter {
  destroyed = false;
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
    return this;
  }
}

test('RunScope deduplicates concurrent SSH connects, limits concurrent channels, and destroys on exit', async () => {
  const created: FakeSshClient[] = [];
  const connect = async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    const client = new FakeSshClient();
    created.push(client);
    return client as unknown as Client;
  };
  const key = RunScope.sshKey({ host: '10.0.0.1', port: 22, username: 'ops', fingerprint: 'SHA256:abc' }, 'secret');

  assert.equal(currentRunScope(), undefined);
  await withRunScope(new AbortController().signal, async () => {
    const scope = currentRunScope();
    assert.ok(scope);
    const signal = new AbortController().signal;
    // 并发 3 个请求共享 1 条 SSH 连接；通道上限设为 2 时第 3 个排队等待前两个释放
    const p1 = scope.acquireSsh(key, connect, signal);
    const p2 = scope.acquireSsh(key, connect, signal);
    const [l1, l2] = await Promise.all([p1, p2]);
    assert.equal(created.length, 1);
    assert.equal(l1.client, l2.client);

    let thirdAcquired = false;
    const p3 = scope.acquireSsh(key, connect, signal).then(lease => { thirdAcquired = true; return lease; });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(thirdAcquired, false, 'third channel must wait when maxChannelsPerSsh=2');

    l1.release();
    const l3 = await p3;
    assert.equal(thirdAcquired, true);
    assert.equal(l3.client, l1.client);
    assert.equal(created[0].destroyed, false);
    l2.release();
    l3.release();
  }, 2);

  assert.equal(currentRunScope(), undefined);
  assert.equal(created[0].destroyed, true, 'pooled SSH client must be destroyed when RunScope exits');
});

test('RunScope evicts closed SSH client and reconnects transparently on next acquire', async () => {
  const created: FakeSshClient[] = [];
  const connect = async () => {
    const client = new FakeSshClient();
    created.push(client);
    return client as unknown as Client;
  };
  const key = RunScope.sshKey({ host: '10.0.0.2', port: 22, username: 'ops', fingerprint: 'SHA256:xyz' }, 'pw');

  await withRunScope(new AbortController().signal, async () => {
    const scope = currentRunScope()!;
    const signal = new AbortController().signal;
    const first = await scope.acquireSsh(key, connect, signal);
    first.release();
    assert.equal(created.length, 1);

    created[0].emit('close');
    const second = await scope.acquireSsh(key, connect, signal);
    second.release();
    assert.equal(created.length, 2);
    assert.notEqual(first.client, second.client);
  });
  assert.equal(created[1].destroyed, true);
});

test('RunScope caches repo metadata per turn and does not cache failed promises', async () => {
  let ignoredCalls = 0;
  let filesCalls = 0;
  let worktreeCalls = 0;
  await withRunScope(new AbortController().signal, async () => {
    const scope = currentRunScope()!;
    const a = await scope.getIgnoredPaths('/repo', async () => { ignoredCalls++; return new Set(['dist/']); });
    const b = await scope.getIgnoredPaths('/repo', async () => { ignoredCalls++; return new Set(['other/']); });
    assert.equal(ignoredCalls, 1);
    assert.equal(a, b);

    await assert.rejects(scope.getReadableFiles('/repo', async () => { filesCalls++; throw new Error('boom'); }), /boom/);
    const files = await scope.getReadableFiles('/repo', async () => { filesCalls++; return ['src/a.ts']; });
    const files2 = await scope.getReadableFiles('/repo', async () => { filesCalls++; return ['src/b.ts']; });
    assert.equal(filesCalls, 2);
    assert.deepEqual(files, ['src/a.ts']);
    assert.equal(files2, files);

    const w1 = await scope.getWorktreeDir('/repo', 'abcdef1', async () => { worktreeCalls++; return '/wt/abcdef1'; });
    const w2 = await scope.getWorktreeDir('/repo', 'abcdef1', async () => { worktreeCalls++; return '/wt/other'; });
    assert.equal(worktreeCalls, 1);
    assert.equal(w1, w2);
  });
});
