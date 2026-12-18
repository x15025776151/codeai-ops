import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { createRedisClient, openResourceConnection } from '../collectors/connection.js';
import type { ResourceKindModule } from './types.js';

export const redisKind: ResourceKindModule<'redis'> = {
  kind: 'redis',
  publicKeys: ['id', 'kind', 'name', 'host', 'port', 'username', 'via', 'db', 'environment'],
  async validate(project, resource, secret, secrets, signal) {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
    try {
      const redis = createRedisClient(connection.host, connection.port, { username: resource.username, password: secret, db: resource.db ?? 0 });
      try { await redis.connect(); await redis.ping(); }
      finally { redis.disconnect(); }
      return { status: 'available', detail: resource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
    } finally { connection.close(); }
  },
  inventory: resource => ({
    id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
    host: resource.host, port: resource.port, db: resource.db ?? 0,
  }),
  normalize: raw => raw,
};
