import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { withKafkaAdmin } from '../kafkaClient.js';
import type { ResourceKindModule } from './types.js';

export const kafkaKind: ResourceKindModule<'kafka'> = {
  kind: 'kafka',
  publicKeys: ['id', 'kind', 'name', 'environment', 'brokers', 'auth', 'username', 'tls', 'insecureTls', 'caCert', 'via', 'allowPeek'],
  requiresSecret: resource => resource.auth !== 'none',
  async validate(project, resource, secret, secrets, signal) {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const cluster = await withKafkaAdmin(project, resource, secret || undefined, secrets, signalWithTimeout, admin => admin.describeCluster());
    return {
      status: 'available',
      detail: `Kafka 集群可达（${cluster.brokers.length} 个 broker，clusterId=${cluster.clusterId || 'unknown'}）${resource.via ? '（经 SSH 隧道）' : ''}`,
    };
  },
  inventory(resource) {
    return {
      id: resource.id,
      kind: resource.kind,
      name: resource.name,
      environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      brokers: resource.brokers,
      auth: resource.auth,
      tls: resource.tls,
      ...(resource.via ? { via: resource.via } : {}),
      allowPeek: resource.allowPeek !== false,
    };
  },
  normalize: raw => ({ ...raw, allowPeek: raw.allowPeek !== false }),
};
