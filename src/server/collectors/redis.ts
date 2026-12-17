import { Redis } from 'ioredis';
import { executeRedisRead, guardRedisReadCommand } from '../redisGuard.js';
import { openResourceConnection } from './connection.js';
import type { Collector } from './types.js';

export const redisCollector: Collector = {
  id: 'redis',
  operations: ['redis_status', 'redis_read'],
  supports: resource => resource.kind === 'redis',
  describe: () => 'For Redis, start with redis_status for INFO, then use redis_read with exactly one allowlisted read-only command: SCAN/HSCAN/SSCAN/ZSCAN for discovery; GET/MGET/GETRANGE, TYPE/TTL/PTTL/STRLEN/EXISTS, HGET/HMGET/HLEN, LLEN/LRANGE, SCARD/SISMEMBER, ZCARD/ZSCORE/ZRANGE, XLEN/XRANGE, SLOWLOG GET, DBSIZE, MEMORY USAGE. Never use KEYS, HGETALL/SMEMBERS or other unbounded dumps; use SCAN with MATCH and COUNT instead. Never write, run scripts, or use CONFIG/CLIENT/MONITOR commands.',
  describeTool: () => 'redis_status (resourceId=<Redis resource id from inventory>); redis_read (resourceId=<Redis resource id from inventory>, argument=one read-only command: SCAN/HSCAN/SSCAN/ZSCAN, GET/MGET/GETRANGE, TYPE/TTL/PTTL/STRLEN/EXISTS, HGET/HMGET/HLEN, LLEN/LRANGE, SCARD/SISMEMBER, ZCARD/ZSCORE/ZRANGE, XLEN/XRANGE, SLOWLOG GET, DBSIZE, MEMORY USAGE). KEYS and unbounded collection dumps are rejected: use SCAN-family commands with MATCH and COUNT (max 200). LRANGE/ZRANGE ranges are limited to 100 elements; XRANGE requires COUNT (max 50); scalar values are previewed at 4 KiB.',
  async collect(project, input, secrets, signal) {
    const resource = project.resources.find(entry => entry.id === input.resourceId);
    if (!resource || resource.kind !== 'redis') throw new Error('Resource does not belong to this project');
    if (resource.via && !project.resources.some(entry => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
    const redisPlan = input.operation === 'redis_read' ? guardRedisReadCommand(input.argument ?? '') : undefined;
    const password = await secrets.get(resource.id);
    const connection = await openResourceConnection(project, resource, secrets, signal);
    try {
      const redis = new Redis({ host: connection.host, port: connection.port, username: resource.username, password, db: resource.db ?? 0, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
      redis.on('error', () => undefined);
      try {
        await redis.connect();
        if (redisPlan) return JSON.stringify(await executeRedisRead(redis, redisPlan));
        return JSON.stringify(await Promise.all(['memory', 'clients', 'stats', 'replication'].map(async section => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              redis.info(section),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Redis diagnostic timed out')), 3000);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        })));
      } finally { redis.disconnect(); }
    } finally { connection.close(); }
  },
};
