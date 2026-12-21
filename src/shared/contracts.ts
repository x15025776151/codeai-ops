import { z } from 'zod';
import { runtimeDefaultBasePath, type RuntimeProviderId } from './runtime.js';
import { K8S_API_TYPES } from './kubernetes.js';

const name = z.string().trim().min(1).max(120);
const host = z.string().regex(/^[a-zA-Z0-9._:-]{1,253}$/);
const port = z.number().int().min(1).max(65535);
const logEntry = z.string().max(1024)
  .regex(/^\/[a-zA-Z0-9_./*?-]+$/)
  .refine(path => !path.split('/').includes('..'));
const commitId = z.string().trim().regex(/^[0-9a-fA-F]{7,40}$/, '生产 commit 必须是 7–40 位十六进制 SHA');
const environmentKey = z.string().min(1).max(40);
export const repositoryInput = z.object({
  name, path: z.string().min(1).max(4096), description: z.string().trim().max(500).optional(), productionCommits: z.record(environmentKey, commitId).optional(),
}).strict();
export const repositoryUpdateInput = z.object({
  description: z.union([z.string().trim().max(500), z.literal('')]).optional(),
  productionCommits: z.record(environmentKey, z.union([commitId, z.literal('')])).optional(),
  enabled: z.boolean().optional(),
}).strict().refine(value => value.description !== undefined || value.productionCommits !== undefined || value.enabled !== undefined, { message: '至少修改描述、生产 commit 或启用状态一项' });
export const projectInput = z.object({ name, repositories: z.array(repositoryInput).min(1).max(20) }).strict();
export const PROJECT_KNOWLEDGE_MAX = 4000;
export const projectKnowledgeInput = z.object({ knowledge: z.string().trim().max(PROJECT_KNOWLEDGE_MAX) }).strict();
export const DEFAULT_ENVIRONMENT = 'default';
export const environmentName = z.string().trim().min(1).max(40);
export const skillParamValue = z.union([z.string(), z.number(), z.boolean()]);
export const skillInputField = z.object({
  type: z.enum(['string', 'number', 'integer', 'boolean']),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(1000).optional(),
  enum: z.array(skillParamValue).min(1).max(50).optional(),
  default: skillParamValue.optional(),
  required: z.boolean().optional(),
  scope: z.enum(['environment', 'query']).default('environment'),
}).strict();
export const skillInputsSchema = z.object({
  type: z.literal('object').default('object'),
  properties: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/), skillInputField),
}).strict();
export const skillCapabilitySchema = z.object({
  id: z.string().trim().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/),
  type: z.literal('http-json'),
  auth: z.enum(['none', 'cookie', 'bearer']).default('none'),
  description: z.string().trim().max(500).optional(),
}).strict();
export const skillManifestSchema = z.object({
  name: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/).optional(),
  description: z.string().trim().max(2000).optional(),
  inputs: skillInputsSchema.default({ type: 'object', properties: {} }),
  capabilities: z.array(skillCapabilitySchema).max(4).default([]),
}).strict();
export const skillHttpConfigSchema = z.object({
  capabilityId: z.string().trim().min(1).max(60),
  url: z.string().trim().url().max(2000).refine(value => /^https?:\/\//i.test(value), '查询接口必须是 http 或 https 地址')
    .refine(value => { try { const url = new URL(value); return !url.username && !url.password; } catch { return false; } }, '查询接口地址不能包含凭据'),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(1000)).optional(),
  insecureTls: z.boolean().optional(),
  caCert: z.string().max(16384).optional(),
}).strict();
export const skillBindingCreateInput = z.object({
  environment: environmentName,
  skillId: z.uuid(),
  params: z.record(z.string(), skillParamValue).default({}),
  http: skillHttpConfigSchema.optional(),
  secret: z.string().max(8192).optional(),
  enabled: z.boolean().optional(),
}).strict();
export const skillBindingUpdateInput = z.object({
  params: z.record(z.string(), skillParamValue).default({}),
  http: skillHttpConfigSchema.optional(),
  secret: z.string().max(8192).optional(),
  enabled: z.boolean().optional(),
}).strict();
export const resourceToggleInput = z.object({ enabled: z.boolean() }).strict();
const target = { name, host, port, username: name, environment: environmentName.default(DEFAULT_ENVIRONMENT) };
const sqlTarget = { ...target, via: z.uuid().optional(), database: name };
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
const dockerSocketPath = z.string().trim().min(1).max(512)
  .refine(value => /^\/[A-Za-z0-9_./-]*$/.test(value) || /^\\\\\.\\pipe\\[A-Za-z0-9_.-]+$/.test(value), 'socket 路径必须为绝对路径或 Windows 命名管道')
  .refine(value => !value.split('/').includes('..'), 'socket 路径不能包含 ..')
  .default('/var/run/docker.sock');
const dockerBase = {
  name,
  containers: z.array(dockerContainerName).max(50).default([]),
  logFiles: z.array(logEntry).max(20).default([]),
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
};
const dockerSocketInput = z.object({ kind: z.literal('docker'), ...dockerBase, transport: z.literal('socket'), socketPath: dockerSocketPath, via: z.uuid().optional() }).strict();
const dockerTcpInput = z.object({
  kind: z.literal('docker'), ...dockerBase, transport: z.literal('tcp'), host, port,
  scheme: z.enum(['http', 'https']).default('http'),
  via: z.uuid().optional(),
  tlsServerName: z.string().trim().regex(/^[a-zA-Z0-9._-]{1,253}$/).optional(),
  caCert: z.string().trim().max(16384).optional(),
}).strict();
/** runtime 资源按 provider 区分默认 basePath：go-pprof 为 /debug/pprof，vllm-metrics 为 /metrics。 */
const runtimeSchema = <P extends RuntimeProviderId>(provider: P, defaultBasePath: string) => z.object({
  kind: z.literal('runtime'), ...runtimeTarget, provider: z.literal(provider),
  scheme: z.enum(['http', 'https']).default('http'), basePath: runtimeBasePath.default(defaultBasePath),
  auth: z.enum(['none', 'basic', 'bearer']).default('none'),
}).strict();
export const resourceInput = z.union([
  z.object({ kind: z.literal('ssh'), ...target, fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/), logs: z.array(logEntry).max(20).default([]), units: z.array(z.string().regex(/^[a-zA-Z0-9_.@:-]+\.service$/)).max(20).default([]) }).strict(),
  z.object({ kind: z.literal('mysql'), ...sqlTarget }),
  z.object({ kind: z.literal('postgresql'), ...sqlTarget }),
  redisStandaloneInput,
  redisClusterInput,
  runtimeSchema('go-pprof', runtimeDefaultBasePath('go-pprof')),
  runtimeSchema('vllm-metrics', runtimeDefaultBasePath('vllm-metrics')),
  z.object({ kind: z.literal('kubernetes'), ...k8sTarget }).strict(),
  dockerSocketInput,
  dockerTcpInput,
]);
export const resourceRequest = z.object({ config: resourceInput, secret: z.string().min(1).max(8192).optional() }).strict();
export const resourceValidationRequest = z.object({ config: resourceInput, secret: z.string().max(8192).optional() }).strict();
export const resourceUpdateRequest = z.object({ config: resourceInput, secret: z.string().max(8192).optional() }).strict();
export const resourceDuplicateInput = z.object({ environment: environmentName }).strict();
export const AGENT_ENGINES = ['claude', 'codeai'] as const;
export type AgentEngineId = typeof AGENT_ENGINES[number];
export const RUN_MODES = ['incident', 'general'] as const;
export type RunMode = typeof RUN_MODES[number];
export const MAX_RUN_TURNS = 20;
export const runInput = z.object({ projectId: z.uuid(), symptom: z.string().trim().min(1).max(4000), modelConsent: z.literal(true), scenarioId: z.string().regex(/^[a-z0-9-]+$/).optional(), engine: z.enum(AGENT_ENGINES).optional(), mode: z.enum(RUN_MODES).optional(), environment: environmentName.default(DEFAULT_ENVIRONMENT) }).strict();
export const runFollowupInput = z.object({
  message: z.string().trim().min(1).max(4000).optional(),
  retryTurnId: z.string().trim().min(1).max(120).optional(),
}).strict().refine(value => value.message !== undefined || value.retryTurnId !== undefined, { message: 'Enter a follow-up message' });
export const REDIS_READ_COMMANDS = ['SCAN', 'HSCAN', 'SSCAN', 'ZSCAN', 'GET', 'MGET', 'GETRANGE', 'TYPE', 'TTL', 'PTTL', 'STRLEN', 'EXISTS', 'HGET', 'HMGET', 'HLEN', 'LLEN', 'LRANGE', 'SCARD', 'SISMEMBER', 'ZCARD', 'ZSCORE', 'ZRANGE', 'XLEN', 'XRANGE', 'SLOWLOG', 'DBSIZE', 'MEMORY'] as const;
export const TOOL_OPERATIONS = ['inventory', 'repo_list', 'repo_search', 'repo_read', 'repo_diff', 'repo_log', 'repo_show', 'repo_blame', 'repo_symbols', 'repo_trace', 'repo_architecture', 'host_status', 'log_tail', 'journal_tail', 'host_read', 'database_status', 'database_read', 'sql_query', 'redis_status', 'redis_read', 'runtime_status', 'runtime_read', 'k8s_status', 'k8s_read', 'docker_status', 'docker_read'] as const;
export const HOST_READ_RECIPES = ['processes', 'sockets', 'disk', 'memory', 'load', 'sysinfo', 'systemd_status', 'journal', 'docker_ps', 'docker_stats', 'docker_logs', 'http_probe', 'list_logs', 'tail_log', 'grep_log', 'journal_grep', 'docker_grep_logs', 'npu_smi'] as const;
export const DATABASE_READ_SECTIONS = ['slow_queries', 'locks', 'activity', 'tables', 'indexes', 'transactions'] as const;
export const toolInput = z.object({ operation: z.enum(TOOL_OPERATIONS), resourceId: z.string().trim().min(1).max(120).describe('Resource id (UUID) copied exactly from the inventory list; omit for repository operations').optional(), repoId: z.string().trim().min(1).max(120).describe('Repository id or unique repository name from inventory; omit when only one repository is configured').optional(), argument: z.string().max(2048).optional(), pathGlob: z.string().trim().max(300).describe('Optional path glob filter for repo_search (e.g. relay/**/*.go)').optional(), regex: z.boolean().describe('For repo_search: treat argument as an extended regular expression').optional(), contextLines: z.number().int().min(0).max(3).describe('For repo_search: context lines around each match (0-3, default 0)').optional(), direction: z.enum(['inbound', 'outbound', 'both']).describe('For repo_trace: call graph direction (default both)').optional(), depth: z.number().int().min(1).max(5).describe('For repo_trace: call chain depth 1-5 (default 2)').optional() }).strict();
export const skillLoadInput = z.object({ skill: z.string().trim().min(1).max(120) }).strict();
export const skillHttpInput = z.object({
  skill: z.string().trim().min(1).max(120),
  capability: z.string().trim().min(1).max(60),
  params: z.record(z.string(), skillParamValue).optional(),
  body: z.record(z.string(), z.unknown()),
}).strict();
export const SKILL_LOAD_TOOL_NAME = 'ops_skill_load';
export const SKILL_HTTP_TOOL_NAME = 'ops_skill_http';
export const skillManifestHeader = 'x-skill-manifest';
export const SKILLS_MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
/** 结构化输出的字段定义（zod 单一源），reportSchema 与其严格版输出契约共用。 */
const findingFields = { title: z.string().max(200), cause: z.string().max(1800), confidence: z.enum(['low', 'medium', 'high']), evidenceIds: z.array(z.uuid()).max(24) };
const findingOutputSchema = z.object(findingFields);
const changeDraftObjectSchema = z.object({
  title: z.string().max(200),
  target: z.string().max(500),
  proposal: z.string().max(1800),
  impact: z.string().max(1000),
  verification: z.string().max(1000),
  rollback: z.string().max(1000),
});
export const changeDraftSchema = z.union([
  z.string().max(1800),
  changeDraftObjectSchema,
]);
const reportTail = { gaps: z.array(z.string().max(1000)).max(12), nextSteps: z.array(z.string().max(1600)).max(12) };
export const reportSchema = z.object({ summary: z.string().max(2000).optional(), findings: z.array(findingOutputSchema.extend({ title: findingFields.title.optional() })).max(12), ...reportTail, changeDrafts: z.array(changeDraftSchema).max(8) });
/** CodeAI 引擎 StructuredOutput 的严格版报告契约：summary/title/changeDraft 对象均必填。 */
export const reportOutputSchema = z.object({ summary: z.string().max(2000), findings: z.array(findingOutputSchema).max(12), ...reportTail, changeDrafts: z.array(changeDraftObjectSchema).max(8) });
const jsonSchemaOf = (schema: z.ZodType) => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
};
/** 由 zod 契约导出的模型工具入参 JSON Schema（CodeAI 引擎使用）。 */
export const TOOL_INPUT_JSON_SCHEMA = jsonSchemaOf(toolInput);
export const SKILL_LOAD_JSON_SCHEMA = jsonSchemaOf(skillLoadInput);
export const SKILL_HTTP_JSON_SCHEMA = jsonSchemaOf(skillHttpInput);
/** 由 reportOutputSchema 导出的 StructuredOutput JSON Schema（CodeAI 引擎使用）。 */
export const REPORT_OUTPUT_JSON_SCHEMA = jsonSchemaOf(reportOutputSchema);
export type ChangeDraft = z.infer<typeof changeDraftSchema>;
export const TOOL_NAME = 'mcp__ops_diagnostic__collect';
export type ToolInput = z.infer<typeof toolInput>;
export type SkillParamValue = z.infer<typeof skillParamValue>;
export type SkillInputField = z.infer<typeof skillInputField>;
export type SkillInputs = z.infer<typeof skillInputsSchema>;
export type SkillCapability = z.infer<typeof skillCapabilitySchema>;
export type SkillManifest = z.infer<typeof skillManifestSchema>;
export type SkillHttpConfig = z.infer<typeof skillHttpConfigSchema>;
export type Skill = SkillManifest & { id: string; name: string; description: string; instructions: string; createdAt: string };
export type SkillBinding = {
  id: string; environment: string; skillId: string;
  params: Record<string, SkillParamValue>;
  http?: SkillHttpConfig;
  enabled?: boolean;
  secretConfigured?: boolean;
};
export type Resource = z.infer<typeof resourceInput> & { id: string; enabled?: boolean };
export type Repository = z.infer<typeof repositoryInput> & { id: string; enabled?: boolean };
export const repositoryCommit = (repository: Pick<Repository, 'productionCommits'>, environment: string) => repository.productionCommits?.[environment];
export type Project = { id: string; name: string; repositories: Repository[]; resources: Resource[]; knowledge?: string; skillBindings?: SkillBinding[] };
export const isResourceEnabled = (resource: Resource) => resource.enabled !== false;
export const isRepositoryEnabled = (repository: Repository) => repository.enabled !== false;
export const isSkillBindingEnabled = (binding: SkillBinding) => binding.enabled !== false;
export const projectEnvironmentNames = (project: Pick<Project, 'resources'> & { skillBindings?: SkillBinding[] }) =>
  [DEFAULT_ENVIRONMENT, ...Array.from(new Set([
    ...project.resources.map(resource => resource.environment ?? DEFAULT_ENVIRONMENT),
    ...(project.skillBindings ?? []).map(binding => binding.environment),
  ])).filter(group => group !== DEFAULT_ENVIRONMENT).sort()];
export type Report = z.infer<typeof reportSchema>;
/** 一次模型调用的用量快照。上下文占用 = inputTokens + cacheReadTokens + cacheWriteTokens。 */
export type UsageSnapshot = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
export type UsageTotals = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
export type TurnStatus = 'pending' | 'completed' | 'failed' | 'cancelled';
export type ConversationTurn = { id: string; role: 'user' | 'assistant'; content: string; at: string; status?: TurnStatus; error?: string; report?: Report };
export type Evidence = { id: string; resourceId?: string; operation: ToolInput['operation'] | 'skill'; at: string; excerpt: string; skill?: string; capability?: string };
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export const ERROR_CATEGORIES = ['auth', 'network', 'timeout', 'parse', 'engine', 'unknown'] as const;
export type ErrorCategory = typeof ERROR_CATEGORIES[number];
export type DiagnosticEvent = { seq: number; at: string } & (
  { type: 'state'; status: RunStatus } |
  { type: 'tool_start'; callId: string; operation: ToolInput['operation']; resourceId?: string; argument?: string } |
  { type: 'skill_start'; callId: string; skill: string; capability: string; params?: string } |
  { type: 'evidence'; callId?: string; evidence: Evidence } |
  { type: 'text'; text: string } | { type: 'error'; message: string; category?: ErrorCategory } |
  { type: 'tool_error'; callId?: string; operation: string; resourceId?: string; message: string } |
  { type: 'permission_denied'; toolName: string; toolInput?: string; reason: string } |
  { type: 'report'; report: Report } | { type: 'turn'; turn: ConversationTurn } |
  { type: 'usage'; usage: UsageSnapshot }
);
export type Evaluation = { passed: boolean; rootCauseMatched: boolean; evidenceMatched: boolean; details: string[] };
export type Run = { id: string; projectId: string; symptom: string; engine: string; mode?: RunMode; environment?: string; scenarioId?: string; evaluation?: Evaluation; createdAt: string; status: RunStatus; events: DiagnosticEvent[]; turns?: ConversationTurn[] };
export type RunSummary = Omit<Run, 'events'> & { eventCount: number; usage: UsageTotals };
export type CbmTaskSnapshot = { state: 'running' | 'success' | 'error'; startedAt: string; finishedAt?: string; message?: string };
export type CbmStatus = { available: boolean; source?: 'env' | 'bundled' | 'path'; indexed: boolean; nodeCount?: number; edgeCount?: number; task?: CbmTaskSnapshot; message?: string };
export type DiagnosticScenario = { id: string; title: string; description: string; symptoms: string[]; rootCauseTerms: string[][]; evidence: string[]; rootCause: string };
export type TestEnvironmentStatus = { running: boolean; projectId?: string; resources: string[] };
