import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { openSsh } from '../collectors/connection.js';
import type { ResourceKindModule } from './types.js';

export const sshKind: ResourceKindModule<'ssh'> = {
  kind: 'ssh',
  publicKeys: ['id', 'kind', 'name', 'host', 'port', 'username', 'fingerprint', 'logs', 'units', 'environment'],
  async validate(_project, resource, secret, _secrets, signal) {
    const ssh = await openSsh(resource, secret, signal);
    try { return { status: 'available', detail: 'SSH 认证和主机指纹验证通过' }; }
    finally { ssh.destroy(); }
  },
  inventory: resource => ({
    id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
    host: resource.host, port: resource.port, logs: resource.logs, units: resource.units,
  }),
  normalize: raw => raw,
};
