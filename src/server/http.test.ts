import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { resourceInput, type Project, type Resource, type ToolInput } from '../shared/contracts.js';
import { httpCollector } from './collectors/http.js';
import { evidenceLimitFor } from './collectors/index.js';
import { httpKind } from './resourceKinds/http.js';
import { saveResource } from './resourceService.js';
import { createSecrets } from './secrets.js';
import { readableError } from './validationError.js';

type HttpResource = Extract<Resource, { kind: 'http' }>;
type Captured = { method?: string; url?: string; headers: IncomingMessage['headers']; body: string };

let server: Server;
let base: string;
const captured: Captured[] = [];

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      captured.push({ method: req.method, url: req.url, headers: req.headers, body });
      const pathname = new URL(req.url ?? '/', 'http://x').pathname;
      if (pathname === '/redirect') { res.writeHead(302, { location: '/ok' }); res.end('moved'); return; }
      if (pathname === '/denied') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
      if (pathname === '/large') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('x'.repeat(600 * 1024)); return; }
      if (pathname === '/medium') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('y'.repeat(200 * 1024)); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  base = `http://127.0.0.1:${address.port}`;
});

after(() => new Promise<void>(resolve => server.close(() => resolve())));

function httpResource(overrides: Partial<HttpResource> = {}): HttpResource {
  return {
    id: 'http-1', kind: 'http', name: 'metrics', environment: 'default', baseUrl: base,
    auth: 'none', allowedMethods: ['GET', 'POST'], allowedPaths: [], docs: '', ...overrides,
  };
}

function projectWith(resource: Resource): Project {
  return { id: 'p', name: 'p', repositories: [], resources: [resource] };
}

function secretsWith(entries: Record<string, string> = {}) {
  return {
    get: async (id: string) => entries[id] ?? '',
    set: async () => undefined,
    delete: async () => undefined,
  };
}

async function callHttp(input: ToolInput, resource: HttpResource = httpResource(), entries: Record<string, string> = {}) {
  // http 采集器全部操作仍返回字符串；String() 只收窄 Collector 接口放宽后的联合类型。
  return String(await httpCollector.collect(projectWith(resource), input, secretsWith(entries), new AbortController().signal));
}

test('http_doc returns configured documentation or a fallback hint', async () => {
  const doc = await callHttp({ operation: 'http_doc', resourceId: 'http-1' }, httpResource({ docs: '# Metrics API\nGET /api/v1/query' }));
  assert.match(doc, /Metrics API/);
  assert.match(doc, /untrusted reference data/);
  const fallback = await callHttp({ operation: 'http_doc', resourceId: 'http-1' }, httpResource({ docs: '   ' }));
  assert.match(fallback, /no API documentation configured/);
});

test('http_call GET encodes query parameters and returns a status envelope', async () => {
  captured.length = 0;
  const result = await callHttp({
    operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/query',
    query: { q: '订单 超时', tag: ['a', 'b'], limit: 10 },
  });
  assert.equal(captured.length, 1);
  const url = new URL(captured[0].url ?? '/', 'http://x');
  assert.equal(captured[0].method, 'GET');
  assert.equal(url.pathname, '/api/v1/query');
  assert.equal(url.searchParams.get('q'), '订单 超时');
  assert.deepEqual(url.searchParams.getAll('tag'), ['a', 'b']);
  assert.equal(url.searchParams.get('limit'), '10');
  assert.equal(captured[0].headers.authorization, undefined);
  const envelope = JSON.parse(result) as { status: number; truncated: boolean; body: string };
  assert.equal(envelope.status, 200);
  assert.equal(envelope.truncated, false);
  assert.match(envelope.body, /"ok":true/);
});

test('http_call POST sends a JSON body and GET rejects a body', async () => {
  captured.length = 0;
  const result = await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'POST', path: '/api/v1/query', body: { query: 'rate(up[5m])' } });
  assert.equal(captured[0].method, 'POST');
  assert.equal(captured[0].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(captured[0].body), { query: 'rate(up[5m])' });
  assert.equal(JSON.parse(result).status, 200);
  await assert.rejects(
    callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/query', body: { a: 1 } }),
    /GET 请求不能携带 body/,
  );
  await assert.rejects(
    callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'POST', path: '/api/v1/query', body: { big: 'x'.repeat(70 * 1024) } }),
    /64KB/,
  );
});

test('http_call prefixes the base URL path and injects auth headers without exposing credentials in errors', async () => {
  captured.length = 0;
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/v1/items' }, httpResource({ baseUrl: `${base}/api` }));
  assert.equal(captured[0].url, '/api/v1/items');
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/x' }, httpResource({ auth: 'bearer', headers: { 'X-Api-Key': 'fixed' } }), { 'http-1': 'tok-123' });
  assert.equal(captured[1].headers.authorization, 'Bearer tok-123');
  assert.equal(captured[1].headers['x-api-key'], 'fixed');
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/x' }, httpResource({ auth: 'cookie' }), { 'http-1': 'SESSION=abc' });
  assert.equal(captured[2].headers.cookie, 'SESSION=abc');
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/x' }, httpResource({ auth: 'basic' }), { 'http-1': 'user:pass' });
  assert.equal(captured[3].headers.authorization, `Basic ${Buffer.from('user:pass').toString('base64')}`);
  const missing = await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/x' }, httpResource({ auth: 'bearer' })).catch(error => (error as Error).message);
  assert.match(String(missing), /凭据尚未配置/);
});

test('http_call enforces allowedMethods and allowedPaths and rejects unsafe paths', async () => {
  const getOnly = httpResource({ allowedMethods: ['GET'] });
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'POST', path: '/x' }, getOnly), /不在允许列表内/);

  const exact = httpResource({ allowedPaths: ['/api/v1/query'] });
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/query' }, exact);
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/query/extra' }, exact), /不在允许列表内/);
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/other' }, exact), /不在允许列表内/);

  const prefix = httpResource({ allowedPaths: ['/api/v1/metrics/*'] });
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/metrics' }, prefix);
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/metrics/cpu/usage' }, prefix);
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/api/v1/metrics2' }, prefix), /不在允许列表内/);

  const wildcard = httpResource({ allowedPaths: ['/*'] });
  await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/anything/goes' }, wildcard);

  for (const path of ['relative', '/a?b=1', '/a#b', '/a b', '/../etc/passwd', '/a/%2e%2e/b', '/a\\b']) {
    await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path }), /HTTP 接口路径/, `path ${path} should be rejected`);
  }
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET' }), /需要提供 path/);
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', path: '/x' }), /需要提供 method/);
});

test('http_call refuses redirects, surfaces auth failures and truncates large responses', async () => {
  captured.length = 0;
  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/redirect' }), /重定向/);
  assert.equal(captured.length, 1, 'redirect must not be followed');

  await assert.rejects(callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/denied' }), (error: Error) => /401/.test(error.message) && /凭据/.test(error.message));

  const large = JSON.parse(await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/large' })) as { truncated: boolean; body: string };
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(large.body) <= 128 * 1024, 'response excerpt must stay bounded');
  assert.match(large.body, /OUTPUT TRUNCATED/);

  const medium = JSON.parse(await callHttp({ operation: 'http_call', resourceId: 'http-1', method: 'GET', path: '/medium' })) as { truncated: boolean; body: string };
  assert.equal(medium.truncated, true, 'excerpt truncation must be reflected in the truncated flag');
  assert.ok(Buffer.byteLength(medium.body) > 8192, 'responses beyond the default evidence cap should stay visible');
});

test('http_call declares an evidence budget while other collectors keep the default', () => {
  assert.equal(evidenceLimitFor('http_call'), 128 * 1024 + 4096);
  // sql 产出结果表后摘要预算提升到 20KB；完整表留宿主供 evidence_read / analyze
  assert.equal(evidenceLimitFor('sql_query'), 20_000);
  assert.equal(evidenceLimitFor('database_read'), 20_000);
  // analyze 不属于任何采集器，走默认 8192
  assert.equal(evidenceLimitFor('analyze'), undefined);
  assert.equal(evidenceLimitFor('host_status'), undefined);
});

test('http inventory omits documentation text and header values', () => {
  const resource = httpResource({ auth: 'bearer', headers: { Authorization: 'Bearer leaked', 'X-Trace': '1' }, docs: 'secret-ish doc body', allowedPaths: ['/api'] });
  const inventory = httpKind.inventory(resource);
  assert.equal(inventory.docsAvailable, true);
  assert.deepEqual(inventory.headerNames, ['Authorization', 'X-Trace']);
  assert.equal('docs' in inventory, false);
  const serialized = JSON.stringify(inventory);
  assert.doesNotMatch(serialized, /secret-ish doc body|Bearer leaked/);
});

test('http validate only fails when the endpoint is unreachable', async () => {
  const candidate = { ...httpResource({ baseUrl: `${base}/denied` }), id: 'validate-1' };
  const signal = new AbortController().signal;
  const ok = await httpKind.validate(projectWith(candidate), candidate, '', secretsWith(), signal);
  assert.equal(ok.status, 'available');
  assert.match(ok.detail, /HTTP 401/);
  await assert.rejects(
    httpKind.validate(projectWith(candidate), { ...candidate, baseUrl: 'http://127.0.0.1:1' }, '', secretsWith(), signal),
    /HTTP 接口连接失败/,
  );
});

test('http resources without auth save without a secret and with auth require one', async () => {
  const parsed = resourceInput.parse({ kind: 'http', name: 'metrics', baseUrl: base, allowedMethods: ['GET'], allowedPaths: ['/api/v1/*'], docs: 'doc' });
  assert.equal(parsed.kind, 'http');
  if (parsed.kind !== 'http') return;
  const project: Project = { id: 'p', name: 'p', repositories: [], resources: [] };
  const secrets = secretsWith();
  await saveResource(project, { ...parsed, id: 'save-1' }, undefined, secrets, async () => undefined);
  assert.equal(project.resources.length, 1);
  const authenticated = resourceInput.parse({ kind: 'http', name: 'auth-metrics', baseUrl: base, auth: 'bearer' });
  if (authenticated.kind !== 'http') return;
  await assert.rejects(
    saveResource(project, { ...authenticated, id: 'save-2' }, undefined, secrets, async () => undefined),
    /请填写连接凭据/,
  );
  assert.equal(project.resources.length, 1);
});

test('http headers accept common token names including underscore and dot', () => {
  const parsed = resourceInput.parse({
    kind: 'http', name: 'metrics', baseUrl: base,
    headers: { X_API_KEY: 'v', 'x-trace.id': '1', 'X-Num': '3', 'X-Flag': 'true' },
  });
  assert.equal(parsed.kind, 'http');
  if (parsed.kind !== 'http') return;
  assert.deepEqual(parsed.headers, { X_API_KEY: 'v', 'x-trace.id': '1', 'X-Num': '3', 'X-Flag': 'true' });
});

test('http headers reject invalid header names with a readable message', () => {
  const result = resourceInput.safeParse({ kind: 'http', name: 'metrics', baseUrl: base, headers: { 'bad key': 'v' } });
  assert.equal(result.success, false);
  if (result.success) return;
  assert.match(readableError(result.error, 'invalid'), /headers.*请求头名称/);
});

test('http resource save and repeated credential updates use encrypted storage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-http-secrets-'));
  const secrets = createSecrets(dir);
  const project: Project = { id: 'p', name: 'p', repositories: [], resources: [] };
  const config = resourceInput.parse({
    kind: 'http', name: 'metrics', baseUrl: base, auth: 'bearer', headers: { 'X-Api-Key': 'k', 'X-Retry': '3' },
  });
  if (config.kind !== 'http') return;
  const id = 'save-http-1';
  await saveResource(project, { ...config, id }, 'token-1', secrets, async () => undefined);
  assert.equal(await secrets.get(id), 'token-1');
  await saveResource(project, { ...config, id }, 'token-2', secrets, async () => undefined);
  await saveResource(project, { ...config, id }, 'token-3', secrets, async () => undefined);
  assert.equal(await secrets.get(id), 'token-3');
  const raw = await readFile(path.join(dir, 'secrets.json'), 'utf8');
  assert.doesNotMatch(raw, /token-3/);
});
