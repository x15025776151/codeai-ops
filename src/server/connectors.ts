import { createHash } from 'node:crypto';
import { Client, type ClientChannel } from 'ssh2';
import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { Redis } from 'ioredis';
import { createServer, type Server } from 'node:net';
import type { Project, Resource, ToolInput } from '../shared/contracts.js';
import { guardSelect } from './sqlGuard.js';

export interface SecretStore {
  get(id: string): Promise<string>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
}
type Host = Extract<Resource, { kind: 'ssh' }>;

function openSsh(host: Host, password: string, signal: AbortSignal) {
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
function readCommand(ssh: Client, command: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(new Error('SSH collection timed out or was cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    ssh.exec(command, (err, stream) => {
      if (err) { signal.removeEventListener('abort', abort); reject(err); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (data: Buffer) => {
        const length = Math.min(data.length, 8192 - size);
        if (length > 0) chunks.push(data.subarray(0, length));
        size += length;
        if (size >= 8192) { resolve(`${Buffer.concat(chunks).toString('utf8')}\n[OUTPUT TRUNCATED]`); stream.close(); }
      });
      stream.stderr.resume();
      stream.on('error', reject).on('close', (code: number | null) => {
        signal.removeEventListener('abort', abort);
        if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
        else reject(new Error('Remote read operation failed'));
      });
    });
  });
}
function forward(ssh: Client, target: Resource, signal: AbortSignal) {
  return new Promise<ClientChannel>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(new Error('SSH forwarding timed out or was cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    ssh.forwardOut('127.0.0.1', 0, target.host, target.port, (err, stream) => {
      signal.removeEventListener('abort', abort);
      if (err) reject(err);
      else if (signal.aborted) stream.destroy();
      else resolve(stream);
    });
  });
}
async function localForward(ssh: Client, target: Resource, signal: AbortSignal): Promise<{ server: Server; host: string; port: number }> {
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
export const boundedSelect = (sql: string, views: string[], _dialect: 'mysql' | 'postgresql') => guardSelect(sql, views);
export async function readSshHostFingerprint(host: string, port: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const ssh = new Client();
  let fingerprint = '';
  return await new Promise<string>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      ssh.destroy();
    };
    const abort = () => { finish(); reject(new Error('读取 SSH 主机指纹已取消')); };
    const timer = setTimeout(() => { finish(); reject(new Error('读取 SSH 主机指纹超时')); }, 7000);
    signal.addEventListener('abort', abort, { once: true });
    ssh.once('error', error => {
      if (fingerprint) { finish(); resolve(fingerprint); }
      else { finish(); reject(error); }
    });
    ssh.once('close', () => {
      if (fingerprint) { finish(); resolve(fingerprint); }
      else { finish(); reject(new Error('无法读取 SSH 主机密钥')); }
    });
    ssh.connect({ host, port, username: 'ops-fingerprint-probe', readyTimeout: 5000,
      hostVerifier: (key: Buffer) => {
        fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
        setTimeout(() => ssh.destroy(), 0);
        return true;
      },
    });
  });
}
async function openResourceConnection(project: Project, resource: Exclude<Resource, Host>, secrets: SecretStore, signal: AbortSignal) {
  if (!resource.via) {
    return { host: resource.host, port: resource.port, close: () => undefined };
  }
  const jump = project.resources.find((entry): entry is Host => entry.kind === 'ssh' && entry.id === resource.via);
  if (!jump) throw new Error('所选 SSH 跳板机不存在，请重新选择');
  const ssh = await openSsh(jump, await secrets.get(jump.id), signal);
  try {
    const tunnel = await localForward(ssh, resource, signal);
    return { host: tunnel.host, port: tunnel.port, close: () => { tunnel.server.close(); ssh.destroy(); } };
  } catch (error) {
    ssh.destroy();
    throw error;
  }
}
export async function validateResource(project: Project, resource: Resource, secret: string, secrets: SecretStore, signal: AbortSignal) {
  if (resource.kind === 'ssh') {
    const ssh = new Client();
    const abort = () => ssh.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        ssh.once('error', reject).once('ready', resolve);
        ssh.connect({ host: resource.host, port: resource.port, username: resource.username, password: secret, readyTimeout: 5000,
          hostVerifier: (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}` === resource.fingerprint });
      });
      return { status: 'available', detail: 'SSH 认证和主机指纹验证通过' };
    } finally { signal.removeEventListener('abort', abort); ssh.destroy(); }
  }
  const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
  try {
    if (resource.kind === 'mysql') {
      const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password: secret, database: resource.database, connectTimeout: 5000 });
      try { await db.query('SELECT 1'); }
      finally { db.destroy(); }
    } else if (resource.kind === 'postgresql') {
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password: secret, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 3000 });
      db.on('error', () => undefined);
      try { await db.connect(); await db.query('SELECT 1'); }
      finally { await db.end().catch(() => undefined); }
    } else {
      const redis = new Redis({ host: connection.host, port: connection.port, username: resource.username, password: secret, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
      redis.on('error', () => undefined);
      try { await redis.connect(); await redis.ping(); }
      finally { redis.disconnect(); }
    }
    return { status: 'available', detail: resource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
  } finally { connection.close(); }
}
function hostCommand(host: Host, input: ToolInput) {
  switch (input.operation) {
    case 'host_status': return "LC_ALL=C; export LC_ALL; uptime; free -m; df -hP; df -hP /var/tmp/opsdemo 2>/dev/null || true; if [ -r /proc/loadavg ]; then awk '{print \"loadavg=\"$0}' /proc/loadavg; fi; ps -eo pid,ppid,comm,args,pcpu,pmem --sort=-pcpu 2>/dev/null | head -n 24 || true; for f in /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max; do if [ -r \"$f\" ]; then printf '\\n--- %s ---\\n' \"$f\"; cat \"$f\"; fi; done; if [ -e /var/tmp/opsdemo/opsdemo-fill ]; then stat -c 'file=%n size=%s bytes' /var/tmp/opsdemo/opsdemo-fill 2>/dev/null || ls -l /var/tmp/opsdemo/opsdemo-fill; du -h /var/tmp/opsdemo/opsdemo-fill; fi";
    case 'log_tail': {
      const file = host.logs.find(entry => entry === input.argument);
      if (file) return `test -f '${file}' && tail -c 8192 -- '${file}'`;
      break;
    }
    case 'journal_tail': {
      const unit = host.units.find(entry => entry === input.argument);
      if (unit) return `journalctl --no-pager -n 60 --since '2 hours ago' -u '${unit}'`;
      break;
    }
  }
  throw new Error('Choose a configured host, log path, or systemd unit');
}
export async function collectRemote(project: Project, input: ToolInput, secrets: SecretStore, parent: AbortSignal) {
  const resource = project.resources.find(entry => entry.id === input.resourceId);
  if (!resource) throw new Error('Resource does not belong to this project');
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)]);
  if (resource.kind === 'ssh') {
    const command = hostCommand(resource, input);
    const ssh = await openSsh(resource, await secrets.get(resource.id), signal);
    try { return await readCommand(ssh, command, signal); }
    finally { ssh.destroy(); }
  }
  if (resource.via && !project.resources.some((entry): entry is Host => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
  if (resource.kind === 'redis' ? input.operation !== 'redis_status' : !['database_status', 'sql_select'].includes(input.operation)) throw new Error('Resource does not support this operation');
  const query = resource.kind === 'mysql' || resource.kind === 'postgresql' ? input.operation === 'sql_select' ? boundedSelect(input.argument ?? '', resource.views, resource.kind) : undefined : undefined;
  const password = await secrets.get(resource.id);
  const connection = await openResourceConnection(project, resource, secrets, signal);
  try {
    if (resource.kind === 'mysql') {
      const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
      try {
        await db.query('SET SESSION MAX_EXECUTION_TIME = 3000');
        await db.query('START TRANSACTION READ ONLY');
        const [rows] = await db.query({ sql: query ?? "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Slow_queries','Connections','Aborted_connects','Uptime','Max_used_connections')", timeout: 3500 });
        return rows;
      } finally { db.destroy(); }
    }
    if (resource.kind === 'postgresql') {
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 3000, lock_timeout: 1000, query_timeout: 3500 });
      db.on('error', () => undefined);
      try {
        await db.connect();
        await db.query('BEGIN READ ONLY');
        return (await db.query(query ?? 'SELECT numbackends, xact_commit, xact_rollback, blks_hit, blks_read, deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows;
      } finally { await db.end().catch(() => undefined); }
    }
    const redis = new Redis({ host: connection.host, port: connection.port, username: resource.username, password, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
    redis.on('error', () => undefined);
    try {
      await redis.connect();
      return await Promise.all(['memory', 'clients', 'stats', 'replication'].map(async section => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            redis.info(section),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Redis diagnostic timed out')), 3000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }));
    } finally { redis.disconnect(); }
  } finally { connection.close(); }
}
