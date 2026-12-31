import { describeDockerReadActions, dockerReadActionNames } from '../shared/docker.js';
import { resolveContainerLogPath, validateGrepPattern } from './containerLogScript.js';
import { demuxDockerLogStream, readDockerContainerLogFile } from './dockerExec.js';
import { DockerHttpError, dockerRequest, JSON_LIMIT, TRUNCATED_MARKER, type DockerConnection, type DockerResponse } from './dockerHttp.js';

export { DockerHttpError, JSON_LIMIT } from './dockerHttp.js';
export { demuxDockerLogStream } from './dockerExec.js';
export type { DockerConnection, DockerResponse } from './dockerHttp.js';

const LOG_FETCH_LIMIT = 256 * 1024;
const LOG_OUTPUT_LIMIT = 32 * 1024;
const LIST_LIMIT = 100;
const EVENTS_LIMIT = 80;
const TOP_LIMIT = 50;
const HEALTH_LOG_LIMIT = 5;
const GREP_MATCH_LIMIT = 50;
const CONTAINER_REF = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const asString = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const asNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Bounded read-only GET against the Docker Engine API. Redirects are refused. */
export function dockerGet(conn: DockerConnection, pathSuffix: string, query: Record<string, string> | undefined, maxBytes: number): Promise<DockerResponse> {
  return dockerRequest(conn, { method: 'GET', pathSuffix, ...(query ? { query } : {}), maxBytes });
}

function parseJson(response: DockerResponse, what: string): unknown {
  const text = response.truncated ? response.body.subarray(0, response.body.length - TRUNCATED_MARKER.length).toString('utf8') : response.body.toString('utf8');
  try { return JSON.parse(text); }
  catch { throw new Error(`Docker Engine ${what} 响应不是有效 JSON（可能被截断或不是 Docker Engine API）`); }
}

function parseJsonObject(response: DockerResponse, what: string): Json {
  const parsed = parseJson(response, what);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Docker Engine ${what} 响应格式不正确（期望 JSON 对象）`);
  return parsed as Json;
}

export async function validateDockerEndpoint(conn: DockerConnection): Promise<{ version: string; apiVersion: string }> {
  const json = parseJsonObject(await dockerGet(conn, '/version', undefined, JSON_LIMIT), 'version');
  const version = asString(json.Version);
  const apiVersion = asString(json.ApiVersion);
  if (!version || !apiVersion) throw new Error('响应不是 Docker Engine API（缺少 Version/ApiVersion）');
  return { version, apiVersion };
}

type DockerContainer = {
  id: string;
  name: string;
  names: string[];
  image?: string;
  state: string;
  status: string;
  health?: string;
  exitCode?: number;
  created?: string;
  ports: Array<{ privatePort?: number; publicPort?: number; type?: string; ip?: string }>;
  labels: Record<string, string>;
};

function containerNames(entry: Json): string[] {
  return asArray(entry.Names).map(name => typeof name === 'string' ? name.replace(/^\/+/, '') : '').filter(Boolean);
}

function statusHealth(status: string): string | undefined {
  const match = /\((healthy|unhealthy|health: starting)\)/i.exec(status);
  return match?.[1].toLowerCase();
}

function statusExitCode(status: string): number | undefined {
  const match = /\((\d+)\)/.exec(status);
  return match ? Number(match[1]) : undefined;
}

function describeContainer(entry: unknown): DockerContainer {
  const container = asObject(entry);
  const names = containerNames(container);
  const state = asString(container.State) ?? 'unknown';
  const status = asString(container.Status) ?? '';
  const health = statusHealth(status);
  const exitCode = statusExitCode(status);
  const labels = asObject(container.Labels);
  return {
    id: (asString(container.Id) ?? '').slice(0, 12),
    name: names[0] ?? '(unknown)',
    names,
    image: asString(container.Image),
    state,
    status,
    ...(health ? { health } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    created: typeof container.Created === 'number' ? new Date(container.Created * 1000).toISOString() : undefined,
    ports: asArray(container.Ports).map(raw => {
      const port = asObject(raw);
      return {
        ...(asNumber(port.PrivatePort) !== undefined ? { privatePort: asNumber(port.PrivatePort) } : {}),
        ...(asNumber(port.PublicPort) !== undefined ? { publicPort: asNumber(port.PublicPort) } : {}),
        ...(asString(port.Type) ? { type: asString(port.Type) } : {}),
        ...(asString(port.IP) ? { ip: asString(port.IP) } : {}),
      };
    }),
    labels: Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
  };
}

export function containerAbnormal(container: Pick<DockerContainer, 'state' | 'health' | 'exitCode'>) {
  if (['restarting', 'paused', 'dead', 'removing'].includes(container.state)) return true;
  if (container.health === 'unhealthy') return true;
  if (container.state === 'exited' && container.exitCode !== undefined && container.exitCode !== 0) return true;
  return false;
}

function inScope(container: DockerContainer, scope: readonly string[]) {
  return !scope.length || scope.some(name => container.names.includes(name));
}

function listContainers(conn: DockerConnection): Promise<DockerContainer[]> {
  return dockerGet(conn, '/containers/json', { all: '1' }, JSON_LIMIT).then(response => {
    const parsed = parseJson(response, 'containers');
    if (!Array.isArray(parsed)) throw new Error('Docker Engine containers 响应格式不正确（期望数组）');
    return parsed.map(describeContainer);
  });
}

export async function collectDockerStatus(conn: DockerConnection, scope: readonly string[] = []): Promise<string> {
  const version = parseJsonObject(await dockerGet(conn, '/version', undefined, JSON_LIMIT), 'version');
  const all = await listContainers(conn);
  const list = all.filter(container => inScope(container, scope));
  const count = (predicate: (container: DockerContainer) => boolean) => list.filter(predicate).length;
  const abnormal = list.filter(containerAbnormal);
  return JSON.stringify({
    reachable: true,
    transport: conn.transport,
    serverVersion: asString(version.Version),
    apiVersion: asString(version.ApiVersion),
    os: asString(version.Os),
    arch: asString(version.Arch),
    ...(scope.length ? { containers: scope, totalBeforeScope: all.length } : {}),
    containersTotal: list.length,
    running: count(container => container.state === 'running'),
    paused: count(container => container.state === 'paused'),
    restarting: count(container => container.state === 'restarting'),
    exited: count(container => container.state === 'exited'),
    unhealthy: count(container => container.health === 'unhealthy'),
    abnormal: abnormal.length,
    ...(abnormal.length ? { abnormalContainers: abnormal.slice(0, 20).map(container => `${container.name} (${container.state}${container.health ? `, ${container.health}` : ''})`) } : {}),
  });
}

type ResolvedContainer = { id: string; name: string; inspect: Json };

async function resolveContainer(conn: DockerConnection, ref: string, scope: readonly string[]): Promise<ResolvedContainer> {
  if (!CONTAINER_REF.test(ref)) throw new Error(`Invalid container name "${ref}". Provide a valid Docker container name`);
  let inspect: Json;
  try {
    inspect = parseJsonObject(await dockerGet(conn, `/containers/${encodeURIComponent(ref)}/json`, undefined, JSON_LIMIT), 'container inspect');
  } catch (error) {
    if (error instanceof DockerHttpError && error.status === 404) throw new Error(`容器 "${ref}" 不存在（HTTP 404）`);
    throw error;
  }
  const name = (asString(inspect.Name) ?? ref).replace(/^\/+/, '');
  if (scope.length && !scope.includes(name)) {
    throw new Error(`容器 "${name}" 不在配置的 containers 范围（${scope.join(', ')}）内`);
  }
  const id = asString(inspect.Id);
  if (!id) throw new Error(`Docker Engine container inspect 响应缺少 Id（容器 "${ref}"）`);
  return { id, name, inspect };
}

function tailLimit(text: string, limit: number) {
  return text.length > limit ? { text: text.slice(-limit), truncated: true } : { text, truncated: false };
}

function summarizeEvents(body: string, window: string, scope: readonly string[]) {
  const events = body.split('\n').map(line => line.trim()).filter(Boolean).flatMap(line => {
    try { return [asObject(JSON.parse(line))]; } catch { return []; }
  }).map(event => {
    const actor = asObject(event.Actor);
    const attributes = asObject(actor.Attributes);
    const container = asString(attributes.name);
    return {
      time: typeof event.time === 'number' ? new Date(event.time * 1000).toISOString() : undefined,
      timeNano: asNumber(event.timeNano) ?? 0,
      action: asString(event.Action) ?? asString(event.status) ?? '',
      container,
      id: (asString(actor.ID) ?? '').slice(0, 12),
      ...(asString(attributes.image) ? { image: asString(attributes.image) } : {}),
      ...(asString(attributes.exitCode) ? { exitCode: asString(attributes.exitCode) } : {}),
    };
  }).filter(event => !scope.length || (!!event.container && scope.includes(event.container)))
    .sort((a, b) => b.timeNano - a.timeNano || (b.time ?? '').localeCompare(a.time ?? ''));
  return JSON.stringify({
    window,
    ...(scope.length ? { containers: scope } : {}),
    total: events.length,
    events: events.slice(0, EVENTS_LIMIT).map(({ timeNano: _timeNano, ...event }) => event),
    ...(events.length > EVENTS_LIMIT ? { note: `showing ${EVENTS_LIMIT} of ${events.length} events, newest first` } : {}),
  });
}

function parseWindow(raw: string): { label: string; ms: number } {
  const match = /^(\d{1,3})(m|h)$/.exec(raw);
  if (!match) throw new Error(`events window 格式应为 <数字>m 或 <数字>h（如 30m、1h），收到 "${raw}"`);
  const amount = Number(match[1]);
  const ms = match[2] === 'h' ? amount * 3600_000 : amount * 60_000;
  if (amount < 1 || ms > 24 * 3600_000) throw new Error('events window 必须在 1 分钟到 24 小时之间');
  return { label: raw, ms };
}

function summarizeContainer(inspect: Json, name: string) {
  const state = asObject(inspect.State);
  const config = asObject(inspect.Config);
  const hostConfig = asObject(inspect.HostConfig);
  const health = asObject(state.Health);
  const healthLog = asArray(health.Log).slice(-HEALTH_LOG_LIMIT).map(entry => {
    const item = asObject(entry);
    return {
      start: asString(item.Start),
      exitCode: asNumber(item.ExitCode),
      output: asString(item.Output)?.slice(0, 300),
    };
  });
  const labels = asObject(config.Labels);
  const composeLabels = Object.fromEntries(Object.entries(labels)
    .filter(([key]) => key === 'com.docker.compose.project' || key === 'com.docker.compose.service')
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const restartPolicy = asObject(hostConfig.RestartPolicy);
  const nanoCpus = asNumber(hostConfig.NanoCpus);
  const topLevel = (value: unknown) => {
    const list = asArray(value).filter((item): item is string => typeof item === 'string');
    return list;
  };
  return JSON.stringify({
    name,
    id: (asString(inspect.Id) ?? '').slice(0, 12),
    image: asString(config.Image),
    ...(asString(inspect.Created) ? { created: asString(inspect.Created) } : {}),
    state: {
      status: asString(state.Status),
      running: state.Running === true,
      paused: state.Paused === true,
      restarting: state.Restarting === true,
      oomKilled: state.OOMKilled === true,
      dead: state.Dead === true,
      exitCode: asNumber(state.ExitCode),
      startedAt: asString(state.StartedAt),
      finishedAt: asString(state.FinishedAt),
      ...(asString(health.Status) ? { health: { status: asString(health.Status), failingStreak: asNumber(health.FailingStreak), log: healthLog } } : {}),
    },
    restarts: asNumber(inspect.RestartCount) ?? 0,
    ...(asString(restartPolicy.Name) ? { restartPolicy: { name: asString(restartPolicy.Name), maximumRetryCount: asNumber(restartPolicy.MaximumRetryCount) ?? 0 } } : {}),
    limits: {
      memoryBytes: asNumber(hostConfig.Memory) ?? 0,
      memorySwapBytes: asNumber(hostConfig.MemorySwap) ?? 0,
      cpuLimit: nanoCpus && nanoCpus > 0 ? nanoCpus / 1e9 : undefined,
    },
    ...(topLevel(config.Entrypoint).length ? { entrypoint: topLevel(config.Entrypoint) } : {}),
    ...(topLevel(config.Cmd).length ? { command: topLevel(config.Cmd) } : {}),
    ...(Object.keys(composeLabels).length ? { labels: composeLabels } : {}),
  });
}

function summarizeStats(stats: Json) {
  const cpuStats = asObject(stats.cpu_stats);
  const preCpu = asObject(stats.precpu_stats);
  const cpuUsage = asObject(cpuStats.cpu_usage);
  const preCpuUsage = asObject(preCpu.cpu_usage);
  const onlineCpus = asNumber(cpuStats.online_cpus) ?? asArray(cpuUsage.percpu_usage).length;
  const cpuDelta = (asNumber(cpuUsage.total_usage) ?? 0) - (asNumber(preCpuUsage.total_usage) ?? 0);
  const systemDelta = (asNumber(cpuStats.system_cpu_usage) ?? 0) - (asNumber(preCpu.system_cpu_usage) ?? 0);
  const cpuPercent = systemDelta > 0 && cpuDelta > 0 && onlineCpus > 0 ? (cpuDelta / systemDelta) * onlineCpus * 100 : 0;
  const memory = asObject(stats.memory_stats);
  const memoryUsage = asNumber(memory.usage) ?? 0;
  const memoryLimit = asNumber(memory.limit) ?? 0;
  const networks = asObject(stats.networks);
  let rxBytes = 0;
  let txBytes = 0;
  for (const entry of Object.values(networks)) {
    const item = asObject(entry);
    rxBytes += asNumber(item.rx_bytes) ?? 0;
    txBytes += asNumber(item.tx_bytes) ?? 0;
  }
  const blkio = asArray(asObject(stats.blkio_stats).io_service_bytes_recursive).map(asObject);
  const blockRead = blkio.filter(entry => String(entry.op ?? '').toLowerCase() === 'read').reduce((sum, entry) => sum + (asNumber(entry.value) ?? 0), 0);
  const blockWrite = blkio.filter(entry => String(entry.op ?? '').toLowerCase() === 'write').reduce((sum, entry) => sum + (asNumber(entry.value) ?? 0), 0);
  const round = (value: number) => Number(value.toFixed(2));
  return {
    cpuPercent: round(Math.min(cpuPercent, 100 * Math.max(onlineCpus, 1))),
    onlineCpus,
    memoryUsageBytes: memoryUsage,
    memoryLimitBytes: memoryLimit,
    ...(memoryLimit > 0 ? { memoryPercent: round((memoryUsage / memoryLimit) * 100) } : {}),
    network: { rxBytes, txBytes },
    blockIO: { readBytes: blockRead, writeBytes: blockWrite },
    pids: asNumber(asObject(stats.pids_stats).current) ?? 0,
    note: 'One-shot snapshot; CPU percent is computed from the daemon sample pair and may be inaccurate for very short-lived containers.',
  };
}

/** Dispatches one whitelisted docker_read action. Paths and query parameters are built server-side only. */
export async function readDocker(conn: DockerConnection, argument: string | undefined, scope: readonly string[] = [], logFiles: readonly string[] = []): Promise<string> {
  const tokens = (argument ?? '').trim().split(/\s+/).filter(Boolean);
  const action = tokens[0] ?? '';
  if (!dockerReadActionNames().includes(action)) {
    throw new Error(`Unknown docker action "${action}". Valid docker_read actions: ${describeDockerReadActions()}`);
  }
  const args = tokens.slice(1);
  const noArgs = () => { if (args.length) throw new Error(`docker_read ${action} takes no argument`); };
  switch (action) {
    case 'containers': {
      noArgs();
      const all = await listContainers(conn);
      const list = all.filter(container => inScope(container, scope));
      const sorted = [...list].sort((a, b) => Number(containerAbnormal(b)) - Number(containerAbnormal(a)) || a.name.localeCompare(b.name));
      return JSON.stringify({
        ...(scope.length ? { containers: scope, totalBeforeScope: all.length } : {}),
        total: list.length,
        abnormal: list.filter(containerAbnormal).length,
        containers: sorted.slice(0, LIST_LIMIT).map(({ names: _names, labels, exitCode, created, ...view }) => ({
          ...view,
          created,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(labels['com.docker.compose.project'] ? { composeProject: labels['com.docker.compose.project'] } : {}),
        })),
        ...(list.length > LIST_LIMIT ? { note: `showing ${LIST_LIMIT} of ${list.length} containers, abnormal first` } : {}),
        ...(scope.length && !list.length && all.length
          ? { note: `no containers matched the configured scope; containers present: ${all.slice(0, 20).map(container => container.name).join(', ')}` }
          : {}),
      });
    }
    case 'container': {
      if (args.length !== 1) throw new Error('docker_read container expects exactly one argument: <container>');
      const resolved = await resolveContainer(conn, args[0], scope);
      return summarizeContainer(resolved.inspect, resolved.name);
    }
    case 'logs': {
      if (args.length < 1 || args.length > 2) throw new Error('docker_read logs expects: <container> [lines]');
      const tail = args[1] ?? '200';
      if (!/^\d{1,3}$/.test(tail) || Number(tail) < 1 || Number(tail) > 500) throw new Error('logs lines 必须为 1–500 的整数');
      const resolved = await resolveContainer(conn, args[0], scope);
      const tty = asObject(resolved.inspect.Config).Tty === true;
      const response = await dockerGet(conn, `/containers/${encodeURIComponent(resolved.id)}/logs`, { stdout: '1', stderr: '1', timestamps: '1', tail }, LOG_FETCH_LIMIT);
      const raw = response.truncated ? response.body.subarray(0, response.body.length - TRUNCATED_MARKER.length) : response.body;
      const { stdout, stderr } = demuxDockerLogStream(raw, tty);
      const combined = stderr ? `${stdout}${stdout && !stdout.endsWith('\n') ? '\n' : ''}[STDERR]\n${stderr}` : stdout;
      const limited = tailLimit(combined, LOG_OUTPUT_LIMIT);
      return JSON.stringify({
        container: resolved.name,
        tail: Number(tail),
        tty,
        truncatedBefore: response.truncated || limited.truncated,
        log: limited.text,
      });
    }
    case 'filelogs': {
      if (args.length !== 2) throw new Error('docker_read filelogs expects: <container> <path>');
      if (!logFiles.length) throw new Error('未配置 Docker 日志路径白名单 logFiles，请在环境管理中编辑该 Docker 资源并填写容器内日志路径');
      resolveContainerLogPath(logFiles, args[1]);
      const resolved = await resolveContainer(conn, args[0], scope);
      const result = await readDockerContainerLogFile(conn, { containerId: resolved.id, containerName: resolved.name, path: args[1] }, logFiles);
      if (result.kind === 'files') {
        const isArchive = result.source === 'archive';
        return JSON.stringify({
          kind: isArchive ? 'archive' : 'directory', container: resolved.name, path: args[1], files: result.files,
          note: result.files.length
            ? (isArchive
              ? `"${args[1]}" is an archive containing multiple files; call filelogs again with one of the archive::member paths in files`
              : 'call filelogs again with one of the concrete file paths in files')
            : (isArchive
              ? 'archive contains no regular files'
              : 'no regular files matched; check the logFiles allowlist of the docker resource'),
        });
      }
      return JSON.stringify({ kind: 'log', container: resolved.name, path: args[1], truncated: result.truncated, log: result.text });
    }
    case 'grepfilelogs': {
      if (args.length < 3) throw new Error('docker_read grepfilelogs expects: <container> <path> <pattern...>');
      if (!logFiles.length) throw new Error('未配置 Docker 日志路径白名单 logFiles，请在环境管理中编辑该 Docker 资源并填写容器内日志路径');
      const pattern = validateGrepPattern(args.slice(2).join(' '));
      resolveContainerLogPath(logFiles, args[1]);
      const resolved = await resolveContainer(conn, args[0], scope);
      const result = await readDockerContainerLogFile(conn, { containerId: resolved.id, containerName: resolved.name, path: args[1], mode: 'grep', pattern }, logFiles);
      if (result.kind === 'files') {
        const isArchive = result.source === 'archive';
        return JSON.stringify({
          kind: isArchive ? 'archive' : 'directory', container: resolved.name, path: args[1], files: result.files,
          note: result.files.length
            ? (isArchive
              ? `"${args[1]}" is an archive containing multiple files; call grepfilelogs again with one of the archive::member paths in files`
              : 'call grepfilelogs again with one of the concrete file paths in files')
            : (isArchive
              ? 'archive contains no regular files'
              : 'no regular files matched; check the logFiles allowlist of the docker resource'),
        });
      }
      const matchedLines = result.text ? result.text.split('\n').filter(Boolean).length : 0;
      return JSON.stringify({
        kind: 'grep', container: resolved.name, path: args[1], pattern, matchedLines,
        truncated: result.truncated, log: result.text,
        ...(matchedLines ? {} : { note: 'no matching lines' }),
      });
    }
    case 'greplogs': {
      if (args.length < 2) throw new Error('docker_read greplogs expects: <container> <pattern...>');
      const pattern = validateGrepPattern(args.slice(1).join(' '));
      const resolved = await resolveContainer(conn, args[0], scope);
      const tty = asObject(resolved.inspect.Config).Tty === true;
      const response = await dockerGet(conn, `/containers/${encodeURIComponent(resolved.id)}/logs`, { stdout: '1', stderr: '1', timestamps: '1', tail: '5000' }, LOG_FETCH_LIMIT);
      const raw = response.truncated ? response.body.subarray(0, response.body.length - TRUNCATED_MARKER.length) : response.body;
      const { stdout, stderr } = demuxDockerLogStream(raw, tty);
      const lines = `${stdout}${stderr ? `${stdout && !stdout.endsWith('\n') ? '\n' : ''}${stderr}` : ''}`.split('\n').filter(Boolean);
      const needle = pattern.toLowerCase();
      const matches = lines.filter(line => line.toLowerCase().includes(needle));
      const shown = matches.slice(-GREP_MATCH_LIMIT);
      let log = shown.join('\n');
      let truncated = response.truncated;
      if (log.length > LOG_OUTPUT_LIMIT) { log = log.slice(-LOG_OUTPUT_LIMIT); truncated = true; }
      return JSON.stringify({
        container: resolved.name, pattern, scannedLines: lines.length, totalMatches: matches.length, shown: shown.length,
        truncatedBefore: response.truncated, truncated, log,
      });
    }
    case 'stats': {
      if (args.length !== 1) throw new Error('docker_read stats expects exactly one argument: <container>');
      const resolved = await resolveContainer(conn, args[0], scope);
      const stats = parseJsonObject(await dockerGet(conn, `/containers/${encodeURIComponent(resolved.id)}/stats`, { stream: 'false' }, JSON_LIMIT), 'stats');
      return JSON.stringify({ container: resolved.name, ...summarizeStats(stats) });
    }
    case 'top': {
      if (args.length !== 1) throw new Error('docker_read top expects exactly one argument: <container>');
      const resolved = await resolveContainer(conn, args[0], scope);
      const top = parseJsonObject(await dockerGet(conn, `/containers/${encodeURIComponent(resolved.id)}/top`, undefined, JSON_LIMIT), 'top');
      const titles = asArray(top.Titles).map(title => typeof title === 'string' ? title : String(title));
      const processes = asArray(top.Processes).map(row => (Array.isArray(row) ? row : []).map(cell => typeof cell === 'string' ? cell : String(cell)));
      return JSON.stringify({
        container: resolved.name,
        titles,
        processes: processes.slice(0, TOP_LIMIT),
        ...(processes.length > TOP_LIMIT ? { note: `showing ${TOP_LIMIT} of ${processes.length} processes` } : {}),
      });
    }
    case 'events': {
      if (args.length > 1) throw new Error('docker_read events accepts at most one argument: [window]');
      const window = parseWindow(args[0] ?? '1h');
      const now = Math.floor(Date.now() / 1000);
      const since = Math.floor((Date.now() - window.ms) / 1000);
      const response = await dockerGet(conn, '/events', { since: String(since), until: String(now), filters: JSON.stringify({ type: ['container'] }) }, JSON_LIMIT);
      const text = response.truncated ? response.body.subarray(0, response.body.length - TRUNCATED_MARKER.length).toString('utf8') : response.body.toString('utf8');
      return summarizeEvents(text, window.label, scope);
    }
    case 'images': {
      noArgs();
      const parsed = parseJson(await dockerGet(conn, '/images/json', undefined, JSON_LIMIT), 'images');
      if (!Array.isArray(parsed)) throw new Error('Docker Engine images 响应格式不正确（期望数组）');
      const images = parsed.map(entry => {
        const image = asObject(entry);
        return {
          repoTags: asArray(image.RepoTags).filter((tag): tag is string => typeof tag === 'string'),
          id: (asString(image.Id) ?? '').replace(/^sha256:/, '').slice(0, 12),
          size: asNumber(image.Size),
          created: typeof image.Created === 'number' ? new Date(image.Created * 1000).toISOString() : undefined,
          createdUnix: asNumber(image.Created) ?? 0,
        };
      }).sort((a, b) => b.createdUnix - a.createdUnix);
      return JSON.stringify({
        total: images.length,
        images: images.slice(0, LIST_LIMIT).map(({ createdUnix: _createdUnix, ...image }) => image),
        ...(images.length > LIST_LIMIT ? { note: `showing ${LIST_LIMIT} of ${images.length} images, newest first` } : {}),
      });
    }
    default:
      throw new Error(`Unknown docker action "${action}"`);
  }
}
