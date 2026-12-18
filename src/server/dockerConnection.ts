import { createServer, type Server } from 'node:net';
import type { Client } from 'ssh2';
import type { Project, Resource } from '../shared/contracts.js';
import { openResourceConnection, openSsh, type Host, type SecretStore } from './collectors/connection.js';
import type { DockerConnection } from './dockerClient.js';

export type DockerResource = Extract<Resource, { kind: 'docker' }>;

/** Bridges a remote Unix socket exposed by sshd (direct-streamlocal) to a local loopback TCP port. */
async function streamLocalBridge(project: Project, socketPath: string, via: string, secrets: SecretStore, signal: AbortSignal): Promise<{ host: string; port: number; close: () => void }> {
  const jump = project.resources.find((entry): entry is Host => entry.kind === 'ssh' && entry.id === via);
  if (!jump) throw new Error('所选 SSH 跳板机不存在，请重新选择');
  const ssh: Client = await openSsh(jump, await secrets.get(jump.id), signal);
  const server: Server = createServer(socket => {
    ssh.openssh_forwardOutStreamLocal(socketPath, (error, channel) => {
      if (error) { socket.destroy(); return; }
      socket.on('error', () => channel.destroy());
      channel.on('error', () => socket.destroy());
      socket.pipe(channel);
      channel.pipe(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); ssh.destroy(); throw new Error('Could not allocate a local streamlocal forwarding port'); }
  const close = () => { signal.removeEventListener('abort', close); server.close(); ssh.destroy(); };
  signal.addEventListener('abort', close, { once: true });
  return { host: '127.0.0.1', port: address.port, close };
}

export async function openDockerConnection(project: Project, resource: DockerResource, secrets: SecretStore, signal: AbortSignal): Promise<{ connection: DockerConnection; close: () => void }> {
  if (resource.transport === 'socket') {
    if (!resource.via) return { connection: { transport: 'socket', socketPath: resource.socketPath, signal }, close: () => undefined };
    const bridge = await streamLocalBridge(project, resource.socketPath, resource.via, secrets, signal);
    return { connection: { transport: 'tcp', scheme: 'http', host: bridge.host, port: bridge.port, signal }, close: bridge.close };
  }
  const forwarded = await openResourceConnection(project, { host: resource.host, port: resource.port, via: resource.via }, secrets, signal);
  return {
    connection: {
      transport: 'tcp', scheme: resource.scheme, host: forwarded.host, port: forwarded.port,
      ...(resource.caCert ? { caCert: resource.caCert } : {}),
      ...(resource.tlsServerName ? { tlsServerName: resource.tlsServerName } : {}),
      signal,
    },
    close: () => forwarded.close(),
  };
}
