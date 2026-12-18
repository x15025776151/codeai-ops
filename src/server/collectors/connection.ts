import { createHash } from 'node:crypto';
import { Client } from 'ssh2';
import { createServer, type Server } from 'node:net';
import { Redis } from 'ioredis';
import type { Project, Resource } from '../../shared/contracts.js';

export interface SecretStore {
  get(id: string): Promise<string>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
}
export type Host = Extract<Resource, { kind: 'ssh' }>;
export const SSH_COLLECTION_TIMEOUT_MS = 60_000;

export function openSsh(host: Host, password: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const ssh = new Client();
  const stop = () => ssh.destroy();
  signal.addEventListener('abort', stop, { once: true });
  ssh.once('close', () => signal.removeEventListener('abort', stop));
  return new Promise<Client>((resolve, reject) => {
    ssh.on('error', reject).once('close', () => reject(new Error('SSH disconnected'))).once('ready', () => resolve(ssh));
    ssh.connect({ host: host.host, port: host.port, username: host.username, password, readyTimeout: 5000,
      hostVerifier: (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}` === host.fingerprint });
  });
}
export function formatRemoteFailure(code: number | null | undefined, stderr: string) {
  return `Remote command exited ${code ?? 'unknown'}${stderr ? `: ${stderr}` : ''}`;
}
export function readCommand(ssh: Client, command: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(new Error(
      signal.reason?.name === 'TimeoutError'
        ? 'SSH collection timed out after 60s. Retry with a lighter recipe (e.g. host_read processes/load instead of docker_stats or journal, or a narrower grep_log pattern).'
        : 'SSH collection was cancelled'
    ));
    signal.addEventListener('abort', abort, { once: true });
    ssh.exec(command, (err, stream) => {
      if (err) { signal.removeEventListener('abort', abort); reject(err); return; }
      const chunks: Buffer[] = [];
      const errors: Buffer[] = [];
      let size = 0;
      let errSize = 0;
      let truncated = false;
      stream.on('data', (data: Buffer) => {
        const length = Math.min(data.length, 8192 - size);
        if (length > 0) chunks.push(data.subarray(0, length));
        size += length;
        if (data.length > length) truncated = true;
      });
      stream.stderr.on('data', (data: Buffer) => {
        const length = Math.min(data.length, 2048 - errSize);
        if (length > 0) errors.push(data.subarray(0, length));
        errSize += length;
      });
      stream.on('error', reject).on('close', (code: number | null) => {
        signal.removeEventListener('abort', abort);
        const stderr = Buffer.concat(errors).toString('utf8').trim();
        const stdout = `${Buffer.concat(chunks).toString('utf8')}${truncated ? '\n[OUTPUT TRUNCATED]' : ''}`;
        if (code === 0) resolve(stderr ? `${stdout}\n[STDERR]\n${stderr}` : stdout);
        else reject(new Error(formatRemoteFailure(code, stderr)));
      });
    });
  });
}
/** 校验与采集共用的只读 Redis 客户端。 */
export function createRedisClient(host: string, port: number, options: { username?: string; password: string; db: number }) {
  const redis = new Redis({ host, port, username: options.username, password: options.password, db: options.db, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
  redis.on('error', () => undefined);
  return redis;
}
async function localForward(ssh: Client, target: { host: string; port: number }, signal: AbortSignal): Promise<{ server: Server; host: string; port: number }> {
  signal.throwIfAborted();
  const server = createServer(socket => {
    ssh.forwardOut('127.0.0.1', 0, target.host, target.port, (error, channel) => {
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
  if (!address || typeof address === 'string') { server.close(); throw new Error('Could not allocate a local SSH forwarding port'); }
  const close = () => server.close();
  signal.addEventListener('abort', close, { once: true });
  return { server, host: '127.0.0.1', port: address.port };
}
export async function openResourceConnection(project: Project, resource: { host: string; port: number; via?: string }, secrets: SecretStore, signal: AbortSignal) {
  const via = resource.via;
  if (!via) {
    return { host: resource.host, port: resource.port, close: () => undefined };
  }
  const jump = project.resources.find((entry): entry is Host => entry.kind === 'ssh' && entry.id === via);
  if (!jump) throw new Error('所选 SSH 跳板机不存在，请重新选择');
  const ssh = await openSsh(jump, await secrets.get(jump.id), signal);
  try {
    const tunnel = await localForward(ssh, { host: resource.host, port: resource.port }, signal);
    return { host: tunnel.host, port: tunnel.port, close: () => { tunnel.server.close(); ssh.destroy(); } };
  } catch (error) {
    ssh.destroy();
    throw error;
  }
}
