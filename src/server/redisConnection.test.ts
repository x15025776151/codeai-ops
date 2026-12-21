import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClusterSlots, parseRedisInfo } from './collectors/connection.js';

test('parseClusterSlots collects unique masters and replicas with fallback host', () => {
  const nodes = parseClusterSlots([
    [0, 5460, ['10.0.0.11', 7000, 'a'], ['10.0.0.21', 7000, 'a1']],
    [5461, 10922, ['', 7001, 'b']],
    [10923, 16383, ['10.0.0.11', 7000, 'a'], ['bad host', 7002, 'c']],
  ], '10.0.0.10');
  assert.deepEqual(nodes, [
    { host: '10.0.0.11', port: 7000 },
    { host: '10.0.0.21', port: 7000 },
    { host: '10.0.0.10', port: 7001 },
  ]);
});

test('parseRedisInfo reads colon-separated fields', () => {
  assert.deepEqual(parseRedisInfo('# comment\r\ncluster_state:ok\r\ncluster_slots_assigned:16384\r\n'), {
    cluster_state: 'ok',
    cluster_slots_assigned: '16384',
  });
});
