import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { resourceInput, resourceRequest, type Project, type Resource } from '../shared/contracts.js';
import { collectDockerStatus, demuxDockerLogStream, dockerGet, readDocker, validateDockerEndpoint, type DockerConnection } from './dockerClient.js';
import { openDockerConnection } from './dockerConnection.js';
import { dockerCollector } from './collectors/docker.js';
import { validateResource } from './resourceKinds/index.js';
import type { SecretStore } from './connectors.js';
import { saveResource } from './resourceService.js';

type DockerResource = Extract<Resource, { kind: 'docker' }>;

const secrets: SecretStore = { get: async () => '', set: async () => undefined, delete: async () => undefined };

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void, run: (server: Server) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(server); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

function connection(server: Server, overrides: Partial<Extract<DockerConnection, { transport: 'tcp' }>> = {}): DockerConnection {
  const { port } = server.address() as AddressInfo;
  return { transport: 'tcp', scheme: 'http', host: '127.0.0.1', port, signal: AbortSignal.timeout(5000), ...overrides };
}

function frame(type: number, text: string) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

const WEB_ID = 'a'.repeat(64);
const WORKER_ID = 'b'.repeat(64);

const CONTAINERS = [
  { Id: WEB_ID, Names: ['/web-1'], Image: 'app:1', State: 'running', Status: 'Up 2 hours (healthy)', Created: 1700000000, Ports: [{ PrivatePort: 8080, PublicPort: 18080, Type: 'tcp', IP: '0.0.0.0' }], Labels: { 'com.docker.compose.project': 'shop' } },
  { Id: WORKER_ID, Names: ['/worker-1'], Image: 'worker:1', State: 'restarting', Status: 'Restarting (1) 5 seconds ago', Created: 1700000100, Ports: [], Labels: {} },
  { Id: 'c'.repeat(64), Names: ['/init-1'], Image: 'busybox:1', State: 'exited', Status: 'Exited (0) 3 hours ago', Created: 1700000200, Ports: [], Labels: {} },
  { Id: 'd'.repeat(64), Names: ['/db-1'], Image: 'postgres:16', State: 'running', Status: 'Up 1 hour (unhealthy)', Created: 1700000300, Ports: [], Labels: {} },
];

const WEB_INSPECT = {
  Id: WEB_ID, Name: '/web-1', RestartCount: 2, Created: '2024-01-01T00:00:00Z',
  Config: { Image: 'app:1', Tty: false, Env: ['SECRET=top-secret'], Cmd: ['node', 'server.js'], Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web', 'hidden.label': 'value' } },
  State: { Status: 'running', Running: true, Paused: false, Restarting: false, OOMKilled: false, Dead: false, ExitCode: 0, StartedAt: '2024-01-01T00:00:00Z', Health: { Status: 'healthy', FailingStreak: 0, Log: [{ Start: '2024-01-01T00:01:00Z', ExitCode: 0, Output: 'ok' }] } },
  HostConfig: { Memory: 536870912, MemorySwap: 0, NanoCpus: 500000000, RestartPolicy: { Name: 'always', MaximumRetryCount: 0 } },
};
const WORKER_INSPECT = {
  Id: WORKER_ID, Name: '/worker-1', RestartCount: 7,
  Config: { Image: 'worker:1', Tty: true, Env: [] },
  State: { Status: 'restarting', Running: false, Restarting: true, OOMKilled: true, ExitCode: 137 },
  HostConfig: {},
};

const LOGS = Buffer.concat([
  frame(1, '2024-01-01T00:00:00Z hello\n'),
  frame(2, '2024-01-01T00:00:01Z boom\n'),
  frame(1, '2024-01-01T00:00:02Z done\n'),
]);

const STATS = {
  cpu_stats: { cpu_usage: { total_usage: 200_000_000, percpu_usage: [1, 2] }, system_cpu_usage: 2_000_000_000, online_cpus: 2 },
  precpu_stats: { cpu_usage: { total_usage: 100_000_000 }, system_cpu_usage: 1_000_000_000 },
  memory_stats: { usage: 268_435_456, limit: 536_870_912 },
  networks: { eth0: { rx_bytes: 1000, tx_bytes: 2000 }, eth1: { rx_bytes: 500, tx_bytes: 700 } },
  blkio_stats: { io_service_bytes_recursive: [{ op: 'read', value: 4096 }, { op: 'Write', value: 8192 }, { op: 'read', value: 1024 }] },
  pids_stats: { current: 12 },
};

const TOP = { Titles: ['UID', 'PID', 'CMD'], Processes: Array.from({ length: 60 }, (_, index) => [String(index), 'root', 'node server']) };

const EVENTS = [
  { Type: 'container', Action: 'start', Actor: { ID: WEB_ID, Attributes: { name: 'web-1', image: 'app:1' } }, time: 1700000000, timeNano: 1700000000000000000 },
  { Type: 'container', Action: 'die', Actor: { ID: WORKER_ID, Attributes: { name: 'worker-1', exitCode: '1' } }, time: 1700000050, timeNano: 1700000050000000000 },
  { Type: 'container', Action: 'create', Actor: { ID: WEB_ID, Attributes: { name: 'web-1' } }, time: 1700000100, timeNano: 1700000100000000000 },
].map(event => JSON.stringify(event)).join('\n') + '\n';

const IMAGES = [
  { Id: `sha256:${'c'.repeat(64)}`, RepoTags: ['app:1'], Size: 123456, Created: 1700000000 },
  { Id: `sha256:${'d'.repeat(64)}`, RepoTags: ['worker:1'], Size: 5000, Created: 1700001000 },
];

function dockerFixtures(req: IncomingMessage, res: ServerResponse, requests: string[]) {
  requests.push(`${req.method} ${req.url}`);
  const url = new URL(req.url ?? '/', 'http://docker');
  const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (url.pathname === '/version') return json({ Version: '27.1.2', ApiVersion: '1.46', Os: 'linux', Arch: 'amd64' });
  if (url.pathname === '/containers/json') return json(CONTAINERS);
  if (url.pathname === '/images/json') return json(IMAGES);
  if (url.pathname === '/events') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(EVENTS); return; }
  const match = /^\/containers\/([^/]+)\/(json|logs|stats|top)$/.exec(url.pathname);
  if (match) {
    const ref = decodeURIComponent(match[1]);
    const kind = ref === 'web-1' || ref === WEB_ID ? 'web' : ref === 'worker-1' || ref === WORKER_ID ? 'worker' : undefined;
    if (!kind) { json({ message: 'No such container' }, 404); return; }
    const sub = match[2];
    if (sub === 'json') return json(kind === 'web' ? WEB_INSPECT : WORKER_INSPECT);
    if (sub === 'logs') {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
      res.end(kind === 'web' ? LOGS : 'x'.repeat(40_000));
      return;
    }
    if (sub === 'stats') return json(STATS);
    if (sub === 'top') return json(TOP);
  }
  json({ message: 'page not found' }, 404);
}

test('docker resource schema accepts socket/tcp configs and rejects unsafe input', () => {
  const socket = resourceInput.parse({ kind: 'docker', name: 'local', transport: 'socket' });
  assert.equal(socket.kind, 'docker');
  if (socket.kind === 'docker') {
    assert.equal(socket.transport, 'socket');
    if (socket.transport === 'socket') assert.equal(socket.socketPath, '/var/run/docker.sock');
    assert.deepEqual(socket.containers, []);
  }
  const pipe = resourceInput.parse({ kind: 'docker', name: 'win', transport: 'socket', socketPath: '\\\\.\\pipe\\docker_engine' });
  assert.equal(pipe.kind === 'docker' && pipe.transport === 'socket' && pipe.socketPath, '\\\\.\\pipe\\docker_engine');
  const tcp = resourceInput.parse({ kind: 'docker', name: 'remote', transport: 'tcp', host: '10.0.0.5', port: 2375, scheme: 'https', containers: ['web-1', 'db-1'], caCert: '-----BEGIN CERTIFICATE-----\nabc' });
  assert.equal(tcp.kind === 'docker' && tcp.transport === 'tcp' && tcp.scheme, 'https');
  assert.equal(tcp.kind === 'docker' && tcp.containers.join(','), 'web-1,db-1');
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'tcp', host: '127.0.0.1' }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', host: '127.0.0.1' }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', socketPath: 'relative/path' }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', socketPath: '/var/run/../etc/passwd' }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', containers: ['../x'] }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', containers: ['has space'] }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'sock' }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', via: '11111111-1111-4111-8111-111111111111' }));
  const withSsh = resourceInput.parse({ kind: 'docker', name: 'remote', transport: 'socket', ssh: { host: '10.0.0.5', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}` } });
  assert.equal(withSsh.kind === 'docker' && withSsh.ssh?.host, '10.0.0.5');
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', ssh: { host: '10.0.0.5', port: 22, username: 'ops' } }));
  assert.equal(resourceRequest.parse({ config: { kind: 'docker', name: 'local', transport: 'socket' } }).secret, undefined);
});

test('dockerGet validates the endpoint over TCP and rejects non-Docker or redirect responses', async () => {
  await withServer((req, res) => {
    if (req.url === '/version') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ Version: '27.1.2', ApiVersion: '1.46' })); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hello: 'world' }));
  }, async server => {
    const conn = connection(server);
    assert.deepEqual(await validateDockerEndpoint(conn), { version: '27.1.2', apiVersion: '1.46' });
  });
  await withServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ hello: 'world' })); }, async server => {
    await assert.rejects(validateDockerEndpoint(connection(server)), /缺少 Version\/ApiVersion/);
  });
  const requests: string[] = [];
  await withServer((req, res) => { requests.push(`${req.method} ${req.url}`); res.writeHead(302, { location: '/elsewhere' }); res.end(); }, async server => {
    await assert.rejects(dockerGet(connection(server), '/version', undefined, 1024), /重定向/);
    assert.equal(requests.length, 1);
  });
  await withServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"value":"' + 'x'.repeat(200) + '"}'); }, async server => {
    const response = await dockerGet(connection(server), '/version', undefined, 16);
    assert.equal(response.truncated, true);
    assert.match(response.body.toString('utf8'), /OUTPUT TRUNCATED/);
  });
  const methods: string[] = [];
  await withServer((req, res) => { methods.push(req.method ?? ''); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }, async server => {
    await dockerGet(connection(server), '/version', { all: '1' }, 1024);
    assert.deepEqual(methods, ['GET']);
  });
});

test('docker socket transport connects over a Unix socket', async () => {
  const socketPath = `/tmp/ops-docker-test-${process.pid}.sock`;
  await rm(socketPath, { force: true });
  const requests: string[] = [];
  const server = createServer((req, res) => dockerFixtures(req, res, requests));
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  try {
    const resource: DockerResource = { id: 'dock', kind: 'docker', name: 'local', transport: 'socket', socketPath, containers: [], logFiles: [], environment: 'default' };
    const { connection: conn, close } = await openDockerConnection(resource, secrets, AbortSignal.timeout(5000));
    try {
      assert.deepEqual(await validateDockerEndpoint(conn), { version: '27.1.2', apiVersion: '1.46' });
      assert.equal(requests[0], 'GET /version');
    } finally { close(); }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(socketPath, { force: true });
  }
});

test('docker connection uses embedded SSH and rejects an unreachable SSH host', async () => {
  const ssh = { host: '127.0.0.1', port: 1, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}` };
  const socket: DockerResource = { id: 'dock', kind: 'docker', name: 'remote', transport: 'socket', socketPath: '/var/run/docker.sock', ssh, containers: [], logFiles: [], environment: 'default' };
  await assert.rejects(openDockerConnection(socket, secrets, AbortSignal.timeout(5000)));
  const tcp: DockerResource = { id: 'dock2', kind: 'docker', name: 'remote', transport: 'tcp', host: '127.0.0.1', port: 2375, scheme: 'http', ssh, containers: [], logFiles: [], environment: 'default' };
  await assert.rejects(openDockerConnection(tcp, secrets, AbortSignal.timeout(5000)));
});

test('docker resource with embedded SSH requires a credential on save', async () => {
  const project: Project = { id: 'p', name: 'p', repositories: [], resources: [] };
  const ssh = { host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}` };
  const resource: DockerResource = { id: 'dock', kind: 'docker', name: 'remote', transport: 'socket', socketPath: '/var/run/docker.sock', ssh, containers: [], logFiles: [], environment: 'default' };
  await assert.rejects(saveResource(project, resource, undefined, secrets, async () => undefined, async () => ({ status: 'available', detail: 'ok' })), /请填写连接凭据/);
});

test('rejects unknown actions and invalid arguments before any request', async () => {
  const requests: string[] = [];
  await withServer((req, res) => dockerFixtures(req, res, requests), async server => {
    const conn = connection(server);
    await assert.rejects(readDocker(conn, 'exec ls'), /Unknown docker action/);
    await assert.rejects(readDocker(conn, ''), /Unknown docker action/);
    await assert.rejects(readDocker(conn, 'containers extra'), /takes no argument/);
    await assert.rejects(readDocker(conn, 'images extra'), /takes no argument/);
    await assert.rejects(readDocker(conn, 'container ../x'), /Invalid container name/);
    await assert.rejects(readDocker(conn, 'container'), /expects exactly one argument/);
    await assert.rejects(readDocker(conn, 'logs web-1 abc'), /1–500/);
    await assert.rejects(readDocker(conn, 'logs web-1 501'), /1–500/);
    await assert.rejects(readDocker(conn, 'events 2d'), /window/);
    await assert.rejects(readDocker(conn, 'events 25h'), /24 小时|24/);
    await assert.rejects(readDocker(conn, 'events 1h 2h'), /at most one argument/);
    await assert.rejects(readDocker(conn, 'stats'), /expects exactly one argument/);
    await assert.rejects(readDocker(conn, 'top a b'), /expects exactly one argument/);
    assert.equal(requests.length, 0);
  });
});

test('collectDockerStatus summarizes version, container counts and scoped filtering', async () => {
  await withServer((req, res) => dockerFixtures(req, res, []), async server => {
    const conn = connection(server);
    const status = JSON.parse(await collectDockerStatus(conn)) as Record<string, unknown>;
    assert.equal(status.reachable, true);
    assert.equal(status.serverVersion, '27.1.2');
    assert.equal(status.containersTotal, 4);
    assert.equal(status.running, 2);
    assert.equal(status.restarting, 1);
    assert.equal(status.exited, 1);
    assert.equal(status.unhealthy, 1);
    assert.equal(status.abnormal, 2);
    const scoped = JSON.parse(await collectDockerStatus(conn, ['web-1'])) as Record<string, unknown>;
    assert.equal(scoped.containersTotal, 1);
    assert.equal(scoped.totalBeforeScope, 4);
    assert.equal(scoped.abnormal, 0);
  });
});

test('containers action filters by scope and orders abnormal containers first', async () => {
  await withServer((req, res) => dockerFixtures(req, res, []), async server => {
    const conn = connection(server);
    const all = JSON.parse(await readDocker(conn, 'containers')) as { total: number; abnormal: number; containers: Array<{ name: string; health?: string; exitCode?: number }> };
    assert.equal(all.total, 4);
    assert.equal(all.abnormal, 2);
    assert.deepEqual(all.containers.slice(0, 2).map(container => container.name).sort(), ['db-1', 'worker-1']);
    const scoped = JSON.parse(await readDocker(conn, 'containers', ['web-1'])) as { total: number; containers: Array<{ name: string; health?: string }> };
    assert.equal(scoped.total, 1);
    assert.equal(scoped.containers[0].name, 'web-1');
    assert.equal(scoped.containers[0].health, 'healthy');
    const empty = JSON.parse(await readDocker(conn, 'containers', ['ghost-1'])) as { total: number; note: string };
    assert.equal(empty.total, 0);
    assert.match(empty.note, /web-1/);
  });
});

test('container action returns bounded detail without environment variables and enforces scope', async () => {
  const requests: string[] = [];
  await withServer((req, res) => dockerFixtures(req, res, requests), async server => {
    const conn = connection(server);
    const detail = await readDocker(conn, 'container web-1', ['web-1']);
    assert.doesNotMatch(detail, /top-secret/);
    const parsed = JSON.parse(detail) as { name: string; restarts: number; limits: Record<string, unknown>; state: { health: { status: string }; oomKilled: boolean }; labels: Record<string, string>; command: string[] };
    assert.equal(parsed.name, 'web-1');
    assert.equal(parsed.restarts, 2);
    assert.equal(parsed.limits.cpuLimit, 0.5);
    assert.equal(parsed.state.health.status, 'healthy');
    assert.equal(parsed.state.oomKilled, false);
    assert.deepEqual(parsed.labels, { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' });
    assert.deepEqual(parsed.command, ['node', 'server.js']);
    await assert.rejects(readDocker(conn, 'container web-1', ['db-1']), /不在配置的 containers 范围/);
    await assert.rejects(readDocker(conn, 'container ghost'), /不存在/);
    await assert.rejects(readDocker(conn, 'logs web-1', ['db-1']), /不在配置的 containers 范围/);
    await assert.rejects(readDocker(conn, 'stats worker-1', ['web-1']), /不在配置的 containers 范围/);
    await assert.rejects(readDocker(conn, 'top worker-1', ['web-1']), /不在配置的 containers 范围/);
    assert.ok(requests.some(request => request.startsWith('GET /containers/web-1/json')));
  });
});

test('logs action demultiplexes stdout/stderr, supports TTY and tails oversized output', async () => {
  const requests: string[] = [];
  await withServer((req, res) => dockerFixtures(req, res, requests), async server => {
    const conn = connection(server);
    const logs = JSON.parse(await readDocker(conn, 'logs web-1 3')) as { container: string; tail: number; tty: boolean; truncatedBefore: boolean; log: string };
    assert.equal(logs.container, 'web-1');
    assert.equal(logs.tail, 3);
    assert.equal(logs.tty, false);
    assert.equal(logs.truncatedBefore, false);
    assert.match(logs.log, /hello/);
    assert.match(logs.log, /done/);
    assert.match(logs.log, /\[STDERR\]\n2024-01-01T00:00:01Z boom/);
    const logRequest = requests.find(request => request.includes('/logs?'));
    assert.ok(logRequest && logRequest.includes('tail=3') && logRequest.includes('stdout=1') && logRequest.includes('stderr=1') && logRequest.includes('timestamps=1'));
    const tty = JSON.parse(await readDocker(conn, 'logs worker-1')) as { tty: boolean; truncatedBefore: boolean; log: string; tail: number };
    assert.equal(tty.tty, true);
    assert.equal(tty.tail, 200);
    assert.equal(tty.truncatedBefore, true);
    assert.equal(tty.log.length, 32 * 1024);
  });
});

test('demuxDockerLogStream handles TTY text, partial frames and non-frame input', () => {
  assert.deepEqual(demuxDockerLogStream(Buffer.from('plain text'), true), { stdout: 'plain text', stderr: '' });
  const partial = LOGS.subarray(0, LOGS.length - 4);
  const demuxed = demuxDockerLogStream(partial, false);
  assert.match(demuxed.stdout, /hello/);
  assert.match(demuxed.stderr, /boom/);
  assert.doesNotMatch(demuxed.stdout, /done/);
  assert.deepEqual(demuxDockerLogStream(Buffer.from('not-a-frame'), false), { stdout: 'not-a-frame', stderr: '' });
});

test('stats, top, events and images actions return bounded summaries', async () => {
  const requests: string[] = [];
  await withServer((req, res) => dockerFixtures(req, res, requests), async server => {
    const conn = connection(server);
    const stats = JSON.parse(await readDocker(conn, 'stats web-1')) as { cpuPercent: number; memoryPercent: number; network: { rxBytes: number; txBytes: number }; blockIO: { readBytes: number; writeBytes: number }; pids: number };
    assert.equal(stats.cpuPercent, 20);
    assert.equal(stats.memoryPercent, 50);
    assert.deepEqual(stats.network, { rxBytes: 1500, txBytes: 2700 });
    assert.deepEqual(stats.blockIO, { readBytes: 5120, writeBytes: 8192 });
    assert.equal(stats.pids, 12);

    const top = JSON.parse(await readDocker(conn, 'top web-1')) as { titles: string[]; processes: string[][]; note: string };
    assert.deepEqual(top.titles, ['UID', 'PID', 'CMD']);
    assert.equal(top.processes.length, 50);
    assert.match(top.note, /50 of 60/);

    const events = JSON.parse(await readDocker(conn, 'events 30m')) as { window: string; total: number; events: Array<{ action: string; container: string; exitCode?: string }> };
    assert.equal(events.window, '30m');
    assert.equal(events.total, 3);
    assert.equal(events.events[0].action, 'create');
    assert.equal(events.events[1].action, 'die');
    assert.equal(events.events[1].exitCode, '1');
    const eventRequest = requests.find(request => request.startsWith('GET /events?'));
    assert.ok(eventRequest && eventRequest.includes('since=') && eventRequest.includes('until=') && eventRequest.includes('filters='));
    const scoped = JSON.parse(await readDocker(conn, 'events', ['web-1'])) as { total: number; events: Array<{ container: string }> };
    assert.equal(scoped.total, 2);
    assert.ok(scoped.events.every(event => event.container === 'web-1'));

    const images = JSON.parse(await readDocker(conn, 'images')) as { total: number; images: Array<{ id: string; repoTags: string[] }> };
    assert.equal(images.total, 2);
    assert.equal(images.images[0].id, 'dddddddddddd');
    assert.deepEqual(images.images[0].repoTags, ['worker:1']);
  });
});

test('docker resource validates and saves without a credential', async () => {
  await withServer((req, res) => dockerFixtures(req, res, []), async server => {
    const { port } = server.address() as AddressInfo;
    const resource: DockerResource = { id: 'dock', kind: 'docker', name: 'local', transport: 'tcp', host: '127.0.0.1', port, scheme: 'http', containers: [], logFiles: [], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [], resources: [] };
    const validation = await validateResource(project, resource, '', secrets, AbortSignal.timeout(5000));
    assert.equal(validation.status, 'available');
    assert.match(validation.detail, /Docker Engine 27\.1\.2/);
    let persisted = false;
    await saveResource(project, resource, undefined, secrets, async () => { persisted = true; });
    assert.equal(persisted, true);
    assert.equal(project.resources.length, 1);
  });
});

test('docker collector dispatches docker_status and docker_read', async () => {
  await withServer((req, res) => dockerFixtures(req, res, []), async server => {
    const { port } = server.address() as AddressInfo;
    const resource: DockerResource = { id: 'dock', kind: 'docker', name: 'local', transport: 'tcp', host: '127.0.0.1', port, scheme: 'http', containers: ['web-1'], logFiles: [], environment: 'default' };
    const ssh: Resource = { id: 'ssh', kind: 'ssh', name: 'host', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [], resources: [resource, ssh] };
    assert.equal(dockerCollector.supports(resource), true);
    assert.equal(dockerCollector.supports(ssh), false);
    const status = JSON.parse(String(await dockerCollector.collect(project, { operation: 'docker_status', resourceId: resource.id }, secrets, AbortSignal.timeout(5000)))) as { reachable: boolean; containersTotal: number };
    assert.equal(status.reachable, true);
    assert.equal(status.containersTotal, 1);
    const containers = JSON.parse(String(await dockerCollector.collect(project, { operation: 'docker_read', resourceId: resource.id, argument: 'containers' }, secrets, AbortSignal.timeout(5000)))) as { total: number };
    assert.equal(containers.total, 1);
    await assert.rejects(dockerCollector.collect(project, { operation: 'docker_status', resourceId: resource.id, argument: 'x' }, secrets, AbortSignal.timeout(5000)), /takes no argument/);
    await assert.rejects(dockerCollector.collect(project, { operation: 'docker_read', resourceId: ssh.id, argument: 'containers' }, secrets, AbortSignal.timeout(5000)), /does not belong to this project/);
  });
});

test('docker resource schema accepts logFiles and rejects unsafe paths', () => {
  const socket = resourceInput.parse({ kind: 'docker', name: 'local', transport: 'socket' });
  assert.equal(socket.kind === 'docker' && socket.logFiles.length, 0);
  const withFiles = resourceInput.parse({ kind: 'docker', name: 'remote', transport: 'tcp', host: '10.0.0.5', port: 2375, logFiles: ['/root/ascend/log/debug/plog', '/var/log/vllm/*.log'] });
  assert.equal(withFiles.kind === 'docker' && withFiles.logFiles.length, 2);
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', logFiles: ['relative/path'] }));
  assert.throws(() => resourceInput.parse({ kind: 'docker', name: 'bad', transport: 'socket', logFiles: ['/var/log/../etc/passwd'] }));
});

test('filelogs lists directories and tails files through a constrained Docker exec', async () => {
  const execBodies: Array<{ Cmd?: string[] }> = [];
  let mode: 'listing' | 'file' | 'not-running' = 'listing';
  const requests: string[] = [];
  await withServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const url = new URL(req.url ?? '/', 'http://docker');
    const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && url.pathname === '/containers/web-1/json') return json(WEB_INSPECT);
    if (req.method === 'POST' && url.pathname === `/containers/${WEB_ID}/exec`) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { execBodies.push(JSON.parse(body) as { Cmd?: string[] }); json({ Id: 'exec1' }); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/exec/exec1/start') {
      req.resume();
      if (mode === 'not-running') return json({ message: 'Container is paused' }, 409);
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
      const marker = /__OPS_FILES_[a-f0-9]+__/.exec(execBodies.at(-1)?.Cmd?.[2] ?? '')?.[0] ?? '__OPS_FILES__';
      res.end(frame(1, mode === 'listing' ? `${marker}\n/root/ascend/log/debug/plog/plog-1.log\n` : 'y'.repeat(40_000)));
      return;
    }
    json({ message: 'No such container' }, 404);
  }, async server => {
    const conn = connection(server);
    const allow = ['/root/ascend/log/debug/plog'];
    const listing = JSON.parse(await readDocker(conn, 'filelogs web-1 /root/ascend/log/debug/plog', ['web-1'], allow));
    assert.equal(listing.kind, 'directory');
    assert.deepEqual(listing.files, ['/root/ascend/log/debug/plog/plog-1.log']);
    assert.match(listing.note, /call filelogs again/);
    assert.equal(execBodies[0].Cmd?.[0], '/bin/sh');
    assert.equal(execBodies[0].Cmd?.[1], '-c');
    assert.match(execBodies[0].Cmd?.[2] ?? '', /find "\$r" -maxdepth 1/);
    assert.deepEqual(execBodies[0].Cmd?.slice(3, 5), ['sh', '/root/ascend/log/debug/plog']);

    mode = 'file';
    const file = JSON.parse(await readDocker(conn, 'filelogs web-1 /root/ascend/log/debug/plog/plog-1.log', ['web-1'], allow));
    assert.equal(file.kind, 'log');
    assert.equal(file.log.length, 32 * 1024);
    assert.equal(file.truncated, true);
    assert.match(execBodies[1].Cmd?.[2] ?? '', /tail -n 200 -- "\$r" \| tail -c 32768/);

    const before = requests.length;
    await assert.rejects(readDocker(conn, 'filelogs web-1 /etc/passwd', ['web-1'], allow), /Log path not allowed/);
    assert.equal(requests.length, before);
    await assert.rejects(readDocker(conn, 'filelogs web-1 /root/ascend/log/debug/plog/plog-1.log', ['db-1'], allow), /不在配置的 containers 范围/);
    await assert.rejects(readDocker(conn, 'filelogs web-1 /root/ascend/log/debug/plog/plog-1.log', [], []), /未配置 Docker 日志路径白名单/);
    await assert.rejects(readDocker(conn, 'filelogs web-1', ['web-1'], allow), /filelogs expects/);

    mode = 'not-running';
    await assert.rejects(readDocker(conn, 'filelogs web-1 /root/ascend/log/debug/plog/plog-1.log', ['web-1'], allow), /未运行/);
  });
});

test('grepfilelogs greps container log files and rejects invalid patterns before any request', async () => {
  const execBodies: Array<{ Cmd?: string[] }> = [];
  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://docker');
    const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && url.pathname === '/containers/web-1/json') return json(WEB_INSPECT);
    if (req.method === 'POST' && url.pathname === `/containers/${WEB_ID}/exec`) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { execBodies.push(JSON.parse(body) as { Cmd?: string[] }); json({ Id: 'exec1' }); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/exec/exec1/start') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
      res.end(frame(1, '12:ERROR ACL check failed\n45:npu error\n'));
      return;
    }
    json({ message: 'No such container' }, 404);
  }, async server => {
    const conn = connection(server);
    const allow = ['/var/log/vllm/*.log'];
    const out = JSON.parse(await readDocker(conn, 'grepfilelogs web-1 /var/log/vllm/vllm.log ACL failed', ['web-1'], allow));
    assert.equal(out.kind, 'grep');
    assert.equal(out.pattern, 'ACL failed');
    assert.equal(out.matchedLines, 2);
    assert.match(out.log, /ACL check failed/);
    assert.equal(execBodies[0].Cmd?.[5], 'ACL failed');
    assert.match(execBodies[0].Cmd?.[2] ?? '', /grep -F -n -i -m 50 -- "\$2" "\$r"/);
    await assert.rejects(readDocker(conn, 'grepfilelogs web-1 /var/log/vllm/vllm.log bad\u0007pattern', ['web-1'], allow), /control characters/);
    await assert.rejects(readDocker(conn, 'grepfilelogs web-1 /var/log/vllm/vllm.log', ['web-1'], allow), /grepfilelogs expects/);
    assert.equal(execBodies.length, 1);
  });
});

test('filelogs and grepfilelogs handle compressed archives and archive::member paths via exec argv', async () => {
  const execBodies: Array<{ Cmd?: string[] }> = [];
  let mode: 'archive-list' | 'member-grep' = 'archive-list';
  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://docker');
    const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && url.pathname === '/containers/web-1/json') return json(WEB_INSPECT);
    if (req.method === 'POST' && url.pathname === `/containers/${WEB_ID}/exec`) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { execBodies.push(JSON.parse(body) as { Cmd?: string[] }); json({ Id: 'exec-zip' }); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/exec/exec-zip/start') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
      const script = execBodies[execBodies.length - 1]?.Cmd?.[2] ?? '';
      const archiveMarker = /__OPS_ARCHIVE_[a-f0-9]+__/.exec(script)?.[0] ?? '__OPS_ARCHIVE__';
      res.end(frame(1, mode === 'archive-list'
        ? `${archiveMarker}\n/var/log/vllm/bundle.zip::a.log\n/var/log/vllm/bundle.zip::b.log\n`
        : '4:ERROR OOM\n'));
      return;
    }
    json({ message: 'No such container' }, 404);
  }, async server => {
    const conn = connection(server);
    const allow = ['/var/log/vllm'];
    const listing = JSON.parse(await readDocker(conn, 'filelogs web-1 /var/log/vllm/bundle.zip', ['web-1'], allow));
    assert.equal(listing.kind, 'archive');
    assert.deepEqual(listing.files, ['/var/log/vllm/bundle.zip::a.log', '/var/log/vllm/bundle.zip::b.log']);
    assert.match(listing.note, /archive::member/);
    assert.deepEqual(execBodies[0].Cmd?.slice(3), ['sh', '/var/log/vllm/bundle.zip']);

    mode = 'member-grep';
    const grepOut = JSON.parse(await readDocker(conn, 'grepfilelogs web-1 /var/log/vllm/bundle.zip::b.log OOM', ['web-1'], allow));
    assert.equal(grepOut.kind, 'grep');
    assert.equal(grepOut.matchedLines, 1);
    assert.deepEqual(execBodies[1].Cmd?.slice(3), ['sh', '/var/log/vllm/bundle.zip', 'OOM', 'b.log']);

    await assert.rejects(readDocker(conn, 'filelogs web-1 /var/log/vllm/vllm.log::a.log', ['web-1'], allow), /Archive member syntax "::" is only supported/);
    await assert.rejects(readDocker(conn, 'filelogs web-1 /var/log/vllm/bundle.zip::../secret', ['web-1'], allow), /Invalid archive member path/);
  });
});

test('greplogs filters container stdout/stderr and enforces arguments and scope', async () => {
  const requests: string[] = [];
  await withServer((req, res) => dockerFixtures(req, res, requests), async server => {
    const conn = connection(server);
    const out = JSON.parse(await readDocker(conn, 'greplogs web-1 boom'));
    assert.equal(out.container, 'web-1');
    assert.equal(out.pattern, 'boom');
    assert.equal(out.scannedLines, 3);
    assert.equal(out.totalMatches, 1);
    assert.equal(out.shown, 1);
    assert.match(out.log, /boom/);
    const logRequest = requests.find(request => request.includes('/logs?'));
    assert.ok(logRequest && logRequest.includes('tail=5000'));
    await assert.rejects(readDocker(conn, 'greplogs web-1'), /greplogs expects/);
    await assert.rejects(readDocker(conn, 'greplogs worker-1 boom', ['web-1']), /不在配置的 containers 范围/);
  });
});
