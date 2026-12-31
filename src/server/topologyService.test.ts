import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import type { Project, Resource } from '../shared/contracts.js';
import { skywalkingCollector } from './collectors/skywalking.js';
import { queryProjectTopology } from './topologyService.js';

let server: http.Server;
let baseUrl = '';
let oapMode: 'v10' | 'v8-legacy' | 'no-metrics' = 'v10';

const mockSecrets = {
  get: async () => 'oap-token',
  set: async () => undefined,
  delete: async () => undefined,
};

function makeProject(): { project: Project; resource: Extract<Resource, { kind: 'skywalking' }> } {
  const resource: Extract<Resource, { kind: 'skywalking' }> = {
    id: '44444444-4444-4444-8444-444444444444',
    kind: 'skywalking',
    name: 'prod-oap',
    environment: 'prod',
    baseUrl,
    auth: 'none',
  };
  return {
    resource,
    project: { id: '11111111-1111-4111-8111-111111111111', name: 'demo', repositories: [], resources: [resource] },
  };
}

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query: string; variables?: Record<string, unknown> };
      res.setHeader('Content-Type', 'application/json');
      const sampleTopology = {
        nodes: [
          { id: 'svc-gateway', name: 'api-gateway', type: 'Tomcat', isReal: true },
          { id: 'svc-order', name: 'order-service', type: 'SpringMVC', isReal: true },
          { id: 'db-mysql', name: 'orders-mysql', type: 'Mysql', isReal: false },
        ],
        calls: [
          { id: 'call-1', source: 'svc-gateway', target: 'svc-order', sourceComponents: ['HTTP'], targetComponents: ['SpringMVC'], detectPoints: ['CLIENT', 'SERVER'] },
          { id: 'call-2', source: 'svc-order', target: 'db-mysql', sourceComponents: ['Mysql'], targetComponents: [], detectPoints: ['CLIENT'] },
        ],
      };

      if (body.query.includes('skywalkingGlobalTopology(')) {
        if (oapMode === 'v8-legacy') {
          res.end(JSON.stringify({ errors: [{ message: 'Validation error: Unknown argument "layer" on field "getGlobalTopology"' }] }));
          return;
        }
        res.end(JSON.stringify({ data: { getGlobalTopology: sampleTopology } }));
        return;
      }
      if (body.query.includes('skywalkingGlobalTopologyLegacy')) {
        res.end(JSON.stringify({ data: { getGlobalTopology: sampleTopology } }));
        return;
      }
      if (body.query.includes('skywalkingServicesTopology')) {
        res.end(JSON.stringify({ data: { getServicesTopology: sampleTopology } }));
        return;
      }
      if (body.query.includes('skywalkingBatchMetrics')) {
        if (oapMode === 'no-metrics') {
          res.end(JSON.stringify({ errors: [{ message: 'getValues unsupported' }] }));
          return;
        }
        const metric = (body.variables?.metric ?? {}) as { name?: string };
        const map: Record<string, Array<{ id: string; value: number }>> = {
          service_cpm: [{ id: 'svc-gateway', value: 1200 }, { id: 'svc-order', value: 850 }],
          service_resp_time: [{ id: 'svc-gateway', value: 45 }, { id: 'svc-order', value: 620 }],
          service_sla: [{ id: 'svc-gateway', value: 9995 }, { id: 'svc-order', value: 9420 }],
          service_relation_client_cpm: [{ id: 'call-1', value: 850 }, { id: 'call-2', value: 1400 }],
          service_relation_client_resp_time: [{ id: 'call-1', value: 580 }, { id: 'call-2', value: 12 }],
          service_relation_client_call_sla: [{ id: 'call-1', value: 9420 }, { id: 'call-2', value: 10000 }],
        };
        res.end(JSON.stringify({ data: { getValues: { values: map[metric.name ?? ''] ?? [] } } }));
        return;
      }
      res.statusCode = 400;
      res.end(JSON.stringify({ errors: [{ message: 'unexpected query' }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('queryProjectTopology fetches nodes, edges and normalized batch metrics', async () => {
  oapMode = 'v10';
  const { project } = makeProject();
  const graph = await queryProjectTopology(project, {
    environment: 'prod',
    layer: 'GENERAL',
    timeRangeMinutes: 60,
    includeMetrics: true,
  }, mockSecrets, AbortSignal.timeout(5000));

  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.edges.length, 2);
  assert.equal(graph.metricsAvailable, true);
  const orderNode = graph.nodes.find(n => n.id === 'svc-order');
  assert.equal(orderNode?.metrics?.cpm, 850);
  assert.equal(orderNode?.metrics?.respTimeMs, 620);
  assert.equal(orderNode?.metrics?.sla, 94.2);
  const call1 = graph.edges.find(e => e.id === 'call-1');
  assert.deepEqual(call1?.components, ['HTTP', 'SpringMVC']);
  assert.equal(call1?.metrics?.sla, 94.2);
});

test('queryProjectTopology falls back on v8 OAP without layer arg and degrades metrics gracefully', async () => {
  const { project } = makeProject();
  oapMode = 'v8-legacy';
  const v8 = await queryProjectTopology(project, {
    environment: 'prod',
    layer: 'GENERAL',
    timeRangeMinutes: 60,
    includeMetrics: true,
  }, mockSecrets, AbortSignal.timeout(5000));
  assert.equal(v8.nodes.length, 3);
  assert.ok(v8.warnings?.some(w => w.includes('layer')));

  oapMode = 'no-metrics';
  const noMetrics = await queryProjectTopology(project, {
    environment: 'prod',
    layer: 'GENERAL',
    timeRangeMinutes: 60,
    includeMetrics: true,
  }, mockSecrets, AbortSignal.timeout(5000));
  assert.equal(noMetrics.nodes.length, 3);
  assert.equal(noMetrics.metricsAvailable, false);
  assert.ok(noMetrics.warnings?.length);
});

test('skywalkingCollector supports skywalking_topology operation', async () => {
  oapMode = 'v10';
  const { project, resource } = makeProject();
  const raw = await skywalkingCollector.collect(project, {
    operation: 'skywalking_topology',
    resourceId: resource.id,
    serviceId: 'svc-order',
    timeRangeMinutes: 30,
  }, mockSecrets, AbortSignal.timeout(5000));
  const parsed = JSON.parse(String(raw)) as { nodeCount: number; edgeCount: number; metricsAvailable: boolean };
  assert.equal(parsed.nodeCount, 3);
  assert.equal(parsed.edgeCount, 2);
  assert.equal(parsed.metricsAvailable, true);
});
