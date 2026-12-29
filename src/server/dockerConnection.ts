import { createServer, type Server } from 'node:net';
import type { Client } from 'ssh2';
import type { Resource } from '../shared/contracts.js';
import { leaseSsh, localForward, type Host, type SecretStore } from './collectors/connection.js';
import type { DockerConnection } from './dockerClient.js';

export type DockerResource = Extract<Resource, { kind: 'docker' }>;

/** 内嵌 SSH 连接信息构成的 SSH 主机视图（与 docker 资源共用 id 与密钥）。 */
export function dockerSshHost(resource: DockerResource): Host | undefined {
  if (!resource.ssh) return undefined;
  return {
    id: resource.id, kind: 'ssh', name: resource.name, environment: resource.environment ?? 'default',
    host: resource.ssh.host, port: resource.ssh.port, username: resource.ssh.username, fingerprint: resource.ssh.fingerprint,
    logs: [], units: [],
  };
}

/** Bridges a remote Unix socket exposed by sshd (direct-streamlocal) to a local loopback TCP port. */
async function streamLocalBridge(ssh: Client, socketPath: string, signal: AbortSignal): Promise<{ host: string; port: number; close: () => void }> {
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
  if (!address || typeof address === 'string') { server.close(); throw new Error('Could not allocate a local streamlocal forwarding port'); }
  const close = () => { signal.removeEventListener('abort', close); server.close(); };
  signal.addEventListener('abort', close, { once: true });
  return { host: '127.0.0.1', port: address.port, close };
}

export async function openDockerConnection(resource: DockerResource, secrets: SecretStore, signal: AbortSignal): Promise<{ connection: DockerConnection; close: () => void }> {
  const host = dockerSshHost(resource);
  const lease = host ? await leaseSsh(host, await secrets.get(resource.id), signal) : undefined;
  if (resource.transport === 'socket') {
    if (!lease) return { connection: { transport: 'socket', socketPath: resource.socketPath, signal }, close: () => undefined };
    try {
      const bridge = await streamLocalBridge(lease.client, resource.socketPath, signal);
      return { connection: { transport: 'tcp', scheme: 'http', host: bridge.host, port: bridge.port, signal }, close: () => { bridge.close(); lease.release(); } };
    } catch (error) {
      lease.release();
      throw error;
    }
  }
  if (!lease) return { connection: { transport: 'tcp', scheme: resource.scheme, host: resource.host, port: resource.port, ...(resource.caCert ? { caCert: resource.caCert } : {}), ...(resource.tlsServerName ? { tlsServerName: resource.tlsServerName } : {}), signal }, close: () => undefined };
  try {
    const tunnel = await localForward(lease.client, { host: resource.host, port: resource.port }, signal);
    return {
      connection: {
        transport: 'tcp', scheme: resource.scheme, host: tunnel.host, port: tunnel.port,
        ...(resource.caCert ? { caCert: resource.caCert } : {}),
        ...(resource.tlsServerName ? { tlsServerName: resource.tlsServerName } : {}),
        signal,
      },
      close: () => { tunnel.server.close(); lease.release(); },
    };
  } catch (error) {
    lease.release();
    throw error;
  }
}
