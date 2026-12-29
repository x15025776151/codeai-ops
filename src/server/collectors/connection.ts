import { createHash } from 'node:crypto';
import { Client } from 'ssh2';
import { createServer, type Server } from 'node:net';
import { Cluster, Redis } from 'ioredis';
import type { Project, Resource } from '../../shared/contracts.js';
import { currentRunScope, RunScope, type SshLease } from '../runScope.js';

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
/** 在单轮诊断作用域内复用同一 SSH 连接（多 channel），作用域外退回短连接。 */
export async function leaseSsh(host: Host, password: string, signal: AbortSignal): Promise<SshLease> {
  const scope = currentRunScope();
  if (scope) {
    return scope.acquireSsh(RunScope.sshKey(host, password), scopeSignal => openSsh(host, password, scopeSignal), signal);
  }
  const client = await openSsh(host, password, signal);
  return { client, release: () => client.destroy() };
}
export function formatRemoteFailure(code: number | null | undefined, stderr: string) {
  return `Remote command exited ${code ?? 'unknown'}${stderr ? `: ${stderr}` : ''}`;
}
export function readCommand(ssh: Client, command: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const abortMessage = () => signal.reason?.name === 'TimeoutError'
      ? 'SSH collection timed out after 60s. Retry with a lighter recipe (e.g. host_read processes/load instead of docker_stats or journal, or a narrower grep_log pattern).'
      : 'SSH collection was cancelled';
    if (signal.aborted) { reject(new Error(abortMessage())); return; }
    let activeStream: { destroy(): void } | undefined;
    const abort = () => { activeStream?.destroy(); reject(new Error(abortMessage())); };
    signal.addEventListener('abort', abort, { once: true });
    ssh.exec(command, (err, stream) => {
      if (err) { signal.removeEventListener('abort', abort); reject(err); return; }
      if (signal.aborted) { stream.destroy(); return; }
      activeStream = stream;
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
      stream.on('error', (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      }).on('close', (code: number | null) => {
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

type RedisClusterResource = Extract<Extract<Resource, { kind: 'redis' }>, { mode: 'cluster' }>;
type RedisResource = Extract<Resource, { kind: 'redis' }>;

export interface RedisCaller {
  call(command: string, ...args: string[]): Promise<unknown>;
}
export interface RedisNodeCaller extends RedisCaller {
  id: string;
  address: string;
}
export interface RedisSession {
  mode: 'standalone' | 'cluster';
  client: RedisCaller;
  masters: RedisNodeCaller[];
  close(): void;
}

const MAX_CLUSTER_NODES = 64;
const MAX_CLUSTER_STARTUP_NODES = 3;

function redisCaller(client: Redis | Cluster): RedisCaller {
  return { call: (command, ...args) => (client as unknown as RedisCaller).call(command, ...args) };
}

export function parseRedisInfo(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf(':');
    if (separator > 0) result[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
  }
  return result;
}

function clusterRedisOptions(resource: RedisResource, password: string) {
  return {
    username: resource.username, password,
    lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null,
    commandTimeout: 3000, connectTimeout: 5000,
  };
}

function createClusterClient(startupNodes: Array<{ host: string; port: number }>, resource: RedisResource, password: string, natMap?: (key: string) => { host: string; port: number } | null) {
  const cluster = new Cluster(startupNodes, {
    lazyConnect: true, enableOfflineQueue: false, enableReadyCheck: false,
    clusterRetryStrategy: () => null, clusterNodeRetryStrategy: () => null, slotsRefreshTimeout: 5000,
    redisOptions: clusterRedisOptions(resource, password),
    ...(natMap ? { natMap } : {}),
  });
  cluster.on('error', () => undefined);
  return cluster;
}

async function buildClusterSession(cluster: Cluster, closeTunnels: () => void, advertisedByLocal: Map<string, string>): Promise<RedisSession> {
  const nodes = cluster.nodes('master');
  const masters = await Promise.all(nodes.map(async node => {
    const options = node.options as { host?: string; port?: number };
    const localKey = `${options.host ?? ''}:${options.port ?? ''}`;
    const address = advertisedByLocal.get(localKey) ?? localKey;
    const caller = redisCaller(node);
    let id = address;
    try {
      const raw = await caller.call('CLUSTER', 'MYID');
      if (typeof raw === 'string' && raw.trim()) id = raw.trim();
    } catch { /* CLUSTER MYID 仅用于节点标识，受限 ACL 下退回地址 */ }
    return { id, address, call: caller.call };
  }));
  if (!masters.length) {
    cluster.disconnect();
    closeTunnels();
    throw new Error('Redis 集群没有可用的主节点');
  }
  return {
    mode: 'cluster', client: redisCaller(cluster), masters,
    close: () => { cluster.disconnect(); closeTunnels(); },
  };
}

export function parseClusterSlots(raw: unknown, fallbackHost: string) {
  if (!Array.isArray(raw)) throw new Error('Redis 集群返回了无效的 CLUSTER SLOTS 结果');
  const nodes = new Map<string, { host: string; port: number }>();
  for (const range of raw) {
    if (!Array.isArray(range)) continue;
    for (let index = 2; index < range.length; index += 1) {
      const entry = range[index];
      if (!Array.isArray(entry)) continue;
      const host = entry[0] ? String(entry[0]) : fallbackHost;
      const port = Number(entry[1]);
      if (!/^[a-zA-Z0-9._:-]{1,253}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      nodes.set(`${host}:${port}`, { host, port });
    }
  }
  return [...nodes.values()];
}

async function openDirectClusterSession(resource: RedisClusterResource, password: string, signal: AbortSignal): Promise<RedisSession> {
  signal.throwIfAborted();
  const cluster = createClusterClient(resource.seeds, resource, password);
  const stop = () => cluster.disconnect();
  signal.addEventListener('abort', stop, { once: true });
  try {
    await cluster.connect();
    signal.throwIfAborted();
  } catch (error) {
    cluster.disconnect();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
  return buildClusterSession(cluster, () => undefined, new Map());
}

async function openSshClusterSession(project: Project, resource: RedisClusterResource, password: string, secrets: SecretStore, signal: AbortSignal): Promise<RedisSession> {
  const jump = project.resources.find((entry): entry is Host => entry.kind === 'ssh' && entry.id === resource.via);
  if (!jump) throw new Error('所选 SSH 跳板机不存在，请重新选择');
  const lease = await leaseSsh(jump, await secrets.get(jump.id), signal);
  const ssh = lease.client;
  const forwards = new Map<string, { server: Server; host: string; port: number }>();
  let closed = false;
  const closeTunnels = () => {
    if (closed) return;
    closed = true;
    for (const forward of forwards.values()) if (forward.server.listening) forward.server.close();
    lease.release();
  };
  try {
    const ensureForward = async (host: string, port: number) => {
      const key = `${host}:${port}`;
      const existing = forwards.get(key);
      if (existing) return existing;
      const forward = await localForward(ssh, { host, port }, signal);
      forwards.set(key, forward);
      return forward;
    };
    let discovered: Array<{ host: string; port: number }> | undefined;
    let lastError: unknown;
    for (const seed of resource.seeds) {
      try {
        const forward = await ensureForward(seed.host, seed.port);
        const probe = createRedisClient(forward.host, forward.port, { username: resource.username, password, db: 0 });
        try {
          await probe.connect();
          discovered = parseClusterSlots(await probe.call('CLUSTER', 'SLOTS'), seed.host);
          if (!discovered.length) throw new Error('Redis 集群未返回任何节点');
        } finally { probe.disconnect(); }
        break;
      } catch (error) { lastError = error; }
    }
    if (!discovered) throw lastError instanceof Error ? lastError : new Error('无法发现 Redis 集群节点');
    if (discovered.length > MAX_CLUSTER_NODES) throw new Error(`Redis 集群节点数超过上限（${MAX_CLUSTER_NODES}）`);
    const natMapEntries: Record<string, { host: string; port: number }> = {};
    const advertisedByLocal = new Map<string, string>();
    for (const node of discovered) {
      const forward = await ensureForward(node.host, node.port);
      const advertisedKey = `${node.host}:${node.port}`;
      natMapEntries[advertisedKey] = { host: forward.host, port: forward.port };
      advertisedByLocal.set(`${forward.host}:${forward.port}`, advertisedKey);
    }
    const localEndpoints = new Map<string, { host: string; port: number }>();
    for (const forward of forwards.values()) localEndpoints.set(`${forward.host}:${forward.port}`, { host: forward.host, port: forward.port });
    // 拓扑新增的未知节点不做隧道映射，连接会失败并暴露节点地址，避免在 ioredis 回调里抛异常
    const natMap = (key: string) => natMapEntries[key] ?? localEndpoints.get(key) ?? null;
    const startupNodes = discovered.slice(0, MAX_CLUSTER_STARTUP_NODES).map(node => natMapEntries[`${node.host}:${node.port}`]);
    const cluster = createClusterClient(startupNodes, resource, password, natMap);
    try {
      await cluster.connect();
    } catch (error) {
      cluster.disconnect();
      throw error;
    }
    return await buildClusterSession(cluster, closeTunnels, advertisedByLocal);
  } catch (error) {
    closeTunnels();
    throw error;
  }
}

/** 打开单机或集群 Redis 只读会话；调用方负责 close。 */
export async function openRedisSession(project: Project, resource: RedisResource, password: string, secrets: SecretStore, signal: AbortSignal): Promise<RedisSession> {
  if (resource.mode === 'cluster') {
    const clusterResource: RedisClusterResource = resource;
    return clusterResource.via
      ? openSshClusterSession(project, clusterResource, password, secrets, signal)
      : openDirectClusterSession(clusterResource, password, signal);
  }
  const connection = await openResourceConnection(project, resource, secrets, signal);
  const redis = createRedisClient(connection.host, connection.port, { username: resource.username, password, db: resource.db ?? 0 });
  try {
    await redis.connect();
  } catch (error) {
    redis.disconnect();
    connection.close();
    throw error;
  }
  const caller = redisCaller(redis);
  const address = `${resource.host}:${resource.port}`;
  return {
    mode: 'standalone', client: caller, masters: [{ id: 'standalone', address, call: caller.call }],
    close: () => { redis.disconnect(); connection.close(); },
  };
}
export async function localForward(ssh: Client, target: { host: string; port: number }, signal: AbortSignal): Promise<{ server: Server; host: string; port: number }> {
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
  server.once('close', () => signal.removeEventListener('abort', close));
  return { server, host: '127.0.0.1', port: address.port };
}
export async function openResourceConnection(project: Project, resource: { host: string; port: number; via?: string }, secrets: SecretStore, signal: AbortSignal) {
  const via = resource.via;
  if (!via) {
    return { host: resource.host, port: resource.port, close: () => undefined };
  }
  const jump = project.resources.find((entry): entry is Host => entry.kind === 'ssh' && entry.id === via);
  if (!jump) throw new Error('所选 SSH 跳板机不存在，请重新选择');
  const lease = await leaseSsh(jump, await secrets.get(jump.id), signal);
  try {
    const tunnel = await localForward(lease.client, { host: resource.host, port: resource.port }, signal);
    return { host: tunnel.host, port: tunnel.port, close: () => { tunnel.server.close(); lease.release(); } };
  } catch (error) {
    lease.release();
    throw error;
  }
}
