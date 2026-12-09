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
