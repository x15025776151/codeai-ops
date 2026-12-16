import { z } from 'zod';
import { RUNTIME_PROVIDER_IDS, RUNTIME_PROVIDERS } from './runtime.js';

const name = z.string().trim().min(1).max(120);
const host = z.string().regex(/^[a-zA-Z0-9._:-]{1,253}$/);
const port = z.number().int().min(1).max(65535);
const logEntry = z.string().max(1024)
  .regex(/^\/[a-zA-Z0-9_./*?-]+$/)
  .refine(path => !path.split('/').includes('..'));
const commitId = z.string().trim().regex(/^[0-9a-fA-F]{7,40}$/, '生产 commit 必须是 7–40 位十六进制 SHA');
export const projectInput = z.object({ name, path: z.string().min(1).max(4096), productionCommit: commitId.optional() }).strict();
export const projectUpdateInput = z.object({ productionCommit: z.union([commitId, z.literal('')]) }).strict();
const target = { name, host, port, username: name };
const sqlTarget = { ...target, via: z.uuid().optional(), database: name };
const redisTarget = { name, host, port, username: name.optional(), db: z.number().int().min(0).max(9999).optional(), via: z.uuid().optional() };
const runtimeBasePath = z.string().trim().min(1).max(120)
  .regex(/^\/[A-Za-z0-9_./-]*$/, '运行时诊断路径必须以 / 开头且只含安全字符')
  .refine(value => !value.split('/').includes('..'), '运行时诊断路径不能包含 ..');
const runtimeTarget = { name, host, port, username: name.optional(), via: z.uuid().optional() };
export const resourceInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ssh'), ...target, fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/), logs: z.array(logEntry).max(20).default([]), units: z.array(z.string().regex(/^[a-zA-Z0-9_.@:-]+\.service$/)).max(20).default([]) }).strict(),
  z.object({ kind: z.literal('mysql'), ...sqlTarget }),
  z.object({ kind: z.literal('postgresql'), ...sqlTarget }),
  z.object({ kind: z.literal('redis'), ...redisTarget }),
  z.object({ kind: z.literal('runtime'), ...runtimeTarget, provider: z.enum(RUNTIME_PROVIDER_IDS), scheme: z.enum(['http', 'https']).default('http'), basePath: runtimeBasePath.default('/debug/pprof'), auth: z.enum(['none', 'basic', 'bearer']).default('none') }).strict(),
]);
export const resourceRequest = z.object({ config: resourceInput, secret: z.string().min(1).max(1800).optional() }).strict();
export const resourceValidationRequest = z.object({ config: resourceInput, secret: z.string().max(1800).optional() }).strict();
export const resourceUpdateRequest = z.object({ config: resourceInput, secret: z.string().max(1800).optional() }).strict();
export const AGENT_ENGINES = ['claude', 'codeai'] as const;
export type AgentEngineId = typeof AGENT_ENGINES[number];
export const RUN_MODES = ['incident', 'general'] as const;
export type RunMode = typeof RUN_MODES[number];
export const runInput = z.object({ projectId: z.uuid(), symptom: z.string().trim().min(1).max(4000), modelConsent: z.literal(true), scenarioId: z.string().regex(/^[a-z0-9-]+$/).optional(), engine: z.enum(AGENT_ENGINES).optional(), mode: z.enum(RUN_MODES).optional() }).strict();
export const runFollowupInput = z.object({ message: z.string().trim().min(1).max(4000) }).strict();
export const REDIS_READ_COMMANDS = ['SCAN', 'HSCAN', 'SSCAN', 'ZSCAN', 'GET', 'MGET', 'GETRANGE', 'TYPE', 'TTL', 'PTTL', 'STRLEN', 'EXISTS', 'HGET', 'HMGET', 'HLEN', 'LLEN', 'LRANGE', 'SCARD', 'SISMEMBER', 'ZCARD', 'ZSCORE', 'ZRANGE', 'XLEN', 'XRANGE', 'SLOWLOG', 'DBSIZE', 'MEMORY'] as const;
export const TOOL_OPERATIONS = ['inventory', 'repo_search', 'repo_read', 'host_status', 'log_tail', 'journal_tail', 'host_read', 'database_status', 'database_read', 'sql_query', 'redis_status', 'redis_read', 'runtime_status', 'runtime_read'] as const;
export const HOST_READ_RECIPES = ['processes', 'sockets', 'disk', 'memory', 'load', 'sysinfo', 'systemd_status', 'journal', 'docker_ps', 'docker_stats', 'docker_logs', 'http_probe', 'list_logs', 'tail_log', 'grep_log'] as const;
export const DATABASE_READ_SECTIONS = ['slow_queries', 'locks', 'activity', 'tables'] as const;
export const toolInput = z.object({ operation: z.enum(TOOL_OPERATIONS), resourceId: z.uuid().optional(), argument: z.string().max(2048).optional() }).strict();
export const reportSchema = z.object({ findings: z.array(z.object({ cause: z.string().max(1800), confidence: z.enum(['low', 'medium', 'high']), evidenceIds: z.array(z.uuid()).max(24) })).max(12), gaps: z.array(z.string().max(1000)).max(12), nextSteps: z.array(z.string().max(1600)).max(12), changeDrafts: z.array(z.string().max(1800)).max(8) });
const runtimeActionList = Object.entries(RUNTIME_PROVIDERS).map(([id, meta]) => `${id}: ${meta.actions.map(action => action.name).join('/')}`).join('; ');
export const TOOL_NAME = 'mcp__ops_diagnostic__collect';
export const TOOL_DESCRIPTION = 'Collect bounded read-only evidence. Start with inventory. inventory; repo_search (argument=literal string); repo_read (argument=tracked repo path); host_status (resourceId=SSH host); host_read (resourceId=SSH host, argument="<recipe> [target]"); log_tail (resourceId=SSH host, argument=concrete path covered by a configured log entry); journal_tail (resourceId=SSH host, argument=configured systemd unit); database_status (resourceId=MySQL/PostgreSQL, connection overview); database_read (resourceId=MySQL/PostgreSQL, argument=<section>); sql_query (resourceId=MySQL/PostgreSQL, argument=one read-only statement over any table); redis_status (resourceId=Redis); redis_read (resourceId=Redis, argument=one read-only command: SCAN/HSCAN/SSCAN/ZSCAN, GET/MGET/GETRANGE, TYPE/TTL/PTTL/STRLEN/EXISTS, HGET/HMGET/HLEN, LLEN/LRANGE, SCARD/SISMEMBER, ZCARD/ZSCORE/ZRANGE, XLEN/XRANGE, SLOWLOG GET, DBSIZE, MEMORY USAGE). KEYS and unbounded collection dumps are rejected: use SCAN-family commands with MATCH and COUNT (max 200). LRANGE/ZRANGE ranges are limited to 100 elements; XRANGE requires COUNT (max 50); scalar values are previewed at 4 KiB. '
  + `host_read recipes: ${HOST_READ_RECIPES.join(', ')}. systemd_status/journal take a unit, docker_logs takes a container name, http_probe takes port[/path], tail_log takes a concrete log path, grep_log takes "<path> <literal pattern>". `
  + `database_read sections: ${DATABASE_READ_SECTIONS.join(', ')} (slow statements by total time, lock waits/blocked sessions, current sessions, table size and access statistics). sql_query accepts exactly one SELECT, WITH, SHOW or EXPLAIN (MySQL also DESC/DESCRIBE) over any table or system view, without comments or multiple statements; results are bounded by a 15s statement timeout and 500 rows. Use a read-only database account: MySQL needs PROCESS and performance_schema read access for locks/processlist; PostgreSQL needs pg_monitor for all-session activity/locks and optionally pg_stat_statements for historical slow SQL. Never write, lock, kill or terminate database sessions. `
  + `runtime_status (resourceId=runtime endpoint, availability overview); runtime_read (resourceId=runtime endpoint, argument=<one action>). Providers: ${runtimeActionList}. The argument must be a single action listed in the runtime resource inventory; arbitrary paths and query parameters are rejected. `
  + 'Configured log entries may be exact files, directories, or globs using * and ?; call host_read list_logs to discover concrete files. argument is plain tokens: no quotes, pipes, redirection, or writes. A failed collection returns the real exit code and stderr; correct the argument and retry.';
export type ToolInput = z.infer<typeof toolInput>;
export type Resource = z.infer<typeof resourceInput> & { id: string };
export type Project = z.infer<typeof projectInput> & { id: string; resources: Resource[] };
export type Report = z.infer<typeof reportSchema>;
/** 一次模型调用的用量快照。上下文占用 = inputTokens + cacheReadTokens + cacheWriteTokens。 */
export type UsageSnapshot = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
export type ConversationTurn = { id: string; role: 'user' | 'assistant'; content: string; at: string; report?: Report };
export type Evidence = { id: string; resourceId?: string; operation: ToolInput['operation']; at: string; excerpt: string };
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export const ERROR_CATEGORIES = ['auth', 'network', 'timeout', 'parse', 'engine', 'unknown'] as const;
export type ErrorCategory = typeof ERROR_CATEGORIES[number];
export type DiagnosticEvent = { seq: number; at: string } & (
  { type: 'state'; status: RunStatus } |
  { type: 'tool_start'; callId: string; operation: ToolInput['operation']; resourceId?: string; argument?: string } |
  { type: 'evidence'; callId?: string; evidence: Evidence } |
  { type: 'text'; text: string } | { type: 'error'; message: string; category?: ErrorCategory } |
  { type: 'tool_error'; callId?: string; operation: string; resourceId?: string; message: string } |
  { type: 'permission_denied'; toolName: string; toolInput?: string; reason: string } |
  { type: 'report'; report: Report } | { type: 'turn'; turn: ConversationTurn } |
  { type: 'usage'; usage: UsageSnapshot }
);
export type Evaluation = { passed: boolean; rootCauseMatched: boolean; evidenceMatched: boolean; details: string[] };
export type Run = { id: string; projectId: string; symptom: string; engine: string; mode?: RunMode; scenarioId?: string; evaluation?: Evaluation; createdAt: string; status: RunStatus; events: DiagnosticEvent[]; turns?: ConversationTurn[] };
export type RunSummary = Omit<Run, 'events'> & { eventCount: number };
export type DiagnosticScenario = { id: string; title: string; description: string; symptoms: string[]; rootCauseTerms: string[][]; evidence: string[]; rootCause: string };
export type TestEnvironmentStatus = { running: boolean; projectId?: string; resources: string[] };
