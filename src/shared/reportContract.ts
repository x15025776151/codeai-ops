import { z } from 'zod';

export const RUN_MODES = ['incident', 'general', 'data'] as const;
export type RunMode = typeof RUN_MODES[number];

export const CHANGE_DRAFT_KINDS = ['mitigation', 'fix', 'change'] as const;
export type ChangeDraftKind = typeof CHANGE_DRAFT_KINDS[number];

const SUMMARY_MAX = 2400;
const CAUSE_MAX = 2400;
const PROPOSAL_MAX = 2400;

/** 持久化/兼容版单条发现：允许历史报告缺省 title。 */
const storedFindingSchema = z.object({
  title: z.string().max(200).optional(),
  cause: z.string().max(CAUSE_MAX),
  confidence: z.enum(['low', 'medium', 'high']),
  evidenceIds: z.array(z.uuid()).max(24),
});

/** 模型输出版单条发现：附带字段语义供 StructuredOutput 使用。 */
const outputFindingSchema = z.object({
  title: z.string().min(1).max(200).describe('Short concrete title (<= 30 chars)'),
  cause: z.string().min(1).max(CAUSE_MAX).describe('One self-contained evidence-backed point (Markdown tables/lists allowed when helpful)'),
  confidence: z.enum(['low', 'medium', 'high']).describe('high = directly corroborated by evidence; medium = strong inference; low = unverified hypothesis'),
  evidenceIds: z.array(z.uuid()).max(24).describe('Existing evidence UUIDs from this run supporting this finding'),
});

/** 持久化/兼容版草案对象：kind 可选以兼容历史 state.json。 */
const storedChangeDraftObjectSchema = z.object({
  kind: z.enum(CHANGE_DRAFT_KINDS).optional(),
  title: z.string().max(200),
  target: z.string().max(500),
  proposal: z.string().max(PROPOSAL_MAX),
  impact: z.string().max(1000),
  verification: z.string().max(1000),
  rollback: z.string().max(1000),
});

export const changeDraftSchema = z.union([
  z.string().max(PROPOSAL_MAX),
  storedChangeDraftObjectSchema,
]);
export type ChangeDraft = z.infer<typeof changeDraftSchema>;
export type ChangeDraftObject = z.infer<typeof storedChangeDraftObjectSchema>;

const outputChangeDraftBase = {
  title: z.string().min(1).max(200).describe('Short action-oriented draft title (<= 30 chars)'),
  target: z.string().min(1).max(500).describe('Exact file:symbol, config key, table/index, container, or workload observed in evidence; never invent paths'),
  proposal: z.string().min(1).max(PROPOSAL_MAX).describe('Review-ready exact diff, SQL/DDL, config snippet, or command (Markdown fenced code allowed); mark unknown values as <PLACEHOLDER>; no vague advice'),
  impact: z.string().min(1).max(1000).describe('Operational risks, side effects, lock/restart/downtime scope, and blast radius (not generic benefits)'),
  verification: z.string().min(1).max(1000).describe('Concrete check (command, SQL, metric, or log signal) and expected threshold confirming success'),
  rollback: z.string().min(1).max(1000).describe('Exact executable rollback command or revert procedure (state explicitly if irreversible)'),
};

const incidentChangeDraftSchema = z.object({
  kind: z.enum(['mitigation', 'fix']).describe("'mitigation' for immediate service recovery/containment; 'fix' for permanent root-cause fix"),
  ...outputChangeDraftBase,
});

const generalChangeDraftSchema = z.object({
  kind: z.enum(CHANGE_DRAFT_KINDS).describe("'change' for planned code/SQL/config change, 'fix' for bug fix, 'mitigation' for short-term workaround"),
  ...outputChangeDraftBase,
});

/** 持久化与前后端通用的完整报告契约：nextSteps/changeDrafts 缺省自动补 []，兼容旧数据与按模式裁剪的模型输出。 */
export const reportSchema = z.object({
  summary: z.string().max(SUMMARY_MAX).optional(),
  findings: z.array(storedFindingSchema).max(12),
  gaps: z.array(z.string().max(1000)).max(12),
  nextSteps: z.array(z.string().max(1600)).max(12).default([]),
  changeDrafts: z.array(changeDraftSchema).max(8).default([]),
});
export type Report = z.infer<typeof reportSchema>;

const incidentReportOutputSchema = z.object({
  summary: z.string().min(1).max(SUMMARY_MAX).describe('Direct 1-3 sentence root-cause conclusion first, followed by main supporting evidence'),
  findings: z.array(outputFindingSchema).max(12).describe('Root-cause chain and corroborating evidence ordered from most to least important'),
  gaps: z.array(z.string().max(1000)).max(12).describe('Unconfirmed impact scope, missing evidence, or assumptions still open; empty array if none'),
  nextSteps: z.array(z.string().max(1600)).max(12).describe('Manual checks still required to close gaps; never repeat changeDrafts or rephrase gaps; empty array when root cause is fully confirmed'),
  changeDrafts: z.array(incidentChangeDraftSchema).max(8).describe('Concrete remediation drafts ordered mitigation-first then fix; leave empty if root cause is unconfirmed or no clear target exists'),
});

const generalReportOutputSchema = z.object({
  summary: z.string().min(1).max(SUMMARY_MAX).describe('Direct 1-3 sentence answer to the engineering question, conclusion first with key code/live evidence'),
  findings: z.array(outputFindingSchema).max(12).describe('Analysis points contrasting repository code behavior and live observations, ordered by importance'),
  gaps: z.array(z.string().max(1000)).max(12).describe('Assumptions, boundary conditions, or runtime unknowns still to verify; empty array if none'),
  changeDrafts: z.array(generalChangeDraftSchema).max(8).describe('Proposed code/SQL/DDL/config changes ONLY when the question calls for a concrete change; leave empty for pure read-only explanation or evaluation'),
});

const dataReportOutputSchema = z.object({
  summary: z.string().min(1).max(SUMMARY_MAX).describe('Direct numeric answer first (compact Markdown summary table allowed for grouped/TopN/trend results), followed by one concise sentence stating key definitions'),
  findings: z.array(outputFindingSchema).max(12).describe('Concrete numeric conclusions or breakdown tables (GFM tables allowed), each citing supporting sql_query/analyze evidenceIds'),
  gaps: z.array(z.string().max(1000)).max(12).describe('Metric definitions used (time range, filters, deduplication, units), plus any truncation, missing data, or open assumptions'),
  nextSteps: z.array(z.string().max(1600)).max(12).describe('Optional 0-3 concrete follow-up drill-down queries phrased as direct questions the user can ask next; leave empty when no further slice is needed'),
});

/** 各模式严格版输出契约（zod 单一源），按模式裁剪掉无意义字段。 */
export const REPORT_OUTPUT_SCHEMAS: Record<RunMode, z.ZodObject<z.ZodRawShape>> = {
  incident: incidentReportOutputSchema,
  general: generalReportOutputSchema,
  data: dataReportOutputSchema,
};

/** 兼容默认导出（故障诊断严格契约）。 */
export const reportOutputSchema = incidentReportOutputSchema;

export const jsonSchemaOf = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
};

/** 各模式由 zod 导出的 StructuredOutput JSON Schema（CodeAI 引擎按 run.mode 选用）。 */
export const REPORT_OUTPUT_JSON_SCHEMAS: Record<RunMode, Record<string, unknown>> = {
  incident: jsonSchemaOf(incidentReportOutputSchema),
  general: jsonSchemaOf(generalReportOutputSchema),
  data: jsonSchemaOf(dataReportOutputSchema),
};

export const reportOutputJsonSchemaFor = (mode: RunMode): Record<string, unknown> =>
  REPORT_OUTPUT_JSON_SCHEMAS[mode] ?? REPORT_OUTPUT_JSON_SCHEMAS.incident;

/** 兼容默认导出（故障诊断 StructuredOutput JSON Schema）。 */
export const REPORT_OUTPUT_JSON_SCHEMA = REPORT_OUTPUT_JSON_SCHEMAS.incident;
