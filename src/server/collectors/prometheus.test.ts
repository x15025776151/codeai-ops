import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import type { Project, Resource } from '../../shared/contracts.js';
import { clampStepSeconds, prometheusDataToTable, prometheusUrl } from '../prometheusClient.js';
import { prometheusKind } from '../resourceKinds/prometheus.js';
import { prometheusCollector } from './prometheus.js';

let server: http.Server;
let baseUrl = '';
let mode: 'normal' | 'fallback' | 'auth-fail' | 'redirect' = 'normal';
let seenHeaders: http.IncomingHttpHeaders = {};
let lastFormBody = '';

const mockSecrets = {
  get: async () => 'prom-secret-token',
  set: async () => undefined,
  delete: async () => undefined,
};

function makeProject(overrides: Partial<Extract<Resource, { kind: 'prometheus' }>> = {}): { project: Project; resource: Extract<Resource, { kind: 'prometheus' }> } {
  const resource: Extract<Resource, { kind: 'prometheus' }> = {
    id: '22222222-2222-4222-8222-222222222222',
    kind: 'prometheus',
    name: 'prod-prom',
    environment: 'default',
    baseUrl,
    auth: 'bearer',
    headers: { 'X-Scope-OrgID': 'tenant-a' },
    ...overrides,
  };
  return {
    resource,
    project: { id: '11111111-1111-4111-8111-111111111111', name: 'demo', repositories: [], resources: [resource] },
  };
}

before(async () => {
  server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      lastFormBody = Buffer.concat(chunks).toString('utf8');
      if (mode === 'redirect') {
        res.statusCode = 302;
        res.setHeader('Location', 'https://evil.example/');
        res.end();
        return;
      }
      if (mode === 'auth-fail') {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/api/v1/status/buildinfo') {
        if (mode === 'fallback') { res.statusCode = 404; res.end('{"status":"error","error":"not found"}'); return; }
        res.end(JSON.stringify({ status: 'success', data: { version: '2.54.1' } }));
        return;
      }
      if (url.pathname === '/api/v1/alerts') {
        res.end(JSON.stringify({
          status: 'success',
          data: { alerts: [{ state: 'firing', labels: { alertname: 'HighLatency', job: 'api' }, activeAt: '2026-12-31T10:00:00Z', value: '1.8' }] },
        }));
        return;
      }
      if (url.pathname === '/api/v1/targets') {
        if (mode === 'fallback') { res.statusCode = 404; res.end('{"status":"error","error":"unsupported"}'); return; }
        res.end(JSON.stringify({
          status: 'success',
          data: {
            activeTargets: [
              { health: 'up', labels: { job: 'api', instance: '10.0.0.1:8080' } },
              { health: 'down', labels: { job: 'api', instance: '10.0.0.2:8080' }, scrapeUrl: 'http://10.0.0.2:8080/metrics', lastError: 'connection refused' },
            ],
          },
        }));
        return;
      }
      if (url.pathname === '/api/v1/label/__name__/values') {
        res.end(JSON.stringify({ status: 'success', data: ['http_requests_total', 'http_request_duration_seconds', 'go_goroutines'] }));
        return;
      }
      if (url.pathname === '/api/v1/labels') {
        res.end(JSON.stringify({ status: 'success', data: ['__name__', 'job', 'instance'] }));
        return;
      }
      if (url.pathname === '/api/v1/label/job/values') {
        res.end(JSON.stringify({ status: 'success', data: ['api', 'worker'] }));
        return;
      }
      if (url.pathname === '/api/v1/query_range') {
        res.end(JSON.stringify({
          status: 'success',
          data: {
            resultType: 'matrix',
            result: [
              { metric: { __name__: 'http_requests_total', job: 'api' }, values: [[1700000000, '10'], [1700000060, '25.5']] },
            ],
          },
        }));
        return;
      }
      if (url.pathname === '/api/v1/query') {
        res.end(JSON.stringify({
          status: 'success',
          data: {
            resultType: 'vector',
            result: [{ metric: { __name__: 'up', job: 'api' }, value: [1700000000, '1'] }],
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ status: 'error', error: 'unknown path' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('prometheusUrl enforces read-only path allowlist', () => {
  assert.throws(() => prometheusUrl('http://prom:9090', '/api/v1/admin/tsdb/delete_series'), /只读护栏/);
  assert.throws(() => prometheusUrl('http://prom:9090', '/-/reload'), /只读护栏/);
  assert.equal(prometheusUrl('http://prom:9090/prom/', '/api/v1/query').pathname, '/prom/api/v1/query');
});

test('clampStepSeconds bounds points per series to 200', () => {
  assert.equal(clampStepSeconds(3_600_000, 1), 18);
  assert.equal(clampStepSeconds(3_600_000, 60), 60);
  assert.equal(clampStepSeconds(600_000), 15);
});

test('prometheusKind.validate probes buildinfo and falls back to /api/v1/query', async () => {
  mode = 'normal';
  const { project, resource } = makeProject();
  const ok = await prometheusKind.validate(project, resource, 'prom-secret-token', mockSecrets, AbortSignal.timeout(5000));
  assert.equal(ok.status, 'available');
  assert.match(ok.detail, /2\.54\.1/);
  assert.equal(seenHeaders.authorization, 'Bearer prom-secret-token');
  assert.equal(seenHeaders['x-scope-orgid'], 'tenant-a');

  mode = 'fallback';
  const fallback = await prometheusKind.validate(project, resource, 'prom-secret-token', mockSecrets, AbortSignal.timeout(5000));
  assert.equal(fallback.status, 'available');
  assert.match(fallback.detail, /PromQL 探活通过/);
});

test('prometheusCollector collects status, metrics and query tables', async () => {
  mode = 'normal';
  const { project, resource } = makeProject();

  const statusRaw = await prometheusCollector.collect(project, { operation: 'prometheus_status', resourceId: resource.id }, mockSecrets, AbortSignal.timeout(5000));
  const status = JSON.parse(String(statusRaw)) as { alerts: { firing: number }; targets: { totalActive: number; downSamples: unknown[] } };
  assert.equal(status.alerts.firing, 1);
  assert.equal(status.targets.totalActive, 2);
  assert.equal(status.targets.downSamples.length, 1);

  mode = 'fallback';
  const partialRaw = await prometheusCollector.collect(project, { operation: 'prometheus_status', resourceId: resource.id }, mockSecrets, AbortSignal.timeout(5000));
  const partial = JSON.parse(String(partialRaw)) as { alerts: { firing: number }; targets: null; warnings: string[] };
  assert.equal(partial.alerts.firing, 1);
  assert.equal(partial.targets, null);
  assert.equal(partial.warnings.length, 1);

  mode = 'normal';
  const metricsRaw = await prometheusCollector.collect(project, { operation: 'prometheus_metrics', resourceId: resource.id, match: '^http_' }, mockSecrets, AbortSignal.timeout(5000));
  const metrics = JSON.parse(String(metricsRaw)) as { metrics: string[]; labels: string[] };
  assert.deepEqual(metrics.metrics, ['http_requests_total', 'http_request_duration_seconds']);
  assert.ok(metrics.labels.includes('job'));

  const labelRaw = await prometheusCollector.collect(project, { operation: 'prometheus_metrics', resourceId: resource.id, labelName: 'job' }, mockSecrets, AbortSignal.timeout(5000));
  assert.deepEqual((JSON.parse(String(labelRaw)) as { values: string[] }).values, ['api', 'worker']);

  const rangeTable = await prometheusCollector.collect(project, {
    operation: 'prometheus_query',
    resourceId: resource.id,
    expr: 'rate(http_requests_total[5m])',
    timeRangeMinutes: 30,
  }, mockSecrets, AbortSignal.timeout(5000));
  assert.equal(typeof rangeTable, 'object');
  if (typeof rangeTable !== 'string') {
    assert.equal(rangeTable.columns[0].name, 'time');
    assert.equal(rangeTable.columns[1].name, 'http_requests_total{job=api}');
    assert.equal(rangeTable.rows.length, 2);
    assert.equal(rangeTable.rows[1][1], 25.5);
  }
  assert.match(lastFormBody, /query=rate/);

  const instantTable = await prometheusCollector.collect(project, {
    operation: 'prometheus_query',
    resourceId: resource.id,
    expr: 'up',
    instant: true,
  }, mockSecrets, AbortSignal.timeout(5000));
  assert.equal(typeof instantTable, 'object');
  if (typeof instantTable !== 'string') {
    assert.deepEqual(instantTable.columns.map(c => c.name), ['series', 'value', 'time']);
    assert.equal(instantTable.rows[0][0], 'up{job=api}');
    assert.equal(instantTable.rows[0][1], 1);
  }
});

test('prometheusCollector rejects redirects and auth failures cleanly', async () => {
  const { project, resource } = makeProject();
  mode = 'redirect';
  await assert.rejects(() => prometheusCollector.collect(project, { operation: 'prometheus_query', resourceId: resource.id, expr: 'up' }, mockSecrets, AbortSignal.timeout(5000)), /重定向/);
  mode = 'auth-fail';
  await assert.rejects(() => prometheusCollector.collect(project, { operation: 'prometheus_query', resourceId: resource.id, expr: 'up' }, mockSecrets, AbortSignal.timeout(5000)), /鉴权失败/);
  mode = 'normal';
});

test('prometheusDataToTable handles scalar and empty matrix gracefully', () => {
  const scalar = prometheusDataToTable({ resultType: 'scalar', result: [1700000000, '42'] });
  assert.deepEqual(scalar.rows, [[1700000000000, 42]]);
  const empty = prometheusDataToTable({ resultType: 'matrix', result: [] });
  assert.deepEqual(empty.rows, []);
});
