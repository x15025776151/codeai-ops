import { z } from 'zod';

const name = z.string().trim().min(1).max(120);
const host = z.string().regex(/^[a-zA-Z0-9._:-]{1,253}$/);
const port = z.number().int().min(1).max(65535);
export const projectInput = z.object({ name, path: z.string().min(1).max(4096) }).strict();
const target = { name, host, port, username: name };
const sqlTarget = { ...target, via: z.uuid().optional(), database: name, views: z.array(z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*(\.[A-Za-z_][A-Za-z_0-9]*)?$/)).max(30).default([]) };
export const resourceInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ssh'), ...target, fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/), logs: z.array(z.string().regex(/^\/[a-zA-Z0-9_./-]+$/).refine(p => !p.split('/').includes('..'))).max(20).default([]), units: z.array(z.string().regex(/^[a-zA-Z0-9_.@:-]+\.service$/)).max(20).default([]) }).strict(),
  z.object({ kind: z.literal('mysql'), ...sqlTarget }),
  z.object({ kind: z.literal('postgresql'), ...sqlTarget }),
  z.object({ kind: z.literal('redis'), ...target, via: z.uuid().optional() }),
]);
export const resourceRequest = z.object({ config: resourceInput, secret: z.string().min(1).max(1800) }).strict();
export const resourceValidationRequest = z.object({ config: resourceInput, secret: z.string().min(1).max(1800) }).strict();
export const resourceUpdateRequest = z.object({ config: resourceInput, secret: z.string().max(1800).optional() }).strict();
export const runInput = z.object({ projectId: z.uuid(), symptom: z.string().trim().min(1).max(4000), modelConsent: z.literal(true), scenarioId: z.string().regex(/^[a-z0-9-]+$/).optional() }).strict();
export const runFollowupInput = z.object({ message: z.string().trim().min(1).max(4000) }).strict();
export const toolInput = z.object({ operation: z.enum(['inventory', 'repo_search', 'repo_read', 'host_status', 'log_tail', 'journal_tail', 'database_status', 'sql_select', 'redis_status']), resourceId: z.uuid().optional(), argument: z.string().max(2048).optional() }).strict();
export const reportSchema = z.object({ findings: z.array(z.object({ cause: z.string().max(1800), confidence: z.enum(['low', 'medium', 'high']), evidenceIds: z.array(z.uuid()).max(24) })).max(12), gaps: z.array(z.string().max(1000)).max(12), nextSteps: z.array(z.string().max(1600)).max(12), changeDrafts: z.array(z.string().max(1800)).max(8) });
export const TOOL_NAME = 'mcp__ops_diagnostic__collect';
export const TOOL_DESCRIPTION = 'Collect read-only evidence. Start with inventory. repo_search: literal string; repo_read: tracked path; host_status: SSH ID; log_tail/journal_tail: configured path/unit; database_status: MySQL/PG ID; sql_select: simple SELECT on a configured diagnostic view, explicit columns; redis_status: Redis ID.';
export type ToolInput = z.infer<typeof toolInput>;
export type Resource = z.infer<typeof resourceInput> & { id: string };
export type Project = z.infer<typeof projectInput> & { id: string; resources: Resource[] };
export type Report = z.infer<typeof reportSchema>;
export type ConversationTurn = { id: string; role: 'user' | 'assistant'; content: string; at: string; report?: Report };
export type Evidence = { id: string; resourceId?: string; operation: ToolInput['operation']; at: string; excerpt: string };
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type DiagnosticEvent = { seq: number; at: string } & (
  { type: 'state'; status: RunStatus } | { type: 'evidence'; evidence: Evidence } |
  { type: 'text'; text: string } | { type: 'error'; message: string } | { type: 'report'; report: Report } | { type: 'turn'; turn: ConversationTurn }
);
export type Evaluation = { passed: boolean; rootCauseMatched: boolean; evidenceMatched: boolean; details: string[] };
export type Run = { id: string; projectId: string; symptom: string; engine: string; scenarioId?: string; evaluation?: Evaluation; createdAt: string; status: RunStatus; events: DiagnosticEvent[]; turns?: ConversationTurn[] };
export type DiagnosticScenario = { id: string; title: string; description: string; symptoms: string[]; rootCauseTerms: string[][]; evidence: string[]; rootCause: string };
export type TestEnvironmentStatus = { running: boolean; projectId?: string; resources: string[] };
