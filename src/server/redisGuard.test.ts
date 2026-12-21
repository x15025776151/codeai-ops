import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeRedisRead, guardRedisReadCommand } from './redisGuard.js';

test('parses the command and arguments', () => {
  assert.deepEqual(guardRedisReadCommand('get "user:1 name"'), { command: 'GET', args: ['user:1 name'] });
  assert.deepEqual(guardRedisReadCommand("get 'user:1'"), { command: 'GET', args: ['user:1'] });
});

test('rejects non-allowlisted commands', () => {
  for (const command of ['keys *', 'hgetall h', 'smembers s', 'set k v', 'eval "return 1" 0', 'config get maxmemory', 'client list', 'monitor', 'multi']) {
    assert.throws(() => guardRedisReadCommand(command), /not allowed/);
  }
});

test('accepts the standard read-only set', () => {
  assert.deepEqual(guardRedisReadCommand('scan 0 MATCH user:* COUNT 100'), { command: 'SCAN', args: ['0', 'MATCH', 'user:*', 'COUNT', '100'] });
  assert.equal(guardRedisReadCommand('hget hash field').command, 'HGET');
  assert.equal(guardRedisReadCommand('lrange list 0 99').command, 'LRANGE');
  assert.equal(guardRedisReadCommand('zrange z 0 49 WITHSCORES').command, 'ZRANGE');
  assert.deepEqual(guardRedisReadCommand('slowlog get 20').args, ['GET', '20']);
  assert.deepEqual(guardRedisReadCommand('memory usage bigkey SAMPLES 10').args, ['USAGE', 'bigkey', 'SAMPLES', '10']);
  assert.equal(guardRedisReadCommand('dbsize').command, 'DBSIZE');
  assert.equal(guardRedisReadCommand('xrange stream - + COUNT 10').command, 'XRANGE');
});

test('enforces command-specific bounds', () => {
  assert.throws(() => guardRedisReadCommand('scan 0 COUNT 1000'), /COUNT/);
  assert.throws(() => guardRedisReadCommand('scan -1'), /cursor/);
  assert.throws(() => guardRedisReadCommand('lrange list 0 200'), /100/);
  assert.throws(() => guardRedisReadCommand('lrange list 0 -1'), /non-negative/);
  assert.throws(() => guardRedisReadCommand('getrange k 0 8191'), /4096/);
  assert.throws(() => guardRedisReadCommand(`mget ${Array.from({ length: 21 }, (_, index) => `k${index}`).join(' ')}`), /20/);
  assert.throws(() => guardRedisReadCommand('xrange s - +'), /COUNT/);
  assert.throws(() => guardRedisReadCommand('xrange s - + COUNT 100'), /50/);
  assert.throws(() => guardRedisReadCommand('slowlog get 100'), /50/);
  assert.throws(() => guardRedisReadCommand('memory usage k SAMPLES 0'), /SAMPLES|1000/);
});

test('rejects malformed input', () => {
  assert.throws(() => guardRedisReadCommand('get "unterminated'), /unterminated/);
  assert.throws(() => guardRedisReadCommand('get a\u0000b'), /Control characters/);
  assert.throws(() => guardRedisReadCommand(''), /Enter one read-only/);
  assert.throws(() => guardRedisReadCommand('get'), /expects 1/);
  assert.throws(() => guardRedisReadCommand('get ""'), /must not be empty/);
});

test('large string values are previewed instead of fetched whole', async () => {
  const calls: string[][] = [];
  const redis = {
    async call(command: string, ...args: string[]) {
      calls.push([command, ...args]);
      if (command === 'TYPE') return 'string';
      if (command === 'STRLEN') return 9000;
      if (command === 'GETRANGE') return 'preview';
      throw new Error(`unexpected ${command}`);
    },
  };
  const result = await executeRedisRead(redis, { command: 'GET', args: ['big'] });
  assert.deepEqual(result, { command: 'GET', values: [{ key: 'big', type: 'string', length: 9000, truncated: true, preview: 'preview' }] });
  assert.deepEqual(calls, [['TYPE', 'big'], ['STRLEN', 'big'], ['GETRANGE', 'big', '0', '4095']]);
});

test('large hash fields are not fetched', async () => {
  const calls: string[][] = [];
  const redis = {
    async call(command: string, ...args: string[]) {
      calls.push([command, ...args]);
      if (command === 'HSTRLEN') return 9000;
      throw new Error(`unexpected ${command}`);
    },
  };
  const result = await executeRedisRead(redis, { command: 'HGET', args: ['h', 'f'] });
  assert.deepEqual(result, { command: 'HGET', values: [{ key: 'h', field: 'f', length: 9000, truncated: true }] });
  assert.deepEqual(calls, [['HSTRLEN', 'h', 'f']]);
});

test('cluster SCAN accepts only start cursor 0 or an opaque composite cursor', async () => {
  const { encodeClusterCursor, decodeClusterCursor } = await import('./redisGuard.js');
  const token = encodeClusterCursor({ 'a:7000': '12', 'b:7000': null });
  assert.deepEqual(decodeClusterCursor(token), { 'a:7000': '12', 'b:7000': null });
  assert.deepEqual(guardRedisReadCommand(`scan ${token} MATCH user:* COUNT 50`, { cluster: true }).args, [token, 'MATCH', 'user:*', 'COUNT', '50']);
  assert.throws(() => guardRedisReadCommand('scan 12', { cluster: true }), /cursor 0/);
  assert.throws(() => guardRedisReadCommand(`scan ${token}`), /non-negative integer/);
  assert.throws(() => guardRedisReadCommand('scan c1.bad!'), /cursor/);
  for (const bad of ['c1.', 'c1.' + Buffer.from('[]').toString('base64url'), 'c1.' + Buffer.from('{"a":1}').toString('base64url')]) {
    assert.throws(() => decodeClusterCursor(bad), /Invalid Redis cluster SCAN cursor/);
  }
});

test('cluster SCAN aggregates every master and resumes finished nodes without rescanning', async () => {
  const { executeRedisClusterRead } = await import('./redisGuard.js');
  const calls: Record<string, string[]> = { 'a:7000': [], 'b:7000': [] };
  const nodes = [
    {
      id: 'node-a', address: 'a:7000',
      async call(command: string, ...args: string[]) {
        calls['a:7000'].push(`${command} ${args.join(' ')}`);
        if (command === 'SCAN' && args[0] === '0') return ['5', ['a1']];
        if (command === 'SCAN' && args[0] === '5') return ['0', ['a2']];
        throw new Error(`unexpected ${command}`);
      },
    },
    {
      id: 'node-b', address: 'b:7000',
      async call(command: string, ...args: string[]) {
        calls['b:7000'].push(`${command} ${args.join(' ')}`);
        if (command === 'SCAN' && args[0] === '0') return ['0', ['b1']];
        throw new Error(`unexpected ${command}`);
      },
    },
  ];
  const cluster = { client: { call: async () => { throw new Error('unexpected routed call'); } }, masters: nodes };
  const first = await executeRedisClusterRead(cluster, { command: 'SCAN', args: ['0', 'MATCH', 'user:*', 'COUNT', '10'] }) as { cursor: string; done: boolean; nodes: Array<{ node: string; address: string; cursor: string; keys: string[] }> };
  assert.equal(first.done, false);
  assert.notEqual(first.cursor, '0');
  assert.deepEqual(first.nodes.map(node => [node.address, node.cursor, node.keys]), [['a:7000', '5', ['a1']], ['b:7000', '0', ['b1']]]);
  assert.deepEqual(calls['a:7000'], ['SCAN 0 MATCH user:* COUNT 10']);
  assert.deepEqual(calls['b:7000'], ['SCAN 0 MATCH user:* COUNT 10']);
  const second = await executeRedisClusterRead(cluster, { command: 'SCAN', args: [first.cursor, 'MATCH', 'user:*', 'COUNT', '10'] }) as { cursor: string; done: boolean; nodes: Array<{ address: string; keys: string[] }> };
  assert.equal(second.done, true);
  assert.equal(second.cursor, '0');
  assert.deepEqual(second.nodes.map(node => [node.address, node.keys]), [['a:7000', ['a2']], ['b:7000', []]]);
  assert.deepEqual(calls['b:7000'], ['SCAN 0 MATCH user:* COUNT 10']);
});

test('cluster DBSIZE and SLOWLOG aggregate across masters', async () => {
  const { executeRedisClusterRead } = await import('./redisGuard.js');
  const nodes = [
    {
      id: 'node-a', address: 'a:7000',
      async call(command: string) {
        if (command === 'DBSIZE') return 2;
        if (command === 'SLOWLOG') return [[1, 100, 5, ['GET', 'a']]];
        throw new Error(`unexpected ${command}`);
      },
    },
    {
      id: 'node-b', address: 'b:7000',
      async call(command: string) {
        if (command === 'DBSIZE') return 3;
        if (command === 'SLOWLOG') return [[2, 300, 4, ['GET', 'b']]];
        throw new Error(`unexpected ${command}`);
      },
    },
  ];
  const cluster = { client: { call: async () => { throw new Error('unexpected routed call'); } }, masters: nodes };
  assert.deepEqual(await executeRedisClusterRead(cluster, { command: 'DBSIZE', args: [] }), {
    command: 'DBSIZE', total: 5,
    nodes: [{ node: 'node-a', address: 'a:7000', size: 2 }, { node: 'node-b', address: 'b:7000', size: 3 }],
  });
  const slowlog = await executeRedisClusterRead(cluster, { command: 'SLOWLOG', args: ['GET', '10'] }) as { entries: Array<{ node: string; entry: unknown[] }> };
  assert.deepEqual(slowlog.entries.map(entry => [entry.node, entry.entry[0]]), [['node-b', 2], ['node-a', 1]]);
});

test('cluster MGET and EXISTS query each key independently for cross-slot safety', async () => {
  const { executeRedisClusterRead } = await import('./redisGuard.js');
  const keys: string[] = [];
  const client = {
    async call(command: string, ...args: string[]) {
      if (command === 'TYPE') { keys.push(args[0]); return 'string'; }
      if (command === 'STRLEN') return 1;
      if (command === 'GET') return `v:${args[0]}`;
      if (command === 'EXISTS') { keys.push(args[0]); return args[0] === 'a' ? 1 : 0; }
      throw new Error(`unexpected ${command}`);
    },
  };
  const cluster = { client, masters: [] };
  assert.deepEqual(await executeRedisClusterRead(cluster, { command: 'MGET', args: ['a', 'b'] }), {
    command: 'MGET', values: [{ key: 'a', type: 'string', length: 1, value: 'v:a' }, { key: 'b', type: 'string', length: 1, value: 'v:b' }],
  });
  assert.deepEqual(await executeRedisClusterRead(cluster, { command: 'EXISTS', args: ['a', 'b'] }), {
    command: 'EXISTS', result: 1, values: [{ key: 'a', exists: true }, { key: 'b', exists: false }],
  });
  assert.deepEqual(keys, ['a', 'b', 'a', 'b']);
});
