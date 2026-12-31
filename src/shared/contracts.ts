import { z } from 'zod';
import { runtimeDefaultBasePath, type RuntimeProviderId } from './runtime.js';
import { K8S_API_TYPES } from './kubernetes.js';
import { RUN_MODES, jsonSchemaOf, type Report, type RunMode } from './reportContract.js';
import { sqlChunkedSpecSchema } from './sqlChunked.js';
import type { ProjectDataCatalog } from './dataCatalog.js';
import type { InjectedMemoryRef, MemoryPolicy, ProjectMemory, RunMemoryExtractionSummary } from './memory.js';
import {
  DEFAULT_ENVIRONMENT,
  HTTP_HEADER_NAME_REGEX,
  environmentName,
  host,
  httpBaseUrl,
  httpHeadersSchema,
  name,
  normalizeEnvironmentName,
  port,
} from './schemaPrimitives.js';
import { prometheusResourceInput } from './prometheus.js';
import { kafkaResourceInput } from './kafka.js';

export * from './sqlChunked.js';
export * from './dataCatalog.js';
export * from './memory.js';
export * from './memoryFreshness.js';
export * from './prometheus.js';
export * from './kafka.js';
export * from './topology.js';
export * from './share.js';
export { DEFAULT_ENVIRONMENT, HTTP_HEADER_NAME_REGEX, environmentName, httpBaseUrl, normalizeEnvironmentName };

export {
  CHANGE_DRAFT_KINDS,
  REPORT_OUTPUT_JSON_SCHEMA,
  REPORT_OUTPUT_JSON_SCHEMAS,
  REPORT_OUTPUT_SCHEMAS,
  RUN_MODES,
  changeDraftSchema,
  reportOutputJsonSchemaFor,
  reportOutputSchema,
  reportSchema,
  type ChangeDraft,
  type ChangeDraftKind,
  type ChangeDraftObject,
  type Report,
  type RunMode,
} from './reportContract.js';

const logEntry = z.string().max(1024)
  .regex(/^\/[a-zA-Z0-9_./*?-]+$/)
  .refine(path => !path.split('/').includes('..'));
const commitId = z.string().trim().regex(/^[0-9a-fA-F]{7,40}$/, '生产 commit 必须是 7–40 位十六进制 SHA');
export const repositoryInput = z.object({
  name, path: z.string().min(1).max(4096), description: z.string().trim().max(500).optional(), productionCommits: z.record(environmentName, commitId).optional(),
}).strict();
export const repositoryUpdateInput = z.object({
  description: z.union([z.string().trim().max(500), z.literal('')]).optional(),
  productionCommits: z.record(environmentName, z.union([commitId, z.literal('')])).optional(),
  enabled: z.boolean().optional(),
}).strict().refine(value => value.description !== undefined || value.productionCommits !== undefined || value.enabled !== undefined, { message: '至少修改描述、生产 commit 或启用状态一项' });
export const projectInput = z.object({ name, repositories: z.array(repositoryInput).min(1).max(20) }).strict();
export const PROJECT_KNOWLEDGE_MAX = 4000;
export const projectKnowledgeInput = z.object({ knowledge: z.string().trim().max(PROJECT_KNOWLEDGE_MAX) }).strict();
export const SKILL_NAME_MAX = 60;
export const SKILL_DESCRIPTION_MAX = 200;
export const SKILL_CONTENT_MAX = 8000;
export const SKILLS_MAX = 20;
export const projectSkillInput = z.object({
  name: z.string().trim().min(1).max(SKILL_NAME_MAX),
  description: z.string().trim().min(1).max(SKILL_DESCRIPTION_MAX),
  content: z.string().trim().min(1).max(SKILL_CONTENT_MAX),
}).strict();
export type ProjectSkill = z.infer<typeof projectSkillInput> & { id: string };
export type SkillDraft = z.infer<typeof projectSkillInput>;
export type SkillRecommendation = { recommended: boolean; score: number; reasons: string[] };
export const resourceToggleInput = z.object({ enabled: z.boolean() }).strict();
const target = { name, host, port, username: name, environment: environmentName.default(DEFAULT_ENVIRONMENT) };
const sqlTarget = { ...target, via: z.uuid().optional(), database: name };
const pgSchema = z.string().trim().min(1).max(63)
  .regex(/^[A-Za-z_][A-Za-z0-9_$]*$/, 'schema 只能是 PostgreSQL 标识符（字母或下划线开头，可含数字、_、$）');
const postgresqlTarget = { ...sqlTarget, schema: pgSchema.optional() };
const redisCommon = { name, username: name.optional(), via: z.uuid().optional(), environment: environmentName.default(DEFAULT_ENVIRONMENT) };
const redisSeed = z.object({ host, port }).strict();
const redisStandaloneInput = z.object({
  kind: z.literal('redis'), mode: z.literal('standalone').default('standalone'), ...redisCommon,
  host, port, db: z.number().int().min(0).max(9999).optional(),
}).strict();
const redisClusterInput = z.object({
  kind: z.literal('redis'), mode: z.literal('cluster'), ...redisCommon,
  seeds: z.array(redisSeed).min(1).max(20)
    .refine(seeds => new Set(seeds.map(seed => `${seed.host}:${seed.port}`)).size === seeds.length, { message: '种子节点不能重复' }),
}).strict();
const runtimeBasePath = z.string().trim().min(1).max(120)
  .regex(/^\/[A-Za-z0-9_./-]*$/, '运行时诊断路径必须以 / 开头且只含安全字符')
  .refine(value => !value.split('/').includes('..'), '运行时诊断路径不能包含 ..');
const runtimeTarget = { name, host, port, username: name.optional(), via: z.uuid().optional(), environment: environmentName.default(DEFAULT_ENVIRONMENT) };
const k8sBasePath = z.string().trim().max(200)
  .regex(/^(\/[A-Za-z0-9._-]+)*$/, 'basePath 必须以 / 开头（或留空）且只含安全字符')
  .refine(value => !value.split('/').includes('..'), 'basePath 不能包含 ..')
  .default('');
const k8sNamespace = z.string().trim()
  .regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, 'namespace 必须为合法 DNS-1123 标签')
  .default('default');
const k8sWorkloadName = z.string().trim().regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/, '工作负载名称必须为合法 Kubernetes 名称');
const k8sTarget = {
  name, host, port,
  api: z.enum(K8S_API_TYPES).default('dashboard'),
  scheme: z.enum(['http', 'https']).default('https'),
  basePath: k8sBasePath,
  namespace: k8sNamespace,
  workloads: z.array(k8sWorkloadName).max(50).default([]),
  logFiles: z.array(logEntry).max(20).default([]),
  tlsServerName: z.string().trim().regex(/^[a-zA-Z0-9._-]{1,253}$/).optional(),
  caCert: z.string().trim().max(16384).optional(),
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
};
const dockerContainerName = z.string().trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, '容器名称必须为合法 Docker 容器名')
  .refine(value => !value.includes('..'), '容器名称不能包含 ..');
export const DOCKER_DEFAULT_SOCKET_PATH = '/var/run/docker.sock';
const dockerSocketPath = z.string().trim().min(1).max(512)
  .refine(value => /^\/[A-Za-z0-9_./-]*$/.test(value) || /^\\\\\.\\pipe\\[A-Za-z0-9_.-]+$/.test(value), 'socket 路径必须为绝对路径或 Windows 命名管道')
  .refine(value => !value.split('/').includes('..'), 'socket 路径不能包含 ..')
  .default(DOCKER_DEFAULT_SOCKET_PATH);
const dockerSshTarget = { host, port, username: name, fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) };
const dockerBase = {
  name,
  containers: z.array(dockerContainerName).max(50).default([]),
  logFiles: z.array(logEntry).max(20).default([]),
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  ssh: z.object(dockerSshTarget).strict().optional(),
};
const dockerSocketInput = z.object({ kind: z.literal('docker'), ...dockerBase, transport: z.literal('socket'), socketPath: dockerSocketPath }).strict();
const dockerTcpInput = z.object({
  kind: z.literal('docker'), ...dockerBase, transport: z.literal('tcp'), host, port,
  scheme: z.enum(['http', 'https']).default('http'),
  tlsServerName: z.string().trim().regex(/^[a-zA-Z0-9._-]{1,253}$/).optional(),
  caCert: z.string().trim().max(16384).optional(),
}).strict();
/** runtime 资源按 provider 区分默认 basePath：go-pprof 为 /debug/pprof，vllm-metrics 为 /metrics。 */
const runtimeSchema = <P extends RuntimeProviderId>(provider: P, defaultBasePath: string) => z.object({
  kind: z.literal('runtime'), ...runtimeTarget, provider: z.literal(provider),
  scheme: z.enum(['http', 'https']).default('http'), basePath: runtimeBasePath.default(defaultBasePath),
  auth: z.enum(['none', 'basic', 'bearer']).default('none'),
}).strict();
export const HTTP_METHODS = ['GET', 'POST'] as const;
export type HttpMethod = typeof HTTP_METHODS[number];
const httpPathPattern = z.string().trim().min(1).max(500)
  .refine(value => value.startsWith('/'), '接口路径必须以 / 开头')
  .refine(value => !/[?#\s\\]/.test(value), '接口路径不能包含 ?、#、空白或反斜杠')
  .refine(value => !value.split('/').includes('..') && !/%2e/i.test(value), '接口路径不能包含 ..')
  .refine(value => value === '/*' || !value.includes('*') || (value.endsWith('/*') && value.indexOf('*') === value.length - 1), '通配符只能写成末尾的 /*');
const httpResourceInput = z.object({
  kind: z.literal('http'),
  name,
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  baseUrl: httpBaseUrl('接口地址'),
  auth: z.enum(['none', 'bearer', 'cookie', 'basic']).default('none'),
  headers: httpHeadersSchema.optional(),
  insecureTls: z.boolean().optional(),
  caCert: z.string().trim().max(16384).optional(),
  allowedMethods: z.array(z.enum(HTTP_METHODS)).min(1).max(2).default(['GET', 'POST'])
    .refine(list => new Set(list).size === list.length, { message: '允许的方法不能重复' }),
  allowedPaths: z.array(httpPathPattern).max(50).default([]),
  docs: z.string().max(60_000).default(''),
}).strict();
const grafanaUid = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,120}$/, 'uid 只能包含字母、数字、下划线与连字符');
const grafanaResourceInput = z.object({
  kind: z.literal('grafana'),
  name,
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  baseUrl: httpBaseUrl('Grafana 地址'),
  auth: z.enum(['none', 'bearer', 'basic']).default('bearer'),
  orgId: z.number().int().min(1).max(1_000_000).optional(),
  allowedDashboards: z.array(grafanaUid).max(100).default([])
    .refine(list => new Set(list).size === list.length, { message: '看板 uid 不能重复' }),
  /** `*` 表示不校验具体数据源 uid；留空表示禁止自写查询。 */
  allowedDatasources: z.array(z.union([z.literal('*'), grafanaUid])).max(50).default([])
    .refine(list => new Set(list).size === list.length, { message: '数据源 uid 不能重复' }),
  insecureTls: z.boolean().optional(),
  caCert: z.string().trim().max(16384).optional(),
}).strict();
const nginxPathPattern = z.string().trim().min(1).max(200)
  .refine(value => value.startsWith('/'), 'stub_status 路径必须以 / 开头')
  .refine(value => !/[?#\s\\]/.test(value), 'stub_status 路径不能包含 ?、#、空白或反斜杠');
const nginxResourceInput = z.object({
  kind: z.literal('nginx'),
  name,
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  host,
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().trim().min(1).max(64),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  stubStatusPort: z.number().int().min(1).max(65535).optional(),
  stubStatusPath: nginxPathPattern.optional(),
  logFiles: z.array(logEntry).max(20).default([]),
  nginxBinary: z.string().trim().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/, 'nginx 二进制名不合法').default('nginx'),
}).strict();
const skywalkingResourceInput = z.object({
  kind: z.literal('skywalking'),
  name,
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  /** OAP 地址（go / java agent 共用同一 GraphQL 查询入口）；不含凭据，凭据走 secret。 */
  baseUrl: httpBaseUrl('SkyWalking 地址'),
  auth: z.enum(['none', 'bearer', 'basic']).default('none'),
  insecureTls: z.boolean().optional(),
  caCert: z.string().trim().max(16384).optional(),
}).strict();
const dockerInput = z.discriminatedUnion('transport', [dockerSocketInput, dockerTcpInput]);
const runtimeInput = z.discriminatedUnion('provider', [
  runtimeSchema('go-pprof', runtimeDefaultBasePath('go-pprof')),
  runtimeSchema('vllm-metrics', runtimeDefaultBasePath('vllm-metrics')),
]);
export const sshFingerprintInput = z.object({ host, port: port.default(22) }).strict();
export const resourceInput = z.union([
  z.object({ kind: z.literal('ssh'), ...target, fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/), logs: z.array(logEntry).max(20).default([]), units: z.array(z.string().regex(/^[a-zA-Z0-9_.@:-]+\.service$/)).max(20).default([]) }).strict(),
  z.object({ kind: z.literal('mysql'), ...sqlTarget }).strict(),
  z.object({ kind: z.literal('postgresql'), ...postgresqlTarget }).strict(),
  redisStandaloneInput,
  redisClusterInput,
  runtimeInput,
  z.object({ kind: z.literal('kubernetes'), ...k8sTarget }).strict(),
  dockerInput,
  httpResourceInput,
  grafanaResourceInput,
  nginxResourceInput,
  skywalkingResourceInput,
  prometheusResourceInput,
  kafkaResourceInput,
]);
export const resourceRequest = z.object({ config: resourceInput, secret: z.string().min(1).max(8192).optional() }).strict();
export const resourceValidationRequest = z.object({ config: resourceInput, secret: z.string().max(8192).optional(), resourceId: z.uuid().optional() }).strict();
export const resourceUpdateRequest = z.object({ config: resourceInput, secret: z.string().max(8192).optional() }).strict();
export const resourceDuplicateInput = z.object({ environment: environmentName }).strict();
export const AGENT_ENGINES = ['codeai'] as const;
export type AgentEngineId = typeof AGENT_ENGINES[number];
export const MAX_RUN_TURNS = 20;
/** 诊断会话的模型上下文窗口兜底（token）；引擎侧解析与前端用量展示共用。 */
export const CONTEXT_WINDOW_TOKENS = 200_000;
export const runInput = z.object({ projectId: z.uuid(), symptom: z.string().trim().min(1).max(4000), modelConsent: z.literal(true), scenarioId: z.string().regex(/^[a-z0-9-]+$/).optional(), mode: z.enum(RUN_MODES).optional(), environment: environmentName.default(DEFAULT_ENVIRONMENT) }).strict();
export const runFollowupInput = z.object({
  message: z.string().trim().min(1).max(4000).optional(),
  retryTurnId: z.string().trim().min(1).max(120).optional(),
}).strict().refine(value => value.message !== undefined || value.retryTurnId !== undefined, { message: 'Enter a follow-up message' });
export const REDIS_READ_COMMANDS = ['SCAN', 'HSCAN', 'SSCAN', 'ZSCAN', 'GET', 'MGET', 'GETRANGE', 'TYPE', 'TTL', 'PTTL', 'STRLEN', 'EXISTS', 'HGET', 'HMGET', 'HLEN', 'LLEN', 'LRANGE', 'SCARD', 'SISMEMBER', 'ZCARD', 'ZSCORE', 'ZRANGE', 'XLEN', 'XRANGE', 'SLOWLOG', 'DBSIZE', 'MEMORY'] as const;
export const TOOL_OPERATIONS = ['inventory', 'repo_list', 'repo_files', 'repo_search', 'repo_read', 'repo_diff', 'repo_log', 'repo_show', 'repo_blame', 'host_status', 'log_tail', 'journal_tail', 'host_read', 'database_status', 'database_read', 'sql_query', 'sql_chunked_query', 'redis_status', 'redis_read', 'runtime_status', 'runtime_read', 'k8s_status', 'k8s_read', 'docker_status', 'docker_read', 'http_doc', 'http_call', 'grafana_status', 'grafana_read', 'grafana_query', 'nginx_status', 'nginx_read', 'skywalking_status', 'skywalking_metrics', 'skywalking_traces', 'skywalking_trace', 'skywalking_topology', 'prometheus_status', 'prometheus_metrics', 'prometheus_query', 'kafka_status', 'kafka_topic', 'kafka_consumer_group', 'kafka_peek', 'evidence_read', 'skill_read', 'data_catalog_read', 'memory_read'] as const;
/** 已下线的历史仓库操作：仅保留在证据枚举中以兼容旧 state.json 回放，不可作为模型工具调用。 */
export const LEGACY_EVIDENCE_OPERATIONS = ['repo_symbols', 'repo_trace', 'repo_architecture'] as const;
/** 证据可来自 collect 的任一操作、宿主侧分析/脚本工具或已下线历史操作（非 collect 操作不进入 toolInput 校验）。 */
export const evidenceOperation = z.enum([...TOOL_OPERATIONS, 'analyze', 'script', ...LEGACY_EVIDENCE_OPERATIONS]);
export type EvidenceOperation = z.infer<typeof evidenceOperation>;
/** 完整结果表的持久化预算：超出按行二分裁剪并标记 truncated。 */
export const EVIDENCE_TABLE_MAX_BYTES = 256 * 1024;
const resultCell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const resultColumn = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(['string', 'number', 'boolean', 'time', 'null']),
}).strict();
export type ResultColumn = z.infer<typeof resultColumn>;
/** 结构化结果表：采集器 / 分析工具返回后由诊断层分阶为 excerpt（给模型）与完整 table（留宿主）。 */
export const resultTable = z.object({
  columns: z.array(resultColumn).min(1).max(64),
  rows: z.array(z.array(resultCell).max(64)).max(5000),
  truncated: z.boolean(),
  note: z.string().max(1000).optional(),
}).strict();
export type ResultTable = z.infer<typeof resultTable>;
export const ANALYZE_ACTIONS = ['filter', 'aggregate', 'compare'] as const;
export type AnalyzeAction = typeof ANALYZE_ACTIONS[number];
const analyzeColumn = z.string().min(1).max(200);
export const analyzeFilter = z.object({
  field: analyzeColumn,
  op: z.enum(['=', '!=', '>', '>=', '<', '<=', 'contains', 'notContains', 'in', 'isNull', 'notNull']),
  value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]).optional(),
}).strict();
export const analyzeMetric = z.object({
  column: analyzeColumn.optional(),
  fn: z.enum(['count', 'sum', 'avg', 'min', 'max', 'p50', 'p90', 'p99']),
  as: z.string().min(1).max(200).optional(),
}).strict();
/** 分析工具入参：对某条已有结果表证据做一次纯函数变换（filter → aggregate → orderBy → limit）。 */
export const analyzeInput = z.object({
  evidenceId: z.uuid().describe('Evidence id of a result table returned by a previous collect or analyze call'),
  action: z.enum(ANALYZE_ACTIONS),
  filters: z.array(analyzeFilter).max(20).optional(),
  groupBy: z.array(analyzeColumn).max(8).optional(),
  metrics: z.array(analyzeMetric).max(12).optional(),
  orderBy: z.array(z.object({ column: analyzeColumn, direction: z.enum(['asc', 'desc']) }).strict()).max(3).optional(),
  limit: z.number().int().min(1).max(5000).default(500),
}).strict();
export type AnalyzeInput = z.input<typeof analyzeInput>;
export const HOST_READ_RECIPES = ['processes', 'sockets', 'disk', 'memory', 'load', 'sysinfo', 'systemd_status', 'journal', 'docker_ps', 'docker_stats', 'docker_logs', 'http_probe', 'list_logs', 'tail_log', 'grep_log', 'journal_grep', 'docker_grep_logs', 'npu_smi'] as const;
export const NGINX_READ_RECIPES = ['config', 'stub_status', 'build', 'grep_access', 'grep_error'] as const;
export const DATABASE_READ_SECTIONS = ['slow_queries', 'locks', 'activity', 'tables', 'indexes', 'transactions'] as const;
export const toolInput = z.object({
  operation: z.enum(TOOL_OPERATIONS),
  resourceId: z.string().trim().min(1).max(120).describe('Resource id (UUID) copied exactly from the inventory list; omit for repository operations').optional(),
  repoId: z.string().trim().min(1).max(120).describe('Repository id or unique repository name from inventory; omit when only one repository is configured').optional(),
  argument: z.string().max(8192).optional(),
  chunked: sqlChunkedSpecSchema.describe('For sql_chunked_query: bounded serial chunked aggregation specification').optional(),
  // repository
  pathGlob: z.string().trim().max(300).describe('Optional path glob filter for repo_search (e.g. relay/**/*.go)').optional(),
  regex: z.boolean().describe('For repo_search: treat argument as an extended regular expression').optional(),
  contextLines: z.number().int().min(0).max(3).describe('For repo_search: context lines around each match (0-3, default 0)').optional(),
  listDepth: z.number().int().min(1).max(3).describe('For repo_list: directory tree depth 1-3 (default 1)').optional(),
  // http
  method: z.enum(HTTP_METHODS).describe('For http_call: HTTP method; must be listed in the http resource allowedMethods').optional(),
  path: z.string().trim().max(1024).describe('For http_call: request path starting with / without query string; must match allowedPaths when configured').optional(),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()]))])).describe('For http_call: query parameters; array values repeat the key').optional(),
  body: z.record(z.string(), z.unknown()).describe('For http_call: JSON body (POST only)').optional(),
  // grafana & shared time range
  dashboardUid: z.string().trim().max(120).describe('For grafana_read/grafana_query: dashboard uid from grafana_status').optional(),
  panelId: z.number().int().min(0).max(1_000_000).describe('For grafana_query: panel id from grafana_read; reuses that panel\'s configured query').optional(),
  datasourceUid: z.string().trim().max(120).describe('For grafana_query custom expression: concrete datasource uid').optional(),
  expr: z.string().trim().max(2048).describe('For grafana_query custom expression: PromQL expression; must not contain dashboard template variables').optional(),
  timeRangeMinutes: z.number().int().min(1).max(10_080).describe('For grafana_query or skywalking_* relative time: window length in minutes (default 60, max 10080)').optional(),
  offsetMinutes: z.number().int().min(0).max(10_080).describe('For grafana_query or skywalking_* relative time: how many minutes before now the window ends (default 0)').optional(),
  from: z.string().trim().max(64).describe('For grafana_query or skywalking_* absolute time: ISO-8601 start with explicit timezone, e.g. 2026-12-25T10:00:00Z').optional(),
  to: z.string().trim().max(64).describe('For grafana_query or skywalking_* absolute time: ISO-8601 end with explicit timezone; mutually exclusive with offsetMinutes/timeRangeMinutes').optional(),
  // skywalking
  layer: z.string().trim().min(1).max(60).describe('For skywalking_status: OAP service layer (default GENERAL)').optional(),
  serviceId: z.string().trim().min(1).max(200).describe('For skywalking_traces: service id from skywalking_status').optional(),
  serviceName: z.string().trim().min(1).max(200).describe('For skywalking_metrics: service name from skywalking_status').optional(),
  instanceName: z.string().trim().min(1).max(200).describe('For skywalking_metrics: optional service instance name').optional(),
  endpointName: z.string().trim().min(1).max(300).describe('For skywalking_metrics: optional endpoint name (mutually exclusive with instanceName)').optional(),
  metricName: z.string().trim().min(1).max(120).describe('For skywalking_metrics: OAP metric name such as service_resp_time').optional(),
  traceId: z.string().trim().min(1).max(120).describe('For skywalking_trace: trace id from skywalking_traces').optional(),
  // prometheus
  instant: z.boolean().describe('For prometheus_query: run instant query (/api/v1/query) instead of range query (/api/v1/query_range)').optional(),
  stepSeconds: z.number().int().min(1).max(86_400).describe('For prometheus_query range query: sampling step in seconds (clamped by host to <= 200 points/series)').optional(),
  match: z.string().trim().min(1).max(512).describe('For prometheus_metrics: metric name regex/substring filter or series selector like {job="api"}').optional(),
  labelName: z.string().trim().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).max(120).describe('For prometheus_metrics: label name to list values for').optional(),
  // kafka
  topic: z.string().trim().min(1).max(249).describe('For kafka_topic / kafka_peek: Kafka topic name from kafka_status').optional(),
  groupId: z.string().trim().min(1).max(255).describe('For kafka_consumer_group: Kafka consumer group id from kafka_status').optional(),
  partition: z.number().int().min(0).max(100_000).describe('For kafka_peek: target partition index (defaults to first non-empty partition)').optional(),
  kafkaOffset: z.string().trim().regex(/^\d{1,20}$/).describe('For kafka_peek: starting non-negative offset string; omit to peek the latest messages').optional(),
  limit: z.number().int().min(1).max(20).describe('For kafka_peek: max messages to sample (1-20, default 5)').optional(),
  includeInternal: z.boolean().describe('For kafka_status: include internal topics starting with __ (default false)').optional(),
  // host-local tools
  evidenceId: z.string().trim().min(1).max(120).describe('For evidence_read: evidence id returned by a previous collect or analyze call').optional(),
  offset: z.number().int().min(0).max(1_000_000).describe('For evidence_read: row offset (default 0); page size is 200').optional(),
  columns: z.array(z.string().trim().min(1).max(200)).max(64).describe('For evidence_read: optional column selection by name').optional(),
  skillId: z.string().trim().min(1).max(120).describe('For skill_read: skill id or unique skill name from the skills catalog').optional(),
  memoryId: z.string().trim().min(1).max(120).describe('For memory_read: memory id from the project memory catalog').optional(),
}).strict();
/** 受限只读批量脚本入参：在隔离沙箱内用 async JS 编排多次 collect/analyze 调用并返回精炼结果。 */
export const scriptInput = z.object({
  code: z.string().trim().min(1).max(12_000).describe('Async JavaScript body with top-level await and return; only collect(input), analyze(input), preview(value, maxChars) and console.log are available'),
  purpose: z.string().trim().min(1).max(200).describe('Short description of what this batch script collects or filters').optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).describe('Execution timeout in milliseconds (default 30000, max 120000)').optional(),
}).strict();
export type ScriptInput = z.input<typeof scriptInput>;
/** 由 zod 契约导出的模型工具入参 JSON Schema（CodeAI 引擎使用）。 */
export const TOOL_INPUT_JSON_SCHEMA = jsonSchemaOf(toolInput);
/** 由 analyzeInput 导出的分析工具入参 JSON Schema（CodeAI 引擎使用）。 */
export const ANALYZE_INPUT_JSON_SCHEMA = jsonSchemaOf(analyzeInput);
/** 由 scriptInput 导出的只读批量脚本入参 JSON Schema（CodeAI 引擎使用）。 */
export const SCRIPT_INPUT_JSON_SCHEMA = jsonSchemaOf(scriptInput);
export type ToolInput = z.infer<typeof toolInput>;
export type Resource = z.infer<typeof resourceInput> & { id: string; enabled?: boolean };
export type Repository = z.infer<typeof repositoryInput> & { id: string; enabled?: boolean };
export const repositoryCommit = (repository: Pick<Repository, 'productionCommits'>, environment: string) => repository.productionCommits?.[environment];
export type Project = { id: string; name: string; repositories: Repository[]; resources: Resource[]; knowledge?: string; skills?: ProjectSkill[]; dataCatalog?: ProjectDataCatalog; memories?: ProjectMemory[]; memoryPolicy?: MemoryPolicy };
export const isResourceEnabled = (resource: Resource) => resource.enabled !== false;
export const isRepositoryEnabled = (repository: Repository) => repository.enabled !== false;
export const projectEnvironmentNames = (project: Pick<Project, 'resources'>) =>
  Array.from(new Set(
    project.resources.map(resource => normalizeEnvironmentName(resource.environment ?? DEFAULT_ENVIRONMENT)),
  )).sort();
/** 一次模型调用的用量快照。上下文占用 = inputTokens + cacheReadTokens + cacheWriteTokens。 */
export type UsageSnapshot = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
export type UsageTotals = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
export type TurnStatus = 'pending' | 'completed' | 'failed' | 'cancelled';
export type ConversationTurn = { id: string; role: 'user' | 'assistant'; content: string; at: string; status?: TurnStatus; error?: string; report?: Report };
export type Evidence = { id: string; resourceId?: string; operation: EvidenceOperation; at: string; excerpt: string; table?: ResultTable };
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export const ERROR_CATEGORIES = ['auth', 'network', 'timeout', 'parse', 'engine', 'unknown'] as const;
export type ErrorCategory = typeof ERROR_CATEGORIES[number];
export type DiagnosticEvent = { seq: number; at: string } & (
  { type: 'state'; status: RunStatus } |
  { type: 'tool_start'; callId: string; operation: EvidenceOperation; resourceId?: string; argument?: string } |
  { type: 'evidence'; callId?: string; evidence: Evidence } |
  { type: 'text'; text: string } | { type: 'error'; message: string; category?: ErrorCategory } |
  { type: 'tool_error'; callId?: string; operation: string; resourceId?: string; message: string } |
  { type: 'tool_done'; callId: string } |
  { type: 'permission_denied'; toolName: string; toolInput?: string; reason: string } |
  { type: 'report'; report: Report } | { type: 'turn'; turn: ConversationTurn } |
  { type: 'usage'; usage: UsageSnapshot } |
  { type: 'model_retry'; attempt: number; maxRetries: number; error: string } |
  { type: 'context_truncated'; turns: number; evidence: number } |
  { type: 'memory_injected'; memories: InjectedMemoryRef[] }
);
export type EvalMetrics = {
  toolCalls: number;
  evidenceCount: number;
  turns: number;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};
export type EvalJudge = { invoked: boolean; passed?: boolean; reasoning?: string; model?: string };
export type EvalScoreBreakdown = {
  rootCause: number;
  evidence: number;
  expectedOutput: number;
  distractorPenalty: number;
};
export type Evaluation = {
  passed: boolean;
  rootCauseMatched: boolean;
  evidenceMatched: boolean;
  expectedOutputMatched?: boolean;
  score?: number;
  scoreBreakdown?: EvalScoreBreakdown;
  distractorHits?: string[];
  details: string[];
  failureReasons?: string[];
  metrics?: EvalMetrics;
  judge?: EvalJudge;
};
export type Run = { id: string; projectId: string; symptom: string; engine: AgentEngineId; mode?: RunMode; environment?: string; scenarioId?: string; evaluation?: Evaluation; memoryExtraction?: RunMemoryExtractionSummary; createdAt: string; status: RunStatus; events: DiagnosticEvent[]; turns?: ConversationTurn[] };
export type RunSummary = Omit<Run, 'events'> & { eventCount: number; usage: UsageTotals };
export type DiagnosticScenario = {
  id: string; title: string; description: string; symptoms: string[];
  rootCauseTerms: string[][]; evidence: string[]; rootCause: string;
  expectedOutput?: string[];
  distractors?: string[][];
  triggers?: string[];
};
export type TestEnvironmentStatus = { running: boolean; projectId?: string; resources: string[] };
