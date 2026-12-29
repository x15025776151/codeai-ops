import { executeRedisClusterRead, executeRedisRead, guardRedisReadCommand } from '../redisGuard.js';
import { openRedisSession, parseRedisInfo, type RedisSession } from './connection.js';
import type { Collector } from './types.js';

const STATUS_SECTIONS = ['memory', 'clients', 'stats', 'replication'] as const;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

async function collectClusterStatus(session: RedisSession) {
  const cluster = parseRedisInfo(await withTimeout(session.masters[0].call('CLUSTER', 'INFO'), 3000, 'Redis cluster info timed out'));
  const masters = await Promise.all(session.masters.map(async node => {
    const info: Record<string, unknown> = {};
    await Promise.all(STATUS_SECTIONS.map(async section => {
      try {
        info[section] = await withTimeout(node.call('INFO', section), 3000, 'Redis diagnostic timed out');
      } catch (error) {
        info[section] = { error: error instanceof Error ? error.message : String(error) };
      }
    }));
    return { node: node.id, address: node.address, info };
  }));
  return { mode: 'cluster', cluster, masters };
}

export const redisCollector: Collector = {
  id: 'redis',
  operations: ['redis_status', 'redis_read'],
  supports: resource => resource.kind === 'redis',
  describe: () => 'For Redis, inspect redis_status for INFO (in Redis Cluster mode it returns CLUSTER INFO plus per-master INFO) alongside targeted redis_read calls in parallel when keys or SLOWLOG are already relevant, using exactly one allowlisted read-only command per call: SCAN/HSCAN/SSCAN/ZSCAN for discovery; GET/MGET/GETRANGE, TYPE/TTL/PTTL/STRLEN/EXISTS, HGET/HMGET/HLEN, LLEN/LRANGE, SCARD/SISMEMBER, ZCARD/ZSCORE/ZRANGE, XLEN/XRANGE, SLOWLOG GET, DBSIZE, MEMORY USAGE. In Redis Cluster mode, keyed commands route by slot, MGET/EXISTS are evaluated per key, SCAN/SLOWLOG/DBSIZE aggregate every master, and SCAN returns an opaque cursor that must be reused unchanged to continue. Never use KEYS, HGETALL/SMEMBERS or other unbounded dumps; use SCAN with MATCH and COUNT instead. Never write, run scripts, or use CONFIG/CLIENT/MONITOR commands.',
  describeTool: () => 'redis_status (resourceId=<Redis resource id from inventory>); redis_read (resourceId=<Redis resource id from inventory>, argument=one read-only command: SCAN/HSCAN/SSCAN/ZSCAN, GET/MGET/GETRANGE, TYPE/TTL/PTTL/STRLEN/EXISTS, HGET/HMGET/HLEN, LLEN/LRANGE, SCARD/SISMEMBER, ZCARD/ZSCORE/ZRANGE, XLEN/XRANGE, SLOWLOG GET, DBSIZE, MEMORY USAGE). KEYS and unbounded collection dumps are rejected: use SCAN-family commands with MATCH and COUNT (max 200). LRANGE/ZRANGE ranges are limited to 100 elements; XRANGE requires COUNT (max 50); scalar values are previewed at 4 KiB. On Redis Cluster resources, pass the opaque SCAN cursor back unchanged (start with 0).',
  async collect(project, input, secrets, signal) {
    const resource = project.resources.find(entry => entry.id === input.resourceId);
    if (!resource || resource.kind !== 'redis') throw new Error('Resource does not belong to this project');
    if (resource.via && !project.resources.some(entry => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
    const redisPlan = input.operation === 'redis_read' ? guardRedisReadCommand(input.argument ?? '', { cluster: resource.mode === 'cluster' }) : undefined;
    const password = await secrets.get(resource.id);
    const session = await openRedisSession(project, resource, password, secrets, signal);
    try {
      if (session.mode === 'cluster') {
        if (redisPlan) return JSON.stringify(await executeRedisClusterRead(session, redisPlan));
        return JSON.stringify(await collectClusterStatus(session));
      }
      if (redisPlan) return JSON.stringify(await executeRedisRead(session.client, redisPlan));
      return JSON.stringify(await Promise.all(STATUS_SECTIONS.map(section =>
        withTimeout(session.client.call('INFO', section), 3000, 'Redis diagnostic timed out'))));
    } finally { session.close(); }
  },
};
