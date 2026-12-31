import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { resourceInput, resourceRequest, type Project, type Resource } from '../shared/contracts.js';
import { findRemoteCollector } from './collectors/index.js';
import { kubernetesCollector } from './collectors/kubernetes.js';
import { k8sGet, readKubernetes, validateKubernetesEndpoint, type K8sConnection } from './kubernetesClient.js';

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void, run: (server: Server) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(server); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

function connection(server: Server, overrides: Partial<K8sConnection> = {}): K8sConnection {
  const { port } = server.address() as AddressInfo;
  return {
    scheme: 'http', host: '127.0.0.1', port, basePath: '', namespace: 'shop',
    token: 'test-token', signal: AbortSignal.timeout(5000), ...overrides,
  };
}

const PODS = {
  pods: [
    { objectMeta: { name: 'web-0' }, status: 'Running', restarts: 0, nodeName: 'node-1', containerImages: ['app:1'], podStatus: { status: 'Running' } },
    {
      objectMeta: { name: 'web-1' }, status: 'Running', restarts: 5, nodeName: 'node-2', containerImages: ['app:1'], podStatus: { status: 'Running' },
      containerStatuses: [{ name: 'app', ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }],
    },
  ],
  errors: [],
};

test('kubernetes resource schema accepts dashboard config and rejects unsafe input', () => {
  const parsed = resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, namespace: 'shop' });
  assert.equal(parsed.kind, 'kubernetes');
  if (parsed.kind === 'kubernetes') {
    assert.equal(parsed.scheme, 'https');
    assert.equal(parsed.basePath, '');
    assert.deepEqual(parsed.workloads, []);
    assert.equal(parsed.api, 'dashboard');
    assert.deepEqual(parsed.logFiles, []);
  }
  const apiserver = resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 6443, api: 'apiserver', logFiles: ['/var/log/app/app.log', '/var/log/app/*.log', '/var/log/app'] });
  assert.equal(apiserver.kind === 'kubernetes' && apiserver.api, 'apiserver');
  assert.equal(apiserver.kind === 'kubernetes' && apiserver.logFiles.length, 3);
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 6443, api: 'kubectl' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 6443, logFiles: ['relative/path'] }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 6443, logFiles: ['/var/log/../etc/passwd'] }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, namespace: 'Bad_Name' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, basePath: '/../x' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, username: 'ops' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, workloads: ['Bad_Name'] }));
  const scoped = resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, workloads: ['web', 'checkout-api'] });
  assert.equal(scoped.kind === 'kubernetes' && scoped.workloads.join(','), 'web,checkout-api');
  const withPath = resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, basePath: '/dashboard', caCert: '-----BEGIN CERTIFICATE-----\nabc' });
  assert.equal(withPath.kind === 'kubernetes' && withPath.basePath, '/dashboard');
});

test('resource request accepts long Kubernetes tokens', () => {
  const parsed = resourceRequest.parse({ config: { kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 6443, api: 'apiserver' }, secret: 'x'.repeat(4000) });
  assert.equal(parsed.secret?.length, 4000);
});

test('rejects unknown actions and invalid arguments before any request', async () => {
  let requested = false;
  await withServer((_req, res) => { requested = true; res.end('{}'); }, async server => {
    const conn = connection(server);
    await assert.rejects(readKubernetes(conn, 'exec ls', 'shop'), /Unknown k8s action/);
    await assert.rejects(readKubernetes(conn, '', 'shop'), /Unknown k8s action/);
    await assert.rejects(readKubernetes(conn, 'pods extra', 'shop'), /takes no argument/);
    await assert.rejects(readKubernetes(conn, 'pod ../x', 'shop'), /Invalid pod name/);
    await assert.rejects(readKubernetes(conn, 'logs web-0 app previous extra', 'shop'), /logs expects/);
    await assert.rejects(readKubernetes(conn, 'logs web-0 app stale', 'shop'), /literal "previous"/);
    await assert.rejects(readKubernetes(conn, 'namespaces shop', 'shop'), /takes no argument/);
  });
  assert.equal(requested, false);
});

test('k8s_read pods sends the bearer token and lists abnormal pods first', async () => {
  const seen: string[] = [];
  await withServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(PODS));
  }, async server => {
    const output = JSON.parse(await readKubernetes(connection(server), 'pods', 'shop'));
    assert.deepEqual(seen, ['GET /api/v1/namespace/shop/pod Bearer test-token']);
    assert.equal(output.total, 2);
    assert.equal(output.abnormal, 1);
    assert.equal(output.pods[0].name, 'web-1');
    assert.equal(output.pods[0].waiting, 'CrashLoopBackOff');
    assert.equal(output.pods[0].lastTerminated, 'OOMKilled');
    assert.equal(output.pods[0].lastExitCode, 137);
    assert.equal(output.pods[0].ready, '0/1');
    assert.equal(output.pods[1].name, 'web-0');
    assert.equal(output.pods[0].abnormal, undefined);
  });
});

test('k8s_read logs builds the whitelisted query and keeps only the tail', async () => {
  const seen: string[] = [];
  await withServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization ?? '-'}`);
    res.setHeader('Content-Type', 'text/plain');
    res.end(req.url?.includes('big-0') ? 'x'.repeat(40_000) : 'line1\nline2\n');
  }, async server => {
    const conn = connection(server);
    const logs = JSON.parse(await readKubernetes(conn, 'logs web-0 app previous', 'shop'));
    assert.equal(seen[0], '/api/v1/namespace/shop/pod/web-0/log?tailLines=200&container=app&previous=true Bearer test-token');
    assert.equal(logs.log, 'line1\nline2\n');
    assert.equal(logs.truncatedBefore, false);
    assert.equal(logs.container, 'app');
    assert.equal(logs.previous, true);

    const big = JSON.parse(await readKubernetes(conn, 'logs big-0', 'shop'));
    assert.equal(big.truncatedBefore, true);
    assert.equal(big.log.length, 32 * 1024);
  });
});

test('k8s_read events filters by pod and lists warnings first', async () => {
  const events = {
    events: [
      { objectMeta: { name: 'web-0.aaa' }, type: 'Normal', reason: 'Scheduled', message: 'ok', count: 1, lastSeen: '2026-01-01T10:00:00Z', involvedObject: { name: 'web-0' } },
      { objectMeta: { name: 'web-0.bbb' }, type: 'Warning', reason: 'BackOff', message: 'restart back-off', count: 4, lastSeen: '2026-01-01T09:00:00Z', involvedObject: { name: 'web-0' } },
      { objectMeta: { name: 'web-1.ccc' }, type: 'Warning', reason: 'Failed', message: 'schedule failed', count: 1, lastSeen: '2026-01-01T11:00:00Z', involvedObject: { name: 'web-1' } },
    ],
  };
  await withServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(events)); }, async server => {
    const conn = connection(server);
    const filtered = JSON.parse(await readKubernetes(conn, 'events web-0', 'shop'));
    assert.equal(filtered.total, 2);
    assert.equal(filtered.warnings, 1);
    assert.equal(filtered.pod, 'web-0');
    assert.equal(filtered.events[0].type, 'Warning');
    assert.equal(filtered.events[0].reason, 'BackOff');
    const all = JSON.parse(await readKubernetes(conn, 'events', 'shop'));
    assert.equal(all.total, 3);
    assert.equal(all.events[0].type, 'Warning');
  });
});

test('maps dashboard failures to readable errors and refuses redirects', async () => {
  await withServer((req, res) => {
    if (req.url === '/redirect') { res.statusCode = 302; res.setHeader('Location', 'http://example.com/steal'); res.end(); return; }
    if (req.url === '/login') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end('<html>login</html>'); return; }
    if (req.url === '/api/v1/namespace/shop/pod') { res.statusCode = 401; res.end('unauthorized'); return; }
    if (req.url === '/api/v1/namespace/shop/deployment') { res.statusCode = 403; res.end('forbidden'); return; }
    res.statusCode = 404; res.end('missing');
  }, async server => {
    const conn = connection(server);
    await assert.rejects(k8sGet(conn, '/redirect', undefined, 1024), /重定向/);
    await assert.rejects(k8sGet(conn, '/login', undefined, 1024), /登录页 HTML/);
    await assert.rejects(readKubernetes(conn, 'pods', 'shop'), /401：Token 无效或已过期/);
    await assert.rejects(readKubernetes(conn, 'deployments', 'shop'), /RBAC 权限不足/);
    await assert.rejects(readKubernetes(conn, 'pod web-0', 'shop'), /HTTP 404/);
    await assert.rejects(readKubernetes(conn, 'metrics', 'shop'), /metrics 不可用（HTTP 404）/);
  });
});

test('validates the dashboard endpoint via the namespace list', async () => {
  await withServer((req, res) => {
    if (req.headers.authorization !== 'Bearer good-token') { res.statusCode = 401; res.end('unauthorized'); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ namespaces: [{ objectMeta: { name: 'default' } }, { objectMeta: { name: 'shop' } }], errors: [] }));
  }, async server => {
    await validateKubernetesEndpoint(connection(server, { token: 'good-token' }));
    await assert.rejects(validateKubernetesEndpoint(connection(server, { token: 'bad-token' })), /401/);
  });
  await withServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ hello: 'world' })); }, async server => {
    await assert.rejects(validateKubernetesEndpoint(connection(server)), /缺少 namespaces 列表/);
  });
});

test('k8s_status counts namespaces and abnormal pods through the collector secret store', async () => {
  await withServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/namespace') res.end(JSON.stringify({ namespaces: [{ objectMeta: { name: 'default' } }, { objectMeta: { name: 'shop' } }] }));
    else if (req.url === '/api/v1/namespace/shop/pod') res.end(JSON.stringify(PODS));
    else { res.statusCode = 404; res.end('{}'); }
  }, async server => {
    const { port } = server.address() as AddressInfo;
    const resource: Resource = { id: 'k8s', kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port, api: 'dashboard', scheme: 'http', basePath: '', namespace: 'shop', workloads: [], logFiles: [], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [{ id: 'r', name: 'r', path: '/repo' }], resources: [resource] };
    assert.equal(findRemoteCollector(resource, 'k8s_read')?.id, 'kubernetes');
    const secrets = { get: async (id: string) => id === 'k8s' ? 'test-token' : '', set: async () => undefined, delete: async () => undefined };
    const status = JSON.parse(String(await kubernetesCollector.collect(project, { operation: 'k8s_status', resourceId: 'k8s' }, secrets, AbortSignal.timeout(5000))));
    assert.equal(status.reachable, true);
    assert.equal(status.namespace, 'shop');
    assert.equal(status.namespacesCount, 2);
    assert.deepEqual(status.pods, { total: 2, abnormal: 1 });
  });
});

test('k8s_read summarizes pod detail, deployments, nodes and metrics', async () => {
  await withServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/namespace/shop/pod/web-1') res.end(JSON.stringify({
      objectMeta: { name: 'web-1', namespace: 'shop', labels: { app: 'web' } },
      spec: { nodeName: 'node-2', containers: [{ name: 'app', image: 'app:1', resources: { limits: { memory: '256Mi' } } }] },
      status: {
        phase: 'Running', podIP: '10.0.0.5',
        conditions: [{ type: 'Ready', status: 'False', reason: 'ContainersNotReady' }],
        containerStatuses: [{ name: 'app', image: 'app:1', ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }],
      },
    }));
    else if (req.url === '/api/v1/namespace/shop/deployment') res.end(JSON.stringify({ deployments: [{ objectMeta: { name: 'web' }, replicas: 3, ready: 1, containerImages: ['app:1'], conditions: [{ type: 'Available', status: 'True' }] }] }));
    else if (req.url === '/api/v1/node') res.end(JSON.stringify({
      nodes: [
        { objectMeta: { name: 'node-1' }, ready: true },
        { objectMeta: { name: 'node-2' }, ready: false, conditions: [{ type: 'Ready', status: 'False' }, { type: 'MemoryPressure', status: 'True' }] },
      ],
    }));
    else if (req.url === '/api/v1/metrics/namespace/shop/web-1') res.end(JSON.stringify({ cpu: '10m', memory: '64Mi' }));
    else if (req.url === '/api/v1/metrics/namespace/shop/pod') res.end(JSON.stringify({ pods: [{ objectMeta: { name: 'web-0' }, metrics: { cpu: '5m', memory: '32Mi' } }] }));
    else { res.statusCode = 404; res.end('{}'); }
  }, async server => {
    const conn = connection(server);
    const detail = JSON.parse(await readKubernetes(conn, 'pod web-1', 'shop'));
    assert.equal(detail.name, 'web-1');
    assert.equal(detail.phase, 'Running');
    assert.equal(detail.podIP, '10.0.0.5');
    assert.equal(detail.labels.app, 'web');
    assert.equal(detail.conditions[0].reason, 'ContainersNotReady');
    assert.equal(detail.containers[0].waiting, 'CrashLoopBackOff');
    assert.equal(detail.containers[0].lastTerminated.exitCode, 137);
    assert.equal(detail.containers[0].limits.memory, '256Mi');

    const deployments = JSON.parse(await readKubernetes(conn, 'deployments', 'shop'));
    assert.equal(deployments.deployments[0].desired, 3);
    assert.equal(deployments.deployments[0].ready, 1);
    assert.deepEqual(deployments.deployments[0].images, ['app:1']);

    const nodes = JSON.parse(await readKubernetes(conn, 'nodes', 'shop'));
    assert.equal(nodes.nodes[0].ready, true);
    assert.equal(nodes.nodes[1].ready, false);
    assert.deepEqual(nodes.nodes[1].pressure, ['MemoryPressure']);

    const podMetrics = JSON.parse(await readKubernetes(conn, 'metrics web-1', 'shop'));
    assert.deepEqual(podMetrics, { cpu: '10m', memory: '64Mi' });
    const nsMetrics = JSON.parse(await readKubernetes(conn, 'metrics', 'shop'));
    assert.equal(nsMetrics.pods[0].name, 'web-0');
    assert.equal(nsMetrics.pods[0].cpu, '5m');
  });
});

test('workloads filter scopes pods, deployments, events, metrics and pod actions', async () => {
  const pods = {
    pods: [
      { objectMeta: { name: 'web-0' }, status: 'Running', restarts: 0, nodeName: 'node-1' },
      {
        objectMeta: { name: 'web-1' }, status: 'Running', restarts: 3, nodeName: 'node-1',
        containerStatuses: [{ name: 'app', ready: false, restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } } }],
      },
      { objectMeta: { name: 'checkout-0' }, status: 'Running', restarts: 0, nodeName: 'node-2' },
      { objectMeta: { name: 'db-0' }, status: 'Running', restarts: 2, nodeName: 'node-2', containerStatuses: [{ name: 'db', ready: true }] },
    ],
  };
  const deployments = { deployments: [{ objectMeta: { name: 'web' }, replicas: 2, ready: 1 }, { objectMeta: { name: 'checkout' }, replicas: 1, ready: 1 }, { objectMeta: { name: 'db' }, replicas: 1, ready: 1 }] };
  const events = { events: [
    { objectMeta: { name: 'e1' }, type: 'Warning', reason: 'BackOff', message: 'back-off', involvedObject: { name: 'web-1' } },
    { objectMeta: { name: 'e2' }, type: 'Warning', reason: 'FailedCreate', message: 'replicaset issue', involvedObject: { name: 'web-7d9f8c9b5' } },
    { objectMeta: { name: 'e3' }, type: 'Warning', reason: 'BackOff', message: 'checkout back-off', involvedObject: { name: 'checkout-0' } },
    { objectMeta: { name: 'e4' }, type: 'Warning', reason: 'BackOff', message: 'db back-off', involvedObject: { name: 'db-0' } },
  ] };
  const metrics = { pods: [
    { objectMeta: { name: 'web-0' }, metrics: { cpu: '5m', memory: '32Mi' } },
    { objectMeta: { name: 'checkout-0' }, metrics: { cpu: '7m', memory: '40Mi' } },
    { objectMeta: { name: 'db-0' }, metrics: { cpu: '9m', memory: '48Mi' } },
  ] };
  await withServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/namespace') res.end(JSON.stringify({ namespaces: [{ objectMeta: { name: 'shop' } }] }));
    else if (req.url === '/api/v1/namespace/shop/pod') res.end(JSON.stringify(pods));
    else if (req.url === '/api/v1/namespace/shop/deployment') res.end(JSON.stringify(deployments));
    else if (req.url === '/api/v1/namespace/shop/event') res.end(JSON.stringify(events));
    else if (req.url === '/api/v1/metrics/namespace/shop/pod') res.end(JSON.stringify(metrics));
    else if (req.url === '/api/v1/namespace/shop/pod/web-1') res.end(JSON.stringify({ objectMeta: { name: 'web-1' }, status: { phase: 'Running' } }));
    else if (req.url?.startsWith('/api/v1/namespace/shop/pod/web-0/log')) { res.setHeader('Content-Type', 'text/plain'); res.end('ok\n'); }
    else { res.statusCode = 404; res.end('{}'); }
  }, async server => {
    const conn = connection(server);
    const scoped = JSON.parse(await readKubernetes(conn, 'pods', 'shop', ['web']));
    assert.equal(scoped.total, 2);
    assert.equal(scoped.abnormal, 1);
    assert.equal(scoped.namespaceTotal, 4);
    assert.deepEqual(scoped.pods.map((pod: { name: string }) => pod.name), ['web-1', 'web-0']);

    const scopedDeployments = JSON.parse(await readKubernetes(conn, 'deployments', 'shop', ['web']));
    assert.equal(scopedDeployments.total, 1);
    assert.equal(scopedDeployments.namespaceTotal, 3);
    assert.equal(scopedDeployments.deployments[0].name, 'web');
    const missing = JSON.parse(await readKubernetes(conn, 'deployments', 'shop', ['missing']));
    assert.equal(missing.total, 0);
    assert.match(missing.note, /web, checkout, db/);

    const podEvents = JSON.parse(await readKubernetes(conn, 'events', 'shop', ['web']));
    assert.equal(podEvents.total, 2);
    assert.deepEqual(podEvents.events.map((event: { pod: string }) => event.pod).sort(), ['web-1', 'web-7d9f8c9b5']);
    assert.deepEqual(podEvents.workloads, ['web']);

    const podMetrics = JSON.parse(await readKubernetes(conn, 'metrics', 'shop', ['web']));
    assert.deepEqual(podMetrics.pods.map((pod: { name: string }) => pod.name), ['web-0']);

    assert.equal(JSON.parse(await readKubernetes(conn, 'pod web-1', 'shop', ['web'])).name, 'web-1');
    assert.equal(JSON.parse(await readKubernetes(conn, 'logs web-0', 'shop', ['web'])).log, 'ok\n');
    await assert.rejects(readKubernetes(conn, 'pod checkout-0', 'shop', ['web']), /outside the configured workloads filter/);
    await assert.rejects(readKubernetes(conn, 'logs db-0', 'shop', ['web']), /outside the configured workloads filter/);
    await assert.rejects(readKubernetes(conn, 'metrics db-0', 'shop', ['web']), /outside the configured workloads filter/);
    await assert.rejects(readKubernetes(conn, 'events db-0', 'shop', ['web']), /outside the configured workloads filter/);

    const { port } = server.address() as AddressInfo;
    const resource: Resource = { id: 'k8s', kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port, api: 'dashboard', scheme: 'http', basePath: '', namespace: 'shop', workloads: ['web'], logFiles: [], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [{ id: 'r', name: 'r', path: '/repo' }], resources: [resource] };
    const secrets = { get: async () => 'test-token', set: async () => undefined, delete: async () => undefined };
    const status = JSON.parse(String(await kubernetesCollector.collect(project, { operation: 'k8s_status', resourceId: 'k8s' }, secrets, AbortSignal.timeout(5000))));
    assert.deepEqual(status.workloads, ['web']);
    assert.equal(status.namespacePodsTotal, 4);
    assert.deepEqual(status.pods, { total: 2, abnormal: 1 });
  });
});

function wsFrame(opcode: number, payload: Buffer) {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function channelFrame(channel: number, text: string) {
  return wsFrame(2, Buffer.concat([Buffer.from([channel]), Buffer.from(text)]));
}

async function withExecServer(onRequest: (req: IncomingMessage, socket: Duplex) => void, run: (server: Server) => Promise<void>) {
  const server = createServer((_req, res) => { res.statusCode = 404; res.end('missing'); });
  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: v4.channel.k8s.io\r\n\r\n`);
    socket.on('data', () => undefined);
    socket.on('error', () => undefined);
    onRequest(req, socket);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(server); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test('kube-apiserver backend maps standard API paths and normalizes Kubernetes list responses', async () => {
  const seen: string[] = [];
  await withServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/namespaces/shop/pods?limit=1') res.end(JSON.stringify({ kind: 'PodList', items: [{ metadata: { name: 'web-1' } }] }));
    else if (req.url === '/api/v1/namespaces') res.end(JSON.stringify({ kind: 'NamespaceList', items: [{ metadata: { name: 'default' } }, { metadata: { name: 'shop' } }] }));
    else if (req.url === '/api/v1/namespaces/shop/pods') res.end(JSON.stringify({
      kind: 'PodList',
      items: [
        { metadata: { name: 'web-0' }, spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'app:1' }] }, status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: true, restartCount: 0 }] } },
        { metadata: { name: 'web-1' }, spec: { nodeName: 'node-2', containers: [{ name: 'app', image: 'app:1' }] }, status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] } },
      ],
    }));
    else if (req.url === '/api/v1/namespaces/shop/pods/web-1') res.end(JSON.stringify({
      metadata: { name: 'web-1', namespace: 'shop', labels: { app: 'web' } },
      spec: { nodeName: 'node-2', containers: [{ name: 'app', image: 'app:1' }] },
      status: { phase: 'Running', podIP: '10.0.0.7', conditions: [{ type: 'Ready', status: 'False', reason: 'ContainersNotReady' }], containerStatuses: [{ name: 'app', image: 'app:1', ready: false, restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } } }] },
    }));
    else if (req.url?.startsWith('/api/v1/namespaces/shop/pods/web-0/log')) { res.setHeader('Content-Type', 'text/plain'); res.end('stdout line\n'); }
    else if (req.url === '/api/v1/namespaces/shop/events') res.end(JSON.stringify({
      kind: 'EventList',
      items: [
        { type: 'Warning', reason: 'BackOff', message: 'back-off', count: 4, lastTimestamp: '2026-01-01T09:00:00Z', involvedObject: { name: 'web-1' } },
        { type: 'Normal', reason: 'Started', message: 'started', involvedObject: { name: 'web-0' } },
      ],
    }));
    else if (req.url === '/apis/apps/v1/namespaces/shop/deployments') res.end(JSON.stringify({
      kind: 'DeploymentList',
      items: [{ metadata: { name: 'web' }, spec: { replicas: 3, template: { spec: { containers: [{ name: 'app', image: 'app:1' }] } } }, status: { readyReplicas: 1, availableReplicas: 1, updatedReplicas: 3, conditions: [{ type: 'Available', status: 'True' }] } }],
    }));
    else if (req.url === '/api/v1/nodes') res.end(JSON.stringify({
      kind: 'NodeList',
      items: [{ metadata: { name: 'node-1' }, status: { conditions: [{ type: 'Ready', status: 'True' }, { type: 'MemoryPressure', status: 'True' }], capacity: { cpu: '4', memory: '8Gi' }, nodeInfo: { kubeletVersion: 'v1.30.1' } } }],
    }));
    else if (req.url === '/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods') res.end(JSON.stringify({
      kind: 'PodMetricsList',
      items: [{ metadata: { name: 'web-0' }, containers: [{ name: 'app', usage: { cpu: '100m', memory: '64Mi' } }, { name: 'sidecar', usage: { cpu: '50m', memory: '32Mi' } }] }],
    }));
    else if (req.url === '/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods/web-1') res.end(JSON.stringify({
      kind: 'PodMetrics', metadata: { name: 'web-1' }, containers: [{ name: 'app', usage: { cpu: '10m', memory: '64Mi' } }],
    }));
    else { res.statusCode = 404; res.end('{}'); }
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    await validateKubernetesEndpoint(conn);
    assert.equal(seen[0], 'GET /api/v1/namespaces/shop/pods?limit=1 Bearer test-token');

    const namespaces = JSON.parse(await readKubernetes(conn, 'namespaces', 'shop'));
    assert.deepEqual(namespaces.namespaces, ['default', 'shop']);

    const pods = JSON.parse(await readKubernetes(conn, 'pods', 'shop'));
    assert.equal(pods.total, 2);
    assert.equal(pods.abnormal, 1);
    assert.equal(pods.pods[0].name, 'web-1');
    assert.equal(pods.pods[0].waiting, 'CrashLoopBackOff');
    assert.equal(pods.pods[0].lastTerminated, 'OOMKilled');
    assert.equal(pods.pods[0].node, 'node-2');
    assert.deepEqual(pods.pods[0].images, ['app:1']);

    const detail = JSON.parse(await readKubernetes(conn, 'pod web-1', 'shop'));
    assert.equal(detail.name, 'web-1');
    assert.equal(detail.podIP, '10.0.0.7');
    assert.equal(detail.conditions[0].reason, 'ContainersNotReady');
    assert.equal(detail.containers[0].waiting, 'CrashLoopBackOff');

    const logs = JSON.parse(await readKubernetes(conn, 'logs web-0 app', 'shop'));
    assert.equal(logs.log, 'stdout line\n');
    assert.ok(seen.includes('GET /api/v1/namespaces/shop/pods/web-0/log?tailLines=200&container=app Bearer test-token'));

    const events = JSON.parse(await readKubernetes(conn, 'events', 'shop'));
    assert.equal(events.total, 2);
    assert.equal(events.events[0].type, 'Warning');

    const deployments = JSON.parse(await readKubernetes(conn, 'deployments', 'shop'));
    assert.equal(deployments.deployments[0].name, 'web');
    assert.equal(deployments.deployments[0].desired, 3);
    assert.equal(deployments.deployments[0].ready, 1);
    assert.deepEqual(deployments.deployments[0].images, ['app:1']);

    const nodes = JSON.parse(await readKubernetes(conn, 'nodes', 'shop'));
    assert.equal(nodes.nodes[0].ready, true);
    assert.deepEqual(nodes.nodes[0].pressure, ['MemoryPressure']);
    assert.equal(nodes.nodes[0].kubeletVersion, 'v1.30.1');

    const listMetrics = JSON.parse(await readKubernetes(conn, 'metrics', 'shop'));
    assert.deepEqual(listMetrics.pods, [{ name: 'web-0', cpu: '150m', memory: '96Mi' }]);
    const podMetrics = JSON.parse(await readKubernetes(conn, 'metrics web-1', 'shop'));
    assert.deepEqual(podMetrics, { pod: 'web-1', cpu: '10m', memory: '64Mi' });
  });
});

test('kube-apiserver errors name the backend and 401/403 remain readable', async () => {
  await withServer((req, res) => {
    if (req.url === '/api/v1/namespaces/shop/pods?limit=1') { res.statusCode = 401; res.end('unauthorized'); return; }
    res.statusCode = 403; res.end('forbidden');
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    await assert.rejects(validateKubernetesEndpoint(conn), /kube-apiserver 返回 401：Token 无效或已过期/);
    await assert.rejects(readKubernetes(conn, 'pods', 'shop'), /RBAC 权限不足/);
  });
});

test('filelogs rejects dashboard connections, missing allowlist entries and out-of-scope pods before any network call', async () => {
  let requested = false;
  await withServer((_req, res) => { requested = true; res.end('{}'); }, async server => {
    const dashboard = connection(server);
    await assert.rejects(readKubernetes(dashboard, 'filelogs web-0 app /var/log/app/app.log', 'shop', [], ['/var/log/app']), /仅支持 kube-apiserver/);
    const apiserver = connection(server, { api: 'apiserver' });
    await assert.rejects(readKubernetes(apiserver, 'filelogs web-0 app /var/log/app/app.log', 'shop', [], []), /Log path not allowed/);
    await assert.rejects(readKubernetes(apiserver, 'filelogs web-0 app /etc/passwd', 'shop', [], ['/var/log/app']), /Log path not allowed/);
    await assert.rejects(readKubernetes(apiserver, 'filelogs web-0 app /var/log/app/../x.log', 'shop', [], ['/var/log/app']), /Invalid container log path/);
    await assert.rejects(readKubernetes(apiserver, 'filelogs web-0 app', 'shop', [], ['/var/log/app']), /filelogs expects/);
    await assert.rejects(readKubernetes(apiserver, 'filelogs other-0 app /var/log/app/app.log', 'shop', ['web'], ['/var/log/app']), /outside the configured workloads filter/);
  });
  assert.equal(requested, false);
});

test('filelogs runs a fixed tail command over kube-apiserver websocket exec', async () => {
  const seen: string[] = [];
  await withExecServer((req, socket) => {
    seen.push(`${req.url ?? ''} ${req.headers.authorization ?? ''} ${req.headers['sec-websocket-protocol'] ?? ''}`);
    socket.write(channelFrame(1, 'line1\nline2\n'));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const output = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /var/log/app/app.log', 'shop', [], ['/var/log/app', '/var/log/other/*.log']));
    assert.equal(output.log, 'line1\nline2\n');
    assert.equal(output.pod, 'web-0');
    assert.equal(output.container, 'app');
    assert.equal(output.path, '/var/log/app/app.log');
    const url = new URL(seen[0].split(' ')[0], 'http://placeholder');
    assert.equal(url.pathname, '/api/v1/namespaces/shop/pods/web-0/exec');
    const commands = url.searchParams.getAll('command');
    assert.equal(commands.length, 5);
    assert.equal(commands[0], '/bin/sh');
    assert.equal(commands[1], '-c');
    assert.match(commands[2], /tail -n 200/);
    assert.match(commands[2], /'\/var\/log\/app'/);
    assert.equal(commands[3], 'sh');
    assert.equal(commands[4], '/var/log/app/app.log');
    assert.equal(url.searchParams.get('container'), 'app');
    assert.equal(url.searchParams.get('stdout'), 'true');
    assert.equal(url.searchParams.get('stderr'), 'true');
    assert.equal(url.searchParams.get('tty'), 'false');
    assert.equal(url.searchParams.get('stdin'), 'false');
    assert.match(seen[0], /Bearer test-token/);
    assert.match(seen[0], /v4\.channel\.k8s\.io/);
  });
});

test('filelogs lists files when the configured log path is a directory or glob root', async () => {
  const commandsSeen: string[] = [];
  const markerOf = (url?: string) => /__OPS_FILES_[a-f0-9]+__/.exec(new URL(url ?? '', 'http://placeholder').searchParams.getAll('command')[2] ?? '')?.[0] ?? '__OPS_FILES__';
  await withExecServer((req, socket) => {
    socket.write(channelFrame(1, `${markerOf(req.url)}\n/aegis/logs/app.log\n/aegis/logs/error.log\n`));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const dirListing = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /aegis/logs', 'shop', [], ['/aegis/logs']));
    assert.equal(dirListing.kind, 'directory');
    assert.equal(dirListing.path, '/aegis/logs');
    assert.deepEqual(dirListing.files, ['/aegis/logs/app.log', '/aegis/logs/error.log']);
    assert.match(dirListing.note, /directory/);

    const globListing = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /aegis/logs', 'shop', [], ['/aegis/logs/*.log']));
    assert.equal(globListing.kind, 'directory');
    assert.deepEqual(globListing.files, ['/aegis/logs/app.log', '/aegis/logs/error.log']);
  });
  // 校验两种脚本：目录条目用 find 列举，glob 根目录用 glob 展开列举；具体文件仍走 tail
  const captured: string[][] = [];
  await withExecServer((req, socket) => {
    const url = new URL(req.url ?? '', 'http://placeholder');
    captured.push(url.searchParams.getAll('command'));
    socket.write(channelFrame(1, `${markerOf(req.url)}\n/aegis/logs/app.log\n`));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    await readKubernetes(conn, 'filelogs web-0 app /aegis/logs', 'shop', [], ['/aegis/logs']);
    await readKubernetes(conn, 'filelogs web-0 app /aegis/logs', 'shop', [], ['/aegis/logs/*.log']);
    assert.match(captured[0][2], /if \[ -d "\$r" \]; then/);
    assert.match(captured[0][2], /find "\$r" -maxdepth 1 -type f/);
    assert.match(captured[1][2], /for f in \/aegis\/logs\/\*\.log/);
    assert.doesNotMatch(captured[1][2], /tail -n 200/);
  });
  await withExecServer((req, socket) => {
    const url = new URL(req.url ?? '', 'http://placeholder');
    commandsSeen.push(url.searchParams.getAll('command')[2]);
    socket.write(channelFrame(1, 'file content\n'));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const output = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /aegis/logs/app.log', 'shop', [], ['/aegis/logs']));
    assert.equal(output.kind, 'log');
    assert.equal(output.log, 'file content\n');
    assert.match(commandsSeen[0], /tail -n 200/);
  });
});

test('filelogs keeps only the tail of oversized output and surfaces exec error channel messages', async () => {
  await withExecServer((_req, socket) => {
    socket.write(channelFrame(1, 'x'.repeat(40_000)));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const output = JSON.parse(await readKubernetes(connection(server, { api: 'apiserver' }), 'filelogs web-0 app /var/log/app/app.log', 'shop', [], ['/var/log/app']));
    assert.equal(output.log.length, 32 * 1024);
    assert.equal(output.truncatedBefore, true);
  });
  await withExecServer((_req, socket) => {
    socket.write(channelFrame(3, JSON.stringify({ status: 'Failure', message: 'command terminated with exit code 4' })));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    await assert.rejects(readKubernetes(connection(server, { api: 'apiserver' }), 'filelogs web-0 app /var/log/app/app.log', 'shop', [], ['/var/log/app']), /exit code 4/);
  });
});

test('filelogs reduces a glob path to its directory level and lists files there', async () => {
  const commands: string[][] = [];
  await withExecServer((req, socket) => {
    const cmd = new URL(req.url ?? '', 'http://placeholder').searchParams.getAll('command');
    commands.push(cmd);
    const marker = /__OPS_FILES_[a-f0-9]+__/.exec(cmd[2] ?? '')?.[0] ?? '__OPS_FILES__';
    socket.write(channelFrame(1, `${marker}\n/aegis/logs/pdk-1.log\n/aegis/logs/pdk-2.log\n`));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const out = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /aegis/logs/pdk-*.log', 'shop', [], ['/aegis/logs/pdk-*.log']));
    assert.equal(out.kind, 'directory');
    assert.deepEqual(out.files, ['/aegis/logs/pdk-1.log', '/aegis/logs/pdk-2.log']);
    assert.equal(commands[0][4], '/aegis/logs');
    assert.match(commands[0][2], /if \[ -d "\$r" \]; then/);
    assert.doesNotMatch(commands[0][2], /pdk-\*/);
    await assert.rejects(
      readKubernetes(conn, 'filelogs web-0 app /etc/pdk-*.log', 'shop', [], ['/aegis/logs/pdk-*.log']),
      /Log path not allowed/,
    );
  });
});

test('filelogs normalizes trailing slashes and ignores Status Success from the error channel', async () => {
  const commands: string[][] = [];
  await withExecServer((req, socket) => {
    const cmd = new URL(req.url ?? '', 'http://placeholder').searchParams.getAll('command');
    commands.push(cmd);
    const marker = /__OPS_FILES_[a-f0-9]+__/.exec(cmd[2] ?? '')?.[0] ?? '__OPS_FILES__';
    socket.write(channelFrame(1, `${marker}\n/aegis/logs/app.log\n`));
    socket.write(channelFrame(3, JSON.stringify({ metadata: {}, status: 'Success' })));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const dir = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /aegis/logs/', 'shop', [], ['/aegis/logs/']));
    assert.equal(dir.kind, 'directory');
    assert.deepEqual(dir.files, ['/aegis/logs/app.log']);
    assert.equal(commands[0][4], '/aegis/logs');
    assert.match(commands[0][2], /if \[ -d "\$r" \]; then/);

    const glob = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /aegis/logs/*.log', 'shop', [], ['/aegis/logs/*.log']));
    assert.equal(glob.kind, 'directory');
    assert.deepEqual(glob.files, ['/aegis/logs/app.log']);
    assert.equal(commands[1][4], '/aegis/logs');

    await assert.rejects(readKubernetes(conn, 'filelogs web-0 app /aegis/logs/../x.log', 'shop', [], ['/aegis/logs/']), /Invalid container log path/);
    await assert.rejects(readKubernetes(conn, 'filelogs web-0 app /', 'shop', [], ['/aegis/logs/']), /Invalid container log path/);
  });
});

test('filelogs merges exec stderr into non-zero exit errors', async () => {
  await withExecServer((_req, socket) => {
    socket.write(channelFrame(2, 'not a regular file: /aegis/logs/pdk-x.log. Call filelogs with the directory path /aegis/logs to list existing files\n'));
    socket.write(channelFrame(3, JSON.stringify({ status: 'Failure', message: 'command terminated with non-zero exit code: ..., exit code 3' })));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    await assert.rejects(
      readKubernetes(connection(server, { api: 'apiserver' }), 'filelogs web-0 app /aegis/logs/pdk-x.log', 'shop', [], ['/aegis/logs/pdk-*.log']),
      error => {
        const message = error instanceof Error ? error.message : '';
        return /exit code 3/.test(message)
          && /not a regular file: \/aegis\/logs\/pdk-x\.log/.test(message)
          && /Call filelogs with the directory path \/aegis\/logs/.test(message);
      },
    );
  });
});

test('filelogs reports exec RBAC failures from the upgrade response', async () => {
  await withServer((_req, res) => { res.statusCode = 403; res.end('forbidden'); }, async server => {
    await assert.rejects(
      readKubernetes(connection(server, { api: 'apiserver' }), 'filelogs web-0 app /var/log/app/app.log', 'shop', [], ['/var/log/app']),
      /pods\/exec create 权限/,
    );
  });
});

test('kubernetes collector forwards the api type and logFiles to the exec path', async () => {
  let execUrl = '';
  await withExecServer((req, socket) => {
    execUrl = req.url ?? '';
    socket.write(channelFrame(1, 'file log line\n'));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const { port } = server.address() as AddressInfo;
    const resource: Resource = { id: 'k8s', kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port, api: 'apiserver', scheme: 'http', basePath: '', namespace: 'shop', workloads: ['web'], logFiles: ['/var/log/app'], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [{ id: 'r', name: 'r', path: '/repo' }], resources: [resource] };
    const secrets = { get: async () => 'test-token', set: async () => undefined, delete: async () => undefined };
    const result = JSON.parse(String(await kubernetesCollector.collect(project, { operation: 'k8s_read', resourceId: 'k8s', argument: 'filelogs web-1 app /var/log/app/app.log' }, secrets, AbortSignal.timeout(5000))));
    assert.equal(result.log, 'file log line\n');
    assert.match(execUrl, /^\/api\/v1\/namespaces\/shop\/pods\/web-1\/exec\?/);
  });
});

test('grepfilelogs greps whitelisted container log files with a literal pattern and lists directories first', async () => {
  const commands: string[][] = [];
  await withExecServer((req, socket) => {
    commands.push(new URL(req.url ?? '', 'http://placeholder').searchParams.getAll('command'));
    socket.write(channelFrame(1, '12:ERROR ACL check failed\n45:npu error\n'));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const output = JSON.parse(await readKubernetes(conn, 'grepfilelogs web-0 app /root/ascend/log/debug/plog/a.log ACL failed', 'shop', [], ['/root/ascend/log/debug/plog']));
    assert.equal(output.kind, 'grep');
    assert.equal(output.pattern, 'ACL failed');
    assert.equal(output.matchedLines, 2);
    assert.match(output.log, /ACL check failed/);
    assert.equal(commands[0].length, 6);
    assert.equal(commands[0][5], 'ACL failed');
    assert.match(commands[0][2], /grep -F -n -i -m 50 -- "\$2" "\$r"/);
  });
  await withExecServer((req, socket) => {
    const cmd = new URL(req.url ?? '', 'http://placeholder').searchParams.getAll('command');
    const marker = /__OPS_FILES_[a-f0-9]+__/.exec(cmd[2] ?? '')?.[0] ?? '__OPS_FILES__';
    socket.write(channelFrame(1, `${marker}\n/root/ascend/log/debug/plog/plog-1.log\n`));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const listing = JSON.parse(await readKubernetes(conn, 'grepfilelogs web-0 app /root/ascend/log/debug/plog ACL', 'shop', [], ['/root/ascend/log/debug/plog']));
    assert.equal(listing.kind, 'directory');
    assert.deepEqual(listing.files, ['/root/ascend/log/debug/plog/plog-1.log']);
    assert.match(listing.note, /grepfilelogs/);
  });
  let requested = false;
  await withServer((_req, res) => { requested = true; res.end('{}'); }, async server => {
    const apiserver = connection(server, { api: 'apiserver' });
    await assert.rejects(readKubernetes(apiserver, 'grepfilelogs web-0 app /etc/passwd ACL', 'shop', [], ['/root/ascend/log/debug/plog']), /Log path not allowed/);
    await assert.rejects(readKubernetes(apiserver, 'grepfilelogs web-0 app /root/ascend/log/debug/plog', 'shop', [], ['/root/ascend/log/debug/plog']), /grepfilelogs expects/);
    await assert.rejects(readKubernetes(apiserver, 'grepfilelogs web-0 app /root/ascend/log/debug/plog bad\u0007pattern', 'shop', [], ['/root/ascend/log/debug/plog']), /control characters/);
    await assert.rejects(readKubernetes(connection(server), 'grepfilelogs web-0 app /root/ascend/log/debug/plog ACL', 'shop', [], ['/root/ascend/log/debug/plog']), /仅支持 kube-apiserver/);
  });
  assert.equal(requested, false);
});

test('filelogs and grepfilelogs support compressed archives and archive::member paths over kube-apiserver exec', async () => {
  const commands: string[][] = [];
  await withExecServer((req, socket) => {
    const cmd = new URL(req.url ?? '', 'http://placeholder').searchParams.getAll('command');
    commands.push(cmd);
    const archiveMarker = /__OPS_ARCHIVE_[a-f0-9]+__/.exec(cmd[2] ?? '')?.[0] ?? '__OPS_ARCHIVE__';
    socket.write(channelFrame(1, `${archiveMarker}\n/var/log/app/logs.tar.gz::app.log\n/var/log/app/logs.tar.gz::err.log\n`));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const listing = JSON.parse(await readKubernetes(conn, 'filelogs web-0 app /var/log/app/logs.tar.gz', 'shop', [], ['/var/log/app']));
    assert.equal(listing.kind, 'archive');
    assert.deepEqual(listing.files, ['/var/log/app/logs.tar.gz::app.log', '/var/log/app/logs.tar.gz::err.log']);
    assert.match(listing.note, /archive::member/);
    assert.deepEqual(commands[0].slice(3), ['sh', '/var/log/app/logs.tar.gz']);
  });
  await withExecServer((req, socket) => {
    const cmd = new URL(req.url ?? '', 'http://placeholder').searchParams.getAll('command');
    commands.push(cmd);
    socket.write(channelFrame(1, '7:ERROR timeout\n'));
    socket.write(wsFrame(8, Buffer.from([0x03, 0xe8])));
    socket.end();
  }, async server => {
    const conn = connection(server, { api: 'apiserver' });
    const output = JSON.parse(await readKubernetes(conn, 'grepfilelogs web-0 app /var/log/app/logs.tar.gz::err.log timeout', 'shop', [], ['/var/log/app']));
    assert.equal(output.kind, 'grep');
    assert.equal(output.matchedLines, 1);
    assert.deepEqual(commands[1].slice(3), ['sh', '/var/log/app/logs.tar.gz', 'timeout', 'err.log']);
  });
});

test('greplogs fetches recent pod logs, filters literal matches and keeps the last 50', async () => {
  const urls: string[] = [];
  const manyLines = Array.from({ length: 6000 }, (_, index) => index % 100 === 0 ? `line ${index} ERROR ACL` : `line ${index} ok`).join('\n') + '\n';
  await withServer((req, res) => {
    urls.push(req.url ?? '');
    res.setHeader('Content-Type', 'text/plain');
    res.end(req.url?.includes('web-1') ? manyLines : 'timeout happened\nok line\n');
  }, async server => {
    const conn = connection(server);
    const out = JSON.parse(await readKubernetes(conn, 'greplogs web-0 app previous timeout', 'shop'));
    assert.equal(out.pod, 'web-0');
    assert.equal(out.container, 'app');
    assert.equal(out.previous, true);
    assert.equal(out.pattern, 'timeout');
    assert.equal(out.scannedLines, 2);
    assert.equal(out.totalMatches, 1);
    assert.equal(out.shown, 1);
    assert.equal(out.log, 'timeout happened');
    const query = new URLSearchParams(urls[0].split('?')[1]);
    assert.equal(query.get('tailLines'), '5000');
    assert.equal(query.get('container'), 'app');
    assert.equal(query.get('previous'), 'true');

    const big = JSON.parse(await readKubernetes(conn, 'greplogs web-1 app current acl', 'shop'));
    assert.equal(big.totalMatches, 60);
    assert.equal(big.shown, 50);
    assert.equal(big.log.split('\n').length, 50);
    assert.match(big.log.split('\n')[0], /line 1000 ERROR ACL/);
    assert.equal(new URLSearchParams(urls[1].split('?')[1]).get('previous'), null);

    await assert.rejects(readKubernetes(conn, 'greplogs web-0 app', 'shop'), /greplogs expects/);
    await assert.rejects(readKubernetes(conn, 'greplogs web-0 app stale timeout', 'shop'), /"current" or "previous"/);
  });
});
