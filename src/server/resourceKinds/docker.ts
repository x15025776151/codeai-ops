import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { dockerReadActionNames } from '../../shared/docker.js';
import { validateDockerEndpoint } from '../dockerClient.js';
import { openDockerConnection } from '../dockerConnection.js';
import type { ResourceKindModule } from './types.js';

export const dockerKind: ResourceKindModule<'docker'> = {
  kind: 'docker',
  publicKeys: ['id', 'kind', 'name', 'transport', 'host', 'port', 'scheme', 'socketPath', 'ssh', 'containers', 'logFiles', 'tlsServerName', 'caCert', 'environment'],
  async validate(_project, resource, _secret, secrets, signal) {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const { connection, close } = await openDockerConnection(resource, secrets, signalWithTimeout);
    try {
      const { version, apiVersion } = await validateDockerEndpoint(connection);
      return { status: 'available', detail: `Docker Engine ${version}（API ${apiVersion}）只读连接验证通过` };
    } finally { close(); }
  },
  inventory(resource) {
    const logFiles = resource.logFiles ?? [];
    const host = resource.ssh?.host ?? (resource.transport === 'tcp' ? resource.host : undefined);
    return {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      transport: resource.transport,
      ...(resource.transport === 'socket' ? { socketPath: resource.socketPath } : { scheme: resource.scheme }),
      ...(host ? { host } : {}),
      sshConfigured: Boolean(resource.ssh),
      ...(resource.ssh ? { sshHost: resource.ssh.host, sshPort: resource.ssh.port } : {}),
      containers: resource.containers, logFiles, execAvailable: logFiles.length > 0, actions: dockerReadActionNames(),
    };
  },
  normalize: raw => ({
    ...raw,
    logFiles: (raw as { logFiles?: string[] }).logFiles ?? [],
  }),
};
