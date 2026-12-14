import { createHash } from 'node:crypto';
import { Client, type ClientChannel } from 'ssh2';
import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { Redis } from 'ioredis';
import { createServer, type Server } from 'node:net';
import { HOST_READ_RECIPES, type Project, type Resource, type ToolInput } from '../shared/contracts.js';
import { databaseSectionSql, PG_SLOW_QUERIES_FALLBACK_SQL, PG_STAT_STATEMENTS_AVAILABLE_SQL } from './dbDiagnostics.js';
import { executeRedisRead, guardRedisReadCommand } from './redisGuard.js';
import { getRuntimeProvider } from './runtimeProviders.js';
import { guardReadOnlySql } from './sqlGuard.js';

export interface SecretStore {
  get(id: string): Promise<string>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
}
type Host = Extract<Resource, { kind: 'ssh' }>;
const GLOB = /[*?]/;
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,199}$/;
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CONCRETE_LOG_PATH = /^\/[A-Za-z0-9_./-]+$/;

export function shellQuote(value: string) {
  if (/[\x00-\x1f'\\]/.test(value)) throw new Error('Invalid argument characters');
  return `'${value}'`;
}
export function globToRegExp(pattern: string) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}
export function logEntryMatches(entry: string, candidate: string) {
  if (GLOB.test(entry)) return globToRegExp(entry).test(candidate);
  return candidate === entry || candidate.startsWith(entry.endsWith('/') ? entry : `${entry}/`);
}
export function logStaticRoot(entry: string) {
  if (!GLOB.test(entry)) return entry.replace(/\/+$/, '') || '/';
  const index = entry.search(GLOB);
  const slash = entry.lastIndexOf('/', index);
  return entry.slice(0, slash) || '/';
}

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
export function formatRemoteFailure(code: number | null | undefined, stderr: string) {
  return `Remote command exited ${code ?? 'unknown'}${stderr ? `: ${stderr}` : ''}`;
}
function readCommand(ssh: Client, command: string, signal: AbortSignal) {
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
export async function openResourceConnection(project: Project, resource: Exclude<Resource, Host>, secrets: SecretStore, signal: AbortSignal) {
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
  if (resource.kind === 'runtime') {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
    try {
      await getRuntimeProvider(resource.provider).validate({ resource, host: connection.host, port: connection.port, ...(resource.auth === 'none' ? {} : { secret }), signal: signalWithTimeout });
      return { status: 'available', detail: '运行时诊断端点验证通过' };
    } finally { connection.close(); }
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
      const redis = new Redis({ host: connection.host, port: connection.port, username: resource.username, password: secret, db: resource.db ?? 0, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
      redis.on('error', () => undefined);
      try { await redis.connect(); await redis.ping(); }
      finally { redis.disconnect(); }
    }
    return { status: 'available', detail: resource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
  } finally { connection.close(); }
}
function requireUnit(value: string) {
  if (!UNIT_NAME.test(value)) throw new Error(`Invalid systemd unit: ${value}`);
  return value;
}
function requireContainer(value: string) {
  if (!CONTAINER_NAME.test(value)) throw new Error(`Invalid container name: ${value}`);
  return value;
}
function requireLogEntry(host: Host, candidate: string) {
  if (!candidate.startsWith('/') || !CONCRETE_LOG_PATH.test(candidate) || candidate.split('/').includes('..')) throw new Error(`Invalid log path: ${candidate}`);
  const entry = host.logs.find(entry => logEntryMatches(entry, candidate));
  if (!entry) throw new Error(`Log path not allowed. Configured log entries: ${host.logs.join(', ') || '(none)'}. Use host_read list_logs to discover files.`);
  return entry;
}
const LOG_NOT_REGULAR_FILE_HINT = '. Use host_read list_logs to see configured log files that exist, then retry with a concrete existing file path';
function logFilePrelude(entry: string, candidate: string) {
  const file = shellQuote(candidate);
  if (!GLOB.test(entry) && entry === candidate) {
    return `f=${file}; [ -f "$f" ] || { echo "not a regular file: $f${LOG_NOT_REGULAR_FILE_HINT}" >&2; exit 3; }; r="$f"; `;
  }
  const root = logStaticRoot(entry);
  const guard = root === '/'
    ? 'case "$r" in /*) ;; *) echo "log path outside configured root /" >&2; exit 4;; esac'
    : `case "$r" in ${shellQuote(root)}|${shellQuote(root)}/*) ;; *) echo "log path outside configured root ${root}" >&2; exit 4;; esac`;
  return `f=${file}; r=$(readlink -f -- "$f" 2>/dev/null || printf '%s' "$f"); ${guard}; [ -f "$r" ] || { echo "not a regular file: $f${LOG_NOT_REGULAR_FILE_HINT}" >&2; exit 3; }; `;
}
function tailCommand(entry: string, candidate: string) {
  return `${logFilePrelude(entry, candidate)}tail -c 8192 -- "$r"`;
}
function grepCommand(entry: string, candidate: string, pattern: string) {
  return `${logFilePrelude(entry, candidate)}LC_ALL=C grep -F -n -i -m 50 -- ${shellQuote(pattern)} "$r"; c=$?; [ "$c" -le 1 ] || exit "$c"`;
}
function listLogsCommand(host: Host) {
  if (!host.logs.length) return "echo 'No log entries configured' >&2; exit 3";
  const parts = host.logs.map(entry => {
    if (GLOB.test(entry)) {
      if (!/^\/[A-Za-z0-9_./*?-]+$/.test(entry)) throw new Error(`Invalid log glob: ${entry}`);
      return `for f in ${entry}; do [ -f "$f" ] && printf '%s\\n' "$f"; done`;
    }
    const quoted = shellQuote(entry);
    return `if [ -d ${quoted} ]; then find ${quoted} -maxdepth 1 -type f -print 2>/dev/null; elif [ -f ${quoted} ]; then printf '%s\\n' ${quoted}; fi`;
  });
  return `{ ${parts.join('; ')}; } 2>/dev/null | sort -u | head -n 80`;
}
function httpProbe(target: string) {
  const match = /^(\d{1,5})(\/[A-Za-z0-9_./?=&%-]*)?$/.exec(target);
  if (!match) throw new Error('http_probe expects <port>[/path]');
  const port = Number(match[1]);
  if (port < 1 || port > 65535) throw new Error(`Invalid port: ${match[1]}`);
  const path = match[2] ?? '/';
  if (path.split('/').includes('..')) throw new Error('http_probe path must not contain ..');
  return `curl -sS -m 5 -i -- ${shellQuote(`http://127.0.0.1:${port}${path}`)}`;
}
function hostReadCommand(host: Host, argument: string) {
  const tokens = argument.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error(`host_read requires a recipe. Recipes: ${HOST_READ_RECIPES.join(', ')}`);
  const [recipe, ...rest] = tokens;
  const target = rest.join(' ');
  const noTarget = () => { if (target) throw new Error(`host_read ${recipe} takes no target`); };
  switch (recipe) {
    case 'processes': noTarget(); return 'LC_ALL=C; export LC_ALL; ps -eo pid,ppid,user,comm,args,pcpu,pmem --sort=-pcpu 2>/dev/null | head -n 40';
    case 'sockets': noTarget(); return 'LC_ALL=C ss -lntup 2>/dev/null || LC_ALL=C netstat -lntup 2>/dev/null';
    case 'disk': noTarget(); return 'df -hP; echo; df -iP';
    case 'memory': noTarget(); return 'free -m; echo; head -n 30 /proc/meminfo';
    case 'load': noTarget(); return 'uptime; cat /proc/loadavg';
    case 'sysinfo': noTarget(); return 'uname -a; date -Is; hostname; nproc';
    case 'systemd_status': return `systemctl status --no-pager -l ${shellQuote(requireUnit(target))}`;
    case 'journal': return `journalctl --no-pager -n 80 --since '2 hours ago' -u ${shellQuote(requireUnit(target))}`;
    case 'docker_ps': noTarget(); return 'docker ps --no-trunc';
    case 'docker_stats': noTarget(); return 'docker stats --no-stream';
    case 'docker_logs': return `docker logs --tail 80 --timestamps ${shellQuote(requireContainer(target))}`;
    case 'http_probe': return httpProbe(target);
    case 'list_logs': noTarget(); return listLogsCommand(host);
    case 'tail_log': return tailCommand(requireLogEntry(host, target), target);
    case 'grep_log': {
      const [file, ...patternParts] = rest;
      const pattern = patternParts.join(' ');
      if (!file || !pattern) throw new Error('grep_log expects "<path> <pattern>"');
      return grepCommand(requireLogEntry(host, file), file, pattern);
    }
    default: throw new Error(`Unknown host_read recipe "${recipe}". Recipes: ${HOST_READ_RECIPES.join(', ')}`);
  }
}
export function hostCommand(host: Host, input: ToolInput) {
  switch (input.operation) {
    case 'host_status': return "LC_ALL=C; export LC_ALL; uptime; free -m; df -hP; df -hP /var/tmp/opsdemo 2>/dev/null || true; if [ -r /proc/loadavg ]; then awk '{print \"loadavg=\"$0}' /proc/loadavg; fi; ps -eo pid,ppid,comm,args,pcpu,pmem --sort=-pcpu 2>/dev/null | head -n 24 || true; for f in /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max; do if [ -r \"$f\" ]; then printf '\\n--- %s ---\\n' \"$f\"; cat \"$f\"; fi; done; if [ -e /var/tmp/opsdemo/opsdemo-fill ]; then stat -c 'file=%n size=%s bytes' /var/tmp/opsdemo/opsdemo-fill 2>/dev/null || ls -l /var/tmp/opsdemo/opsdemo-fill; du -h /var/tmp/opsdemo/opsdemo-fill; fi";
    case 'log_tail': return tailCommand(requireLogEntry(host, input.argument ?? ''), input.argument ?? '');
    case 'journal_tail': {
      const unit = host.units.find(entry => entry === input.argument);
      if (!unit) throw new Error(`Systemd unit not configured. Configured units: ${host.units.join(', ') || '(none)'}`);
      return `journalctl --no-pager -n 60 --since '2 hours ago' -u ${shellQuote(unit)}`;
    }
    case 'host_read': return hostReadCommand(host, input.argument ?? '');
    default: throw new Error(`Operation ${input.operation} is not supported on SSH hosts`);
  }
}
const MAX_ROWS = 500;
function boundRows(rows: unknown) {
  return Array.isArray(rows) ? rows.slice(0, MAX_ROWS) : rows;
}
export async function collectRemote(project: Project, input: ToolInput, secrets: SecretStore, parent: AbortSignal) {
  const resource = project.resources.find(entry => entry.id === input.resourceId);
  if (!resource) throw new Error('Resource does not belong to this project');
  const signal = AbortSignal.any([parent, AbortSignal.timeout(60_000)]);
  if (resource.kind === 'ssh') {
    const command = hostCommand(resource, input);
    const ssh = await openSsh(resource, await secrets.get(resource.id), signal);
    try { return await readCommand(ssh, command, signal); }
    finally { ssh.destroy(); }
  }
  if (resource.kind === 'runtime') {
    if (input.operation !== 'runtime_status' && input.operation !== 'runtime_read') throw new Error('Runtime resources support runtime_status and runtime_read only');
    if (input.operation === 'runtime_status' && input.argument) throw new Error('runtime_status takes no argument');
    const connection = await openResourceConnection(project, resource, secrets, signal);
    try {
      const ctx = { resource, host: connection.host, port: connection.port, signal, ...(resource.auth === 'none' ? {} : { secret: await secrets.get(resource.id) }) };
      const provider = getRuntimeProvider(resource.provider);
      return input.operation === 'runtime_status' ? await provider.status(ctx) : await provider.read(ctx, input.argument ?? '');
    } finally { connection.close(); }
  }
  if (resource.via && !project.resources.some((entry): entry is Host => entry.kind === 'ssh' && entry.id === resource.via)) throw new Error('Configure a valid SSH resource in this project');
  const allowed = resource.kind === 'redis' ? ['redis_status', 'redis_read'] : ['database_status', 'database_read', 'sql_query'];
  if (!allowed.includes(input.operation)) throw new Error('Resource does not support this operation');
  const dialect = resource.kind === 'mysql' ? 'mysql' : resource.kind === 'postgresql' ? 'postgresql' : undefined;
  let query: string | undefined;
  let section: string | undefined;
  if (dialect && input.operation === 'sql_query') query = guardReadOnlySql(input.argument ?? '', dialect);
  if (dialect && input.operation === 'database_read') {
    section = input.argument;
    query = databaseSectionSql(section, dialect);
  }
  const redisPlan = resource.kind === 'redis' && input.operation === 'redis_read' ? guardRedisReadCommand(input.argument ?? '') : undefined;
  const password = await secrets.get(resource.id);
  const connection = await openResourceConnection(project, resource, secrets, signal);
  try {
    if (resource.kind === 'mysql') {
      const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
      try {
        await db.query('SET SESSION MAX_EXECUTION_TIME = 15000');
        await db.query(`SET SESSION sql_select_limit = ${MAX_ROWS}`);
        await db.query('START TRANSACTION READ ONLY');
        const [rows] = await db.query({ sql: query ?? "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Slow_queries','Connections','Aborted_connects','Uptime','Max_used_connections')", timeout: 16000 });
        return boundRows(rows);
      } finally { db.destroy(); }
    }
    if (resource.kind === 'postgresql') {
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 15000, lock_timeout: 1000, query_timeout: 16000 });
      db.on('error', () => undefined);
      try {
        await db.connect();
        await db.query('BEGIN READ ONLY');
        let sql = query ?? 'SELECT numbackends, xact_commit, xact_rollback, blks_hit, blks_read, deadlocks FROM pg_stat_database WHERE datname = current_database()';
        if (section === 'slow_queries') {
          const available = await db.query(PG_STAT_STATEMENTS_AVAILABLE_SQL);
          if (available.rows[0]?.available !== true) sql = PG_SLOW_QUERIES_FALLBACK_SQL;
        }
        return boundRows((await db.query(sql)).rows);
      } finally { await db.end().catch(() => undefined); }
    }
    const redis = new Redis({ host: connection.host, port: connection.port, username: resource.username, password, db: resource.db ?? 0, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
    redis.on('error', () => undefined);
    try {
      await redis.connect();
      if (redisPlan) return await executeRedisRead(redis, redisPlan);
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
