import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { RUNTIME_PROVIDERS } from '../../shared/runtime.js';
import { openResourceConnection } from '../collectors/connection.js';
import { getRuntimeProvider } from '../runtimeProviders.js';
import type { ResourceKindModule } from './types.js';

export const runtimeKind: ResourceKindModule<'runtime'> = {
  kind: 'runtime',
  publicKeys: ['id', 'kind', 'name', 'host', 'port', 'username', 'provider', 'scheme', 'basePath', 'auth', 'via', 'environment'],
  requiresSecret: resource => resource.auth !== 'none',
  async validate(project, resource, secret, secrets, signal) {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
    try {
      await getRuntimeProvider(resource.provider).validate({ resource, host: connection.host, port: connection.port, ...(resource.auth === 'none' ? {} : { secret }), signal: signalWithTimeout });
      return { status: 'available', detail: '运行时诊断端点验证通过' };
    } finally { connection.close(); }
  },
  inventory(resource) {
    const hostPart = resource.host.includes(':') ? `[${resource.host}]` : resource.host;
    return {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      host: resource.host, port: resource.port,
      provider: resource.provider, scheme: resource.scheme, basePath: resource.basePath, auth: resource.auth,
      endpoint: `${resource.scheme}://${hostPart}:${resource.port}${resource.basePath}`,
      actions: RUNTIME_PROVIDERS[resource.provider].actions.map(action => action.name),
    };
  },
  normalize: raw => raw,
};
