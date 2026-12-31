import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANALYZE_ACTIONS, ANALYZE_INPUT_JSON_SCHEMA, LEGACY_EVIDENCE_OPERATIONS, REPORT_OUTPUT_JSON_SCHEMAS, RUN_MODES, SCRIPT_INPUT_JSON_SCHEMA, TOOL_OPERATIONS, evidenceOperation, reportOutputJsonSchemaFor, reportSchema, resourceInput, type Resource } from '../shared/contracts.js';
import { RUNTIME_PROVIDER_IDS, RUNTIME_PROVIDERS } from '../shared/runtime.js';
import { dockerReadActionNames } from '../shared/docker.js';
import { k8sReadActionNames } from '../shared/kubernetes.js';
import { COLLECTORS, findRemoteCollector } from './collectors/index.js';
import { RESOURCE_KINDS, inventoryEntry, normalizeResource, publicResource } from './resourceKinds/index.js';
import { SCENARIOS, scenarioFor } from './scenarios.js';
import { agentSystemPrompt, buildPrompt } from './prompts.js';
import { getRuntimeProvider } from './runtimeProviders.js';

const base = { id: '11111111-1111-4111-8111-111111111111', name: 'res', environment: 'default' };
const fixtures: Resource[] = [
  { ...base, kind: 'ssh', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: ['/var/log/app.log'], units: [] },
  { ...base, kind: 'mysql', host: '127.0.0.1', port: 3306, username: 'reader', database: 'orders' },
  { ...base, kind: 'postgresql', host: '127.0.0.1', port: 5432, username: 'reader', database: 'orders', schema: 'orders' },
  { ...base, kind: 'redis', mode: 'standalone', host: '127.0.0.1', port: 6379 },
  { ...base, kind: 'runtime', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none' },
  { ...base, kind: 'kubernetes', host: '127.0.0.1', port: 443, api: 'dashboard', scheme: 'https', basePath: '', namespace: 'default', workloads: [], logFiles: [] },
  { ...base, kind: 'docker', transport: 'socket', socketPath: '/var/run/docker.sock', containers: [], logFiles: [] },
  { ...base, kind: 'http', baseUrl: 'https://metrics.example/api', auth: 'none', allowedMethods: ['GET', 'POST'], allowedPaths: [], docs: 'doc' },
  { ...base, kind: 'grafana', baseUrl: 'https://grafana.example.com', auth: 'bearer', allowedDashboards: [], allowedDatasources: [] },
  { ...base, kind: 'nginx', host: '127.0.0.1', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, stubStatusPort: 8090, stubStatusPath: '/stub_status', logFiles: ['/var/log/nginx/error.log'], nginxBinary: 'nginx' },
  { ...base, kind: 'skywalking', baseUrl: 'http://oap.example.com:12800', auth: 'none' },
  { ...base, kind: 'prometheus', baseUrl: 'http://prom.example.com:9090', auth: 'none' },
  { ...base, kind: 'kafka', brokers: [{ host: '10.0.0.10', port: 9092 }], auth: 'none', tls: false, allowPeek: true },
];

type UnionNode = { options?: UnionNode[]; shape?: { kind?: { value?: string } } };

function collectKinds(node: UnionNode): string[] {
  if (Array.isArray(node.options)) return node.options.flatMap(collectKinds);
  return typeof node.shape?.kind?.value === 'string' ? [node.shape.kind.value] : [];
}

function resourceInputKinds(): string[] {
  return [...new Set(collectKinds(resourceInput as unknown as UnionNode))].sort();
}

test('resourceInput kinds match RESOURCE_KINDS registry', () => {
  assert.deepEqual(resourceInputKinds(), Object.keys(RESOURCE_KINDS).sort());
  assert.deepEqual(fixtures.map(fixture => fixture.kind).sort(), Object.keys(RESOURCE_KINDS).sort());
});

test('every resource kind module is complete', () => {
  for (const [key, module] of Object.entries(RESOURCE_KINDS)) {
    assert.equal(module.kind, key);
    for (const required of ['id', 'kind', 'name', 'environment']) assert.ok(module.publicKeys.includes(required), `${key} publicKeys 缺少 ${required}`);
    assert.equal(typeof module.validate, 'function', `${key} validate`);
    assert.equal(typeof module.inventory, 'function', `${key} inventory`);
    assert.equal(typeof module.normalize, 'function', `${key} normalize`);
  }
});

test('collectors cover every tool operation exactly once (inventory, evidence_read, skill_read, data_catalog_read and memory_read are host-local branches)', () => {
  const operations = COLLECTORS.flatMap(collector => collector.operations);
  assert.equal(new Set(operations).size, operations.length);
  assert.deepEqual([...operations, 'inventory', 'evidence_read', 'skill_read', 'data_catalog_read', 'memory_read'].sort(), [...TOOL_OPERATIONS].sort());
  for (const legacy of LEGACY_EVIDENCE_OPERATIONS) {
    assert.ok((evidenceOperation.options as readonly string[]).includes(legacy), `legacy ${legacy} kept for historical runs`);
    assert.ok(!(TOOL_OPERATIONS as readonly string[]).includes(legacy as never), `legacy ${legacy} excluded from tool input`);
  }
});

test('analyze tool contract is exported from zod and covers filter, aggregate and compare', () => {
  assert.deepEqual([...ANALYZE_ACTIONS], ['filter', 'aggregate', 'compare']);
  const analyzeProperties = ANALYZE_INPUT_JSON_SCHEMA.properties as Record<string, unknown>;
  assert.ok(analyzeProperties.evidenceId, 'analyze schema exposes evidenceId');
  // 不走 toolInput 校验，但必须出现在证据操作集合里，才能被 report 的 evidenceIds 引用链覆盖
  assert.ok((evidenceOperation.options as readonly string[]).includes('analyze'));
  assert.ok(!(TOOL_OPERATIONS as readonly string[]).includes('analyze'), 'analyze must not be a collect operation');
  // sql / grafana 产出结果表，必须在模型可见的工具描述里说明可被 analyze 复用
  assert.match(COLLECTORS.find(collector => collector.id === 'sql')!.describeTool(), /evidence_read paging and analyze/);
  assert.match(COLLECTORS.find(collector => collector.id === 'grafana')!.describeTool(), /analyze tool/);
  assert.match(COLLECTORS.find(collector => collector.id === 'prometheus')!.describeTool(), /analyze tool/);
  assert.match(COLLECTORS.find(collector => collector.id === 'kafka')!.describeTool(), /evidence_read and analyze/);
});

test('script tool contract is exported from zod and excluded from collect TOOL_OPERATIONS', () => {
  const scriptProperties = SCRIPT_INPUT_JSON_SCHEMA.properties as Record<string, unknown>;
  assert.ok(scriptProperties.code, 'script schema exposes code');
  assert.ok((evidenceOperation.options as readonly string[]).includes('script'));
  assert.ok(!(TOOL_OPERATIONS as readonly string[]).includes('script'), 'script must not be a collect operation');
});

test('collectors have unique ids and descriptions', () => {
  const ids = COLLECTORS.map(collector => collector.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const collector of COLLECTORS) {
    assert.ok(collector.operations.length > 0, `${collector.id} operations`);
    assert.ok(collector.describe().trim().length > 0, `${collector.id} describe`);
    assert.ok(collector.describeTool().trim().length > 0, `${collector.id} describeTool`);
  }
});

test('remote collector routing covers each resource kind', () => {
  const expected: Array<[Resource['kind'], (typeof TOOL_OPERATIONS)[number]]> = [
    ['ssh', 'host_status'], ['mysql', 'database_status'], ['postgresql', 'database_status'],
    ['redis', 'redis_status'], ['runtime', 'runtime_status'], ['kubernetes', 'k8s_status'], ['docker', 'docker_status'], ['http', 'http_doc'], ['grafana', 'grafana_status'], ['nginx', 'nginx_status'], ['skywalking', 'skywalking_status'], ['prometheus', 'prometheus_status'], ['kafka', 'kafka_status'],
  ];
  for (const [kind, operation] of expected) {
    const fixture = fixtures.find(resource => resource.kind === kind)!;
    assert.ok(findRemoteCollector(fixture, operation), `${kind} -> ${operation} 未命中采集器`);
  }
});

test('scenarios registry matches RUN_MODES', () => {
  assert.deepEqual(Object.keys(SCENARIOS).sort(), [...RUN_MODES].sort());
  for (const mode of RUN_MODES) {
    const scenario = scenarioFor(mode);
    assert.equal(scenario.id, mode);
    for (const field of ['role', 'initialStrategy', 'followupLead', 'followupRules', 'modeRules', 'reportSchemaPrompt', 'reportStyle', 'reportMeaning', 'repairFields', 'followupClosing', 'subject', 'originalLabel', 'turnLabel', 'failurePlaceholder', 'failureFallback'] as const) {
      assert.ok(typeof scenario[field] === 'string' && scenario[field].trim().length > 0, `${mode}.${field}`);
    }
    assert.ok(scenario.summaryLabels.findings.trim().length > 0, `${mode}.summaryLabels.findings`);
  }
});

test('per-mode report output schemas trim irrelevant fields and stay compatible with reportSchema', () => {
  assert.deepEqual(Object.keys(REPORT_OUTPUT_JSON_SCHEMAS).sort(), [...RUN_MODES].sort());
  const incidentProps = reportOutputJsonSchemaFor('incident').properties as Record<string, Record<string, unknown>>;
  const generalProps = reportOutputJsonSchemaFor('general').properties as Record<string, Record<string, unknown>>;
  const dataProps = reportOutputJsonSchemaFor('data').properties as Record<string, Record<string, unknown>>;

  assert.ok(incidentProps.changeDrafts && incidentProps.nextSteps);
  assert.equal(generalProps.nextSteps, undefined, 'general mode omits nextSteps');
  assert.ok(generalProps.changeDrafts);
  assert.equal(dataProps.changeDrafts, undefined, 'data mode omits changeDrafts');
  assert.ok(dataProps.nextSteps);

  const incidentDraftProps = ((incidentProps.changeDrafts.items as Record<string, unknown>).properties) as Record<string, Record<string, unknown>>;
  assert.ok(incidentDraftProps.kind, 'incident changeDraft includes kind');
  assert.ok(typeof incidentDraftProps.proposal.description === 'string' && incidentDraftProps.proposal.description.length > 0);
  assert.ok(typeof incidentDraftProps.impact.description === 'string' && incidentDraftProps.impact.description.length > 0);

  // 按模式裁剪后的报告 JSON 经 reportSchema 解析后自动补齐空数组
  const parsedGeneral = reportSchema.parse({ summary: '结论', findings: [], gaps: [], changeDrafts: [] });
  assert.deepEqual(parsedGeneral.nextSteps, []);
  const parsedData = reportSchema.parse({ summary: '100 单', findings: [], gaps: [], nextSteps: [] });
  assert.deepEqual(parsedData.changeDrafts, []);
});

test('prompts are driven by scenario specs', () => {
  const baseInput = { symptom: '问题', repositories: [], environment: 'default', projectKnowledge: '', skillsCatalog: '', userMessage: '问题', isFollowup: false, history: '[]', lastReport: null, previousEvidence: [] };
  for (const mode of RUN_MODES) {
    const scenario = scenarioFor(mode);
    const system = agentSystemPrompt(mode);
    assert.ok(system.includes(scenario.role), `${mode} system lacks role`);
    assert.ok(system.includes(scenario.initialStrategy), `${mode} system lacks initialStrategy`);
    assert.ok(system.includes(scenario.reportSchemaPrompt), `${mode} system lacks reportSchemaPrompt`);
    assert.ok(system.includes(scenario.reportStyle), `${mode} system lacks reportStyle`);
    assert.ok(system.includes(scenario.reportMeaning), `${mode} system lacks reportMeaning`);
    assert.ok(buildPrompt({ ...baseInput, mode }).includes(`${scenario.subject}:`), `${mode} first prompt lacks subject`);
    assert.ok(buildPrompt({ ...baseInput, mode, isFollowup: true }).includes(scenario.followupLead), `${mode} followup prompt lacks followupLead`);
  }
  const dataSystem = agentSystemPrompt('data', fixtures);
  assert.match(dataSystem, /sql_chunked_query/);
  assert.equal(dataSystem.includes('k8s_status'), false, 'data mode trims unrelated k8s collector guide');
  assert.equal(dataSystem.includes('nginx_status'), false, 'data mode trims unrelated nginx collector guide');
});

test('runtime providers registry is consistent', () => {
  assert.deepEqual(Object.keys(RUNTIME_PROVIDERS).sort(), [...RUNTIME_PROVIDER_IDS].sort());
  for (const id of RUNTIME_PROVIDER_IDS) {
    const provider = getRuntimeProvider(id);
    const meta = RUNTIME_PROVIDERS[id];
    assert.equal(provider.id, id);
    assert.equal(provider.label, meta.label);
    assert.ok(meta.actions.length > 0, `${id} actions`);
    assert.ok(meta.actions.every(action => action.name.trim().length > 0 && action.summary.trim().length > 0), `${id} action summary`);
  }
});

test('docker and k8s action lists are consistent', () => {
  const docker = dockerReadActionNames();
  const k8s = k8sReadActionNames();
  assert.equal(new Set(docker).size, docker.length);
  assert.equal(new Set(k8s).size, k8s.length);
  const dockerFixture = fixtures.find(resource => resource.kind === 'docker')!;
  const k8sFixture = fixtures.find(resource => resource.kind === 'kubernetes')!;
  assert.deepEqual(inventoryEntry(dockerFixture).actions, docker);
  assert.deepEqual(inventoryEntry(k8sFixture).actions, k8s);
});

test('docker inventory exposes embedded SSH host facts and no jump-host reference', () => {
  const ssh = { host: '10.0.0.5', port: 2222, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}` };
  const dockerWithSsh: Resource = { ...base, kind: 'docker', transport: 'socket', socketPath: '/var/run/docker.sock', ssh, containers: [], logFiles: [] };
  const inventory = inventoryEntry(dockerWithSsh);
  assert.equal(inventory.host, '10.0.0.5');
  assert.equal(inventory.sshConfigured, true);
  assert.equal('via' in inventory, false);
  assert.ok(findRemoteCollector(dockerWithSsh, 'host_status'), 'docker with ssh supports host_status');
  const dockerDirect: Resource = { ...base, kind: 'docker', transport: 'tcp', host: '10.0.0.6', port: 2375, scheme: 'http', containers: [], logFiles: [] };
  assert.equal(inventoryEntry(dockerDirect).host, '10.0.0.6');
  assert.equal(inventoryEntry(dockerDirect).sshConfigured, false);
  assert.equal(findRemoteCollector(dockerDirect, 'host_status'), undefined);
});

test('inventory and publicResource follow module declarations', () => {
  for (const fixture of fixtures) {
    const inventory = inventoryEntry(fixture);
    for (const required of ['id', 'kind', 'name', 'environment']) assert.ok(required in inventory, `${fixture.kind} inventory 缺少 ${required}`);
    const published = publicResource(fixture);
    assert.deepEqual(Object.keys(published).sort(), [...RESOURCE_KINDS[fixture.kind].publicKeys].sort());
    const normalized = normalizeResource(fixture);
    assert.equal(normalized.kind, fixture.kind);
    assert.equal(normalized.environment, fixture.environment);
    const legacy = normalizeResource({ ...fixture, environment: undefined } as unknown as Resource);
    assert.equal(legacy.environment, 'default');
    const lower = normalizeResource({ ...fixture, environment: ' DEV ' } as unknown as Resource);
    assert.equal(lower.environment, 'dev');
  }
  assert.equal(inventoryEntry(fixtures.find(resource => resource.kind === 'postgresql')!).schema, 'orders');
  const k8sLegacy = normalizeResource({ ...fixtures.find(resource => resource.kind === 'kubernetes')!, api: undefined, logFiles: undefined } as unknown as Resource) as Record<string, unknown>;
  assert.equal(k8sLegacy.api, 'dashboard');
  assert.deepEqual(k8sLegacy.logFiles, []);
  const dockerLegacy = normalizeResource({ ...fixtures.find(resource => resource.kind === 'docker')!, logFiles: undefined } as unknown as Resource) as Record<string, unknown>;
  assert.deepEqual(dockerLegacy.logFiles, []);
  const redisLegacy = normalizeResource({ ...fixtures.find(resource => resource.kind === 'redis')!, mode: undefined } as unknown as Resource) as Record<string, unknown>;
  assert.equal(redisLegacy.mode, 'standalone');
  const redisCluster = { ...base, kind: 'redis', mode: 'cluster', seeds: [{ host: '10.0.0.11', port: 7000 }, { host: '10.0.0.12', port: 7000 }] } as Resource;
  const clusterInventory = inventoryEntry(redisCluster);
  assert.equal(clusterInventory.mode, 'cluster');
  assert.deepEqual(clusterInventory.seeds, [{ host: '10.0.0.11', port: 7000 }, { host: '10.0.0.12', port: 7000 }]);
  assert.equal(publicResource(redisCluster).mode, 'cluster');
});
