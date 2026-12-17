import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { resourceInput, type Project, type Resource } from '../shared/contracts.js';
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
  }
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, namespace: 'Bad_Name' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, basePath: '/../x' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, username: 'ops' }));
  assert.throws(() => resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, workloads: ['Bad_Name'] }));
  const scoped = resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, workloads: ['web', 'checkout-api'] });
  assert.equal(scoped.kind === 'kubernetes' && scoped.workloads.join(','), 'web,checkout-api');
  const withPath = resourceInput.parse({ kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port: 8443, basePath: '/dashboard', caCert: '-----BEGIN CERTIFICATE-----\nabc' });
  assert.equal(withPath.kind === 'kubernetes' && withPath.basePath, '/dashboard');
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
    const resource: Resource = { id: 'k8s', kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port, scheme: 'http', basePath: '', namespace: 'shop', workloads: [], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [{ id: 'r', name: 'r', path: '/repo' }], resources: [resource] };
    assert.equal(findRemoteCollector(resource, 'k8s_read')?.id, 'kubernetes');
    const secrets = { get: async (id: string) => id === 'k8s' ? 'test-token' : '', set: async () => undefined, delete: async () => undefined };
    const status = JSON.parse(await kubernetesCollector.collect(project, { operation: 'k8s_status', resourceId: 'k8s' }, secrets, AbortSignal.timeout(5000)));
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
    const resource: Resource = { id: 'k8s', kind: 'kubernetes', name: 'cluster', host: '127.0.0.1', port, scheme: 'http', basePath: '', namespace: 'shop', workloads: ['web'], environment: 'default' };
    const project: Project = { id: 'p', name: 'p', repositories: [{ id: 'r', name: 'r', path: '/repo' }], resources: [resource] };
    const secrets = { get: async () => 'test-token', set: async () => undefined, delete: async () => undefined };
    const status = JSON.parse(await kubernetesCollector.collect(project, { operation: 'k8s_status', resourceId: 'k8s' }, secrets, AbortSignal.timeout(5000)));
    assert.deepEqual(status.workloads, ['web']);
    assert.equal(status.namespacePodsTotal, 4);
    assert.deepEqual(status.pods, { total: 2, abnormal: 1 });
  });
});
