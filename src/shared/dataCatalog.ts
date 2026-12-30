import { z } from 'zod';
import { CHUNK_MERGE_OPS, CHUNK_MODES } from './sqlChunked.js';

export const DATA_TABLE_TIERS = ['detail', 'summary', 'dimension'] as const;
export type DataTableTier = typeof DATA_TABLE_TIERS[number];

export const DATA_PARAM_TYPES = ['date', 'datetime', 'string', 'number'] as const;
export type DataParamType = typeof DATA_PARAM_TYPES[number];

export const DATA_TABLES_MAX = 100;
export const DATA_METRICS_MAX = 100;
export const DATA_TEMPLATES_MAX = 50;

export const dataTableSpecSchema = z.object({
  id: z.uuid(),
  resourceId: z.uuid().optional(),
  table: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(300),
  tier: z.enum(DATA_TABLE_TIERS).default('detail'),
  estimatedRows: z.string().trim().max(40).optional(),
  requiredFilterColumns: z.array(z.string().trim().min(1).max(80)).max(8).default([]),
  preferredChunkColumn: z.string().trim().max(80).optional(),
  preferredChunkMode: z.enum(CHUNK_MODES).optional(),
  preferredSummaryTable: z.string().trim().max(160).optional(),
  notes: z.string().trim().max(1000).optional(),
}).strict();
export type DataTableSpec = z.infer<typeof dataTableSpecSchema>;

export const dataTableInputSchema = dataTableSpecSchema.omit({ id: true }).extend({ id: z.uuid().optional() }).strict();

export const dataMetricSpecSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(80),
  aliases: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
  definition: z.string().trim().min(1).max(800),
  sourceTables: z.array(z.string().trim().min(1).max(160)).max(10).default([]),
  additive: z.boolean().default(true),
  sqlHint: z.string().trim().max(1200).optional(),
}).strict();
export type DataMetricSpec = z.infer<typeof dataMetricSpecSchema>;

export const dataMetricInputSchema = dataMetricSpecSchema.omit({ id: true }).extend({ id: z.uuid().optional() }).strict();

export const dataQueryParamSchema = z.object({
  name: z.string().trim().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/, '参数名须为字母或下划线开头的标识符'),
  type: z.enum(DATA_PARAM_TYPES).default('string'),
  description: z.string().trim().max(200).optional(),
  defaultValue: z.string().trim().max(120).optional(),
}).strict();
export type DataQueryParam = z.infer<typeof dataQueryParamSchema>;

export const dataTemplateChunkedSchema = z.object({
  chunkMode: z.enum(CHUNK_MODES),
  initialStep: z.union([
    z.string().trim().regex(/^\d+[mhdw]$/i, '时间步长须如 1h / 6h / 1d / 7d'),
    z.number().int().min(1).max(50_000_000),
  ]),
  groupBy: z.array(z.string().trim().min(1).max(80)).max(8).default([]),
  aggregations: z.array(z.object({
    column: z.string().trim().min(1).max(80),
    op: z.enum(CHUNK_MERGE_OPS),
  }).strict()).max(20).default([]),
}).strict();

export const dataQueryTemplateSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(300),
  resourceId: z.uuid().optional(),
  sql: z.string().trim().min(1).max(8000),
  params: z.array(dataQueryParamSchema).max(12).default([]),
  chunked: dataTemplateChunkedSchema.optional(),
  verifiedAt: z.string().trim().max(64).optional(),
}).strict();
export type DataQueryTemplate = z.infer<typeof dataQueryTemplateSchema>;

export const dataQueryTemplateInputSchema = dataQueryTemplateSchema.omit({ id: true }).extend({ id: z.uuid().optional() }).strict();
export type DataQueryTemplateInput = z.input<typeof dataQueryTemplateInputSchema>;

export const projectDataCatalogSchema = z.object({
  tables: z.array(dataTableSpecSchema).max(DATA_TABLES_MAX).default([]),
  metrics: z.array(dataMetricSpecSchema).max(DATA_METRICS_MAX).default([]),
  templates: z.array(dataQueryTemplateSchema).max(DATA_TEMPLATES_MAX).default([]),
}).strict();
export type ProjectDataCatalog = z.infer<typeof projectDataCatalogSchema>;

export const projectDataCatalogInputSchema = z.object({
  tables: z.array(dataTableInputSchema).max(DATA_TABLES_MAX).default([]),
  metrics: z.array(dataMetricInputSchema).max(DATA_METRICS_MAX).default([]),
  templates: z.array(dataQueryTemplateInputSchema).max(DATA_TEMPLATES_MAX).default([]),
}).strict();
export type ProjectDataCatalogInput = z.input<typeof projectDataCatalogInputSchema>;

export const schemaImportRequestSchema = z.object({
  resourceId: z.uuid(),
}).strict();
export type SchemaImportCandidate = {
  table: string;
  estimatedRows?: string;
  sizeMb?: number;
  tier: DataTableTier;
  tableComment?: string;
  columnComments?: Array<{ column: string; comment: string }>;
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>;
  suggestedFilterColumns: string[];
  suggestedChunkColumn?: string;
  suggestedChunkMode?: 'time' | 'integer';
  suggestedSummary: string;
  suggestedNotes?: string;
};
export type SchemaImportResult = {
  resourceId: string;
  dialect: 'mysql' | 'postgresql';
  serverVersion?: string;
  candidates: SchemaImportCandidate[];
};
