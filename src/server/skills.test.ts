import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectSkill, Resource } from '../shared/contracts.js';
import { readProjectSkill, skillCatalog, skillsPromptSection } from './skills.js';

const projectSkill = (patch: Partial<ProjectSkill>): ProjectSkill => ({
  id: '11111111-1111-4111-8111-111111111111', name: 'mysql-slow-query', description: 'proj desc', content: 'proj body', ...patch,
});

const baseResource = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'res', environment: 'default' };
const sshRes: Resource = { ...baseResource, kind: 'ssh', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [] };
const mysqlRes: Resource = { ...baseResource, kind: 'mysql', host: '127.0.0.1', port: 3306, username: 'reader', database: 'app' };
const redisRes: Resource = { ...baseResource, kind: 'redis', mode: 'standalone', host: '127.0.0.1', port: 6379 };
const dockerNoSsh: Resource = { ...baseResource, kind: 'docker', transport: 'socket', socketPath: '/var/run/docker.sock', containers: [], logFiles: [] };
const dockerWithSsh: Resource = { ...dockerNoSsh, ssh: { host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'b'.repeat(43)}` } };
const vllmRes: Resource = { ...baseResource, kind: 'runtime', host: '127.0.0.1', port: 8000, provider: 'vllm-metrics', scheme: 'http', basePath: '/metrics', auth: 'none' };
const pprofRes: Resource = { ...baseResource, kind: 'runtime', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none' };
const nginxRes: Resource = { ...baseResource, kind: 'nginx', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'c'.repeat(43)}`, logFiles: [], nginxBinary: 'nginx' };

test('catalog lists all builtin skills without content when unfiltered', () => {
  const catalog = skillCatalog({});
  assert.equal(catalog.length, 14);
  for (const item of catalog) {
    assert.equal(item.source, 'builtin');
    assert.equal('content' in item, false);
  }
});

test('project skill with the same name overrides the builtin entry in catalog and reads', () => {
  const skill = projectSkill({});
  const catalog = skillCatalog({ skills: [skill] });
  assert.equal(catalog.length, 14);
  const overridden = catalog.find(item => item.name === 'mysql-slow-query');
  assert.deepEqual(overridden, { id: skill.id, name: 'mysql-slow-query', description: 'proj desc', source: 'project' });
  assert.match(readProjectSkill({ skills: [skill] }, 'mysql-slow-query'), /proj body/);
});

test('data mode includes only data-dedicated builtin skills for SQL resources and keeps project-defined skills', () => {
  assert.deepEqual(skillCatalog({}, { mode: 'data', resources: [sshRes] }), []);
  assert.equal(skillsPromptSection({}, { mode: 'data', resources: [sshRes] }), '');
  assert.deepEqual(
    skillCatalog({}, { mode: 'data', resources: [mysqlRes, sshRes] }).map(item => item.name),
    ['large-table-safe-aggregation'],
  );

  const custom = projectSkill({ name: 'revenue-metric-check', description: 'custom metric query', content: '## Workflow\n1. Query' });
  const catalog = skillCatalog({ skills: [custom] }, { mode: 'data', resources: [mysqlRes] });
  assert.deepEqual(catalog.map(item => item.name), ['large-table-safe-aggregation', 'revenue-metric-check']);
  assert.match(skillsPromptSection({ skills: [custom] }, { mode: 'data', resources: [mysqlRes] }), /revenue-metric-check/);
});

test('incident/general catalog filters builtin skills by enabled resources and runtime provider', () => {
  const mysqlOnly = skillCatalog({}, { mode: 'incident', resources: [mysqlRes] }).map(item => item.name);
  assert.deepEqual(mysqlOnly, ['app-config-missing', 'app-exception', 'db-connection-auth', 'mysql-slow-query', 'db-lock-deadlock']);

  const vllmNames = skillCatalog({}, { mode: 'incident', resources: [vllmRes] }).map(item => item.name);
  assert.ok(vllmNames.includes('vllm-inference-pressure'));
  assert.equal(vllmNames.includes('go-runtime-pprof'), false);

  const pprofNames = skillCatalog({}, { mode: 'general', resources: [pprofRes] }).map(item => item.name);
  assert.ok(pprofNames.includes('go-runtime-pprof'));
  assert.equal(pprofNames.includes('vllm-inference-pressure'), false);

  const dockerOnlyNames = skillCatalog({}, { mode: 'incident', resources: [dockerNoSsh] }).map(item => item.name);
  assert.ok(dockerOnlyNames.includes('container-k8s-unhealthy'));
  assert.equal(dockerOnlyNames.includes('host-resource-pressure'), false);

  const dockerSshNames = skillCatalog({}, { mode: 'incident', resources: [dockerWithSsh] }).map(item => item.name);
  assert.ok(dockerSshNames.includes('container-k8s-unhealthy'));
  assert.ok(dockerSshNames.includes('host-resource-pressure'));

  const nginxNames = skillCatalog({}, { mode: 'incident', resources: [nginxRes] }).map(item => item.name);
  assert.ok(nginxNames.includes('nginx-upstream-error'));
  assert.equal(nginxNames.includes('redis-memory-pressure'), false);
});

test('project skill remains visible even when its overridden builtin resource is absent', () => {
  const skill = projectSkill({});
  const catalog = skillCatalog({ skills: [skill] }, { mode: 'incident', resources: [redisRes] });
  assert.ok(catalog.some(item => item.name === 'mysql-slow-query' && item.source === 'project'));
  assert.ok(catalog.some(item => item.name === 'redis-memory-pressure' && item.source === 'builtin'));
});

test('readProjectSkill resolves builtin by id and wraps guidance as non-evidence', () => {
  const text = readProjectSkill({}, 'builtin-redis-memory-pressure');
  assert.match(text, /<skill id="builtin-redis-memory-pressure"/);
  assert.match(text, /not evidence/);
});

test('readProjectSkill reports unknown skill with available options', () => {
  assert.throws(() => readProjectSkill({}, 'nope'), /Unknown skill/);
});

test('prompt section lists catalog names and guidance without skill body', () => {
  const section = skillsPromptSection({});
  assert.match(section, /skill_read/);
  assert.match(section, /mysql-slow-query/);
  assert.match(section, /builtin-app-config-missing/);
  assert.match(section, /After inventory/);
  assert.equal(section.includes('## Workflow'), false);
});

test('prompt section states it is distinct from project knowledge facts', () => {
  const section = skillsPromptSection({});
  assert.match(section, /distinct from project knowledge facts/);
  assert.match(section, /do not repeat always-on facts from project knowledge as skill steps/);
});
