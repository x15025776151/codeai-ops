import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { Project, Skill, SkillBinding } from '../shared/contracts.js';
import { callSkillHttp, loadSkillInstructions, skillCatalogFor, skillSecretId, type SkillCall } from './skillRuntime.js';

const skill: Skill = {
  id: '11111111-1111-4111-8111-111111111111', name: 'demo-metrics', description: 'metrics', createdAt: '2026-01-01T00:00:00.000Z',
  instructions: '# Demo\nUse SQL.',
  inputs: {
    type: 'object',
    properties: {
      appid: { type: 'string', scope: 'environment', required: true, title: 'APPID' },
      cluster: { type: 'string', scope: 'environment', enum: ['aegis', 'aegis-prod'] },
      range: { type: 'string', scope: 'query', default: '1h' },
    },
  },
  capabilities: [{ id: 'query', type: 'http-json', auth: 'cookie' }],
};

function binding(overrides: Partial<SkillBinding> = {}): SkillBinding {
  return {
    id: '22222222-2222-4222-8222-222222222222', environment: 'prod', skillId: skill.id,
    params: { appid: 'app-1', cluster: 'aegis' },
    http: { capabilityId: 'query', url: 'http://127.0.0.1:1/unused', headers: { 'x-org-id': '7' } },
    secretConfigured: true,
    ...overrides,
  };
}

function project(bindings: SkillBinding[]): Project {
  return { id: '33333333-3333-4333-8333-333333333333', name: 'p', repositories: [], resources: [], skillBindings: bindings };
}

const secrets = (value: string) => ({ get: async () => value, set: async () => undefined, delete: async () => undefined });

test('catalog only exposes enabled bindings for the selected environment', () => {
  const library = new Map([[skill.id, skill]]);
  const prod = binding();
  const disabled = binding({ id: '44444444-4444-4444-8444-444444444444', environment: 'prod', enabled: false });
  const testBinding = binding({ id: '55555555-5555-4555-8555-555555555555', environment: 'test' });
  assert.deepEqual(skillCatalogFor(project([prod, disabled, testBinding]), 'prod', library).map(item => item.binding.id), [prod.id]);
  assert.equal(skillCatalogFor(project([prod]), 'test', library).length, 0);
});

test('loads skill instructions with fixed parameters and host capability guidance', () => {
  const catalog = skillCatalogFor(project([binding()]), 'prod', new Map([[skill.id, skill]]));
  const text = loadSkillInstructions(catalog, 'demo-metrics');
  assert.match(text, /Use SQL/);
  assert.match(text, /"appid":"app-1"/);
  assert.match(text, /ops_skill_http/);
  assert.match(text, /no shell, curl/);
});

test('calls the configured endpoint with host-injected headers and secret', async () => {
  let received: { cookie?: string; org?: string; body?: string } = {};
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      received = { cookie: request.headers.cookie, org: request.headers['x-org-id'] as string, body: Buffer.concat(chunks).toString() };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ results: { A: { frames: [] } }, echo: 'ok' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  try {
    const entry = binding({ http: { capabilityId: 'query', url: `http://127.0.0.1:${address.port}/ds/query`, headers: { 'x-org-id': '7' } } });
    const catalog = skillCatalogFor(project([entry]), 'prod', new Map([[skill.id, skill]]));
    const call: Extract<SkillCall, { type: 'http' }> = { type: 'http', skill: 'demo-metrics', capability: 'query', params: { range: '15m' }, body: { queries: [] } };
    const result = await callSkillHttp(catalog, call, secrets('SESSION=abc'), new AbortController().signal);
    assert.match(result, /"echo":"ok"/);
    assert.equal(received.cookie, 'SESSION=abc');
    assert.equal(received.org, '7');
    assert.equal(received.body, '{"queries":[]}');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('rejects overrides of environment parameters and unconfigured secrets', async () => {
  const entry = binding({ http: { capabilityId: 'query', url: 'http://127.0.0.1:1/ds/query' } });
  const catalog = skillCatalogFor(project([entry]), 'prod', new Map([[skill.id, skill]]));
  const base: Extract<SkillCall, { type: 'http' }> = { type: 'http', skill: 'demo-metrics', capability: 'query', body: { queries: [] } };
  await assert.rejects(() => callSkillHttp(catalog, { ...base, params: { appid: 'other' } }, secrets('x'), new AbortController().signal), /环境固定参数/);
  const noSecret = skillCatalogFor(project([binding({ id: '66666666-6666-4666-8666-666666666666' })]), 'prod', new Map([[skill.id, skill]]));
  const missing = { get: async () => { throw new Error('Secret not found'); }, set: async () => undefined, delete: async () => undefined };
  await assert.rejects(() => callSkillHttp(noSecret, base, missing, new AbortController().signal), /凭据尚未配置/);
  assert.equal(skillSecretId(entry.id), `skill-binding:${entry.id}`);
});

test('maps 401 to a credential update message and refuses redirects', async () => {
  let mode: '401' | '302' = '401';
  const server = createServer((_request, response) => {
    if (mode === '401') { response.statusCode = 401; response.end('Unauthorized'); }
    else { response.statusCode = 302; response.setHeader('location', 'http://example.com'); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  try {
    const entry = binding({ http: { capabilityId: 'query', url: `http://127.0.0.1:${address.port}/ds/query` } });
    const catalog = skillCatalogFor(project([entry]), 'prod', new Map([[skill.id, skill]]));
    const call: Extract<SkillCall, { type: 'http' }> = { type: 'http', skill: 'demo-metrics', capability: 'query', body: {} };
    await assert.rejects(() => callSkillHttp(catalog, call, secrets('x'), new AbortController().signal), /更新该技能的凭据/);
    mode = '302';
    await assert.rejects(() => callSkillHttp(catalog, call, secrets('x'), new AbortController().signal), /重定向/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
