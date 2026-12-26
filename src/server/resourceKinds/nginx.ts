import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { openSsh, readCommand } from '../collectors/connection.js';
import { nginxSshHost } from '../nginxConnection.js';
import type { ResourceKindModule } from './types.js';

export const nginxKind: ResourceKindModule<'nginx'> = {
  kind: 'nginx',
  publicKeys: ['id', 'kind', 'name', 'environment', 'host', 'port', 'username', 'fingerprint', 'stubStatusPort', 'stubStatusPath', 'logFiles', 'nginxBinary'],
  async validate(_project, resource, secret, _secrets, signal) {
    const ssh = await openSsh(nginxSshHost(resource), secret, signal);
    try {
      await readCommand(ssh, `${resource.nginxBinary} -v 2>&1`, signal);
      return { status: 'available', detail: 'SSH 认证、主机指纹与 nginx 二进制均可达' };
    } finally { ssh.destroy(); }
  },
  inventory: resource => ({
    id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
    host: resource.host, port: resource.port, logFiles: resource.logFiles, nginxBinary: resource.nginxBinary,
    stubStatusConfigured: Boolean(resource.stubStatusPort && resource.stubStatusPath),
    ...(resource.stubStatusPort ? { stubStatusPort: resource.stubStatusPort } : {}),
    ...(resource.stubStatusPath ? { stubStatusPath: resource.stubStatusPath } : {}),
  }),
  normalize: raw => ({ ...raw, logFiles: Array.isArray(raw.logFiles) ? raw.logFiles : [], nginxBinary: typeof raw.nginxBinary === 'string' && raw.nginxBinary ? raw.nginxBinary : 'nginx' }),
};
