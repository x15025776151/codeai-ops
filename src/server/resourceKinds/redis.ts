import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { openRedisSession, parseRedisInfo } from '../collectors/connection.js';
import type { ResourceKindModule } from './types.js';

export const redisKind: ResourceKindModule<'redis'> = {
  kind: 'redis',
  publicKeys: ['id', 'kind', 'name', 'mode', 'host', 'port', 'seeds', 'username', 'via', 'db', 'environment'],
  async validate(project, resource, secret, secrets, signal) {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const session = await openRedisSession(project, resource, secret, secrets, signalWithTimeout);
    try {
      if (session.mode === 'cluster') {
        const master = session.masters[0];
        await master.call('PING');
        const info = parseRedisInfo(await master.call('CLUSTER', 'INFO'));
        if (info.cluster_state !== 'ok') throw new Error(`Redis 集群状态异常：cluster_state=${info.cluster_state ?? 'unknown'}`);
        return {
          status: 'available',
          detail: `已连接 Redis 集群（${session.masters.length} 个主节点）${resource.via ? '（经 SSH 隧道）' : ''}，认证和只读连通性检查通过`,
        };
      }
      await session.client.call('PING');
      return { status: 'available', detail: resource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
    } finally { session.close(); }
  },
  inventory: resource => (resource.mode === 'cluster'
    ? {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      mode: 'cluster', seeds: resource.seeds,
    }
    : {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      mode: 'standalone', host: resource.host, port: resource.port, db: resource.db ?? 0,
    }),
  normalize: raw => ({ ...raw, mode: raw.mode === 'cluster' ? 'cluster' : 'standalone' }),
};
