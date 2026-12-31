import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { probePrometheus } from '../prometheusClient.js';
import type { ResourceKindModule } from './types.js';

export const prometheusKind: ResourceKindModule<'prometheus'> = {
  kind: 'prometheus',
  publicKeys: ['id', 'kind', 'name', 'environment', 'baseUrl', 'auth', 'headers', 'insecureTls', 'caCert'],
  requiresSecret: resource => resource.auth !== 'none',
  async validate(_project, resource, secret, _secrets, signal) {
    const { detail } = await probePrometheus(resource, secret, signal);
    return { status: 'available', detail };
  },
  inventory(resource) {
    return {
      id: resource.id,
      kind: resource.kind,
      name: resource.name,
      environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      baseUrl: resource.baseUrl,
      auth: resource.auth,
    };
  },
  normalize: raw => raw,
};
