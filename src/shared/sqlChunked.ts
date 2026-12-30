import { z } from 'zod';

export const CHUNK_MODES = ['time', 'integer'] as const;
export type ChunkMode = typeof CHUNK_MODES[number];

export const CHUNK_MERGE_OPS = ['sum', 'min', 'max'] as const;
export type ChunkMergeOp = typeof CHUNK_MERGE_OPS[number];

export const CHUNK_DEFAULT_TIMEOUT_MS = 12_000;
export const CHUNK_MAX_TIMEOUT_MS = 20_000;
export const CHUNK_DEFAULT_COOLDOWN_MS = 100;
export const CHUNK_DEFAULT_MAX_CHUNKS = 120;
export const CHUNK_MAX_CHUNKS_LIMIT = 240;

export const chunkAggregationSchema = z.object({
  column: z.string().trim().min(1).max(80).describe('Result column name produced by each chunk SQL'),
  op: z.enum(CHUNK_MERGE_OPS).describe('Additive merge operator across chunks: sum (use for COUNT/SUM), min, or max'),
}).strict();
export type ChunkAggregation = z.infer<typeof chunkAggregationSchema>;

/** 串行低冲击分片聚合入参：由宿主按半开区间 [start, end) 逐片查询并在内存中归并可加指标。 */
export const sqlChunkedSpecSchema = z.object({
  sql: z.string().trim().min(1).max(8000)
    .describe('Single read-only SELECT/WITH SQL using {{chunk_start}} and {{chunk_end}} half-open bounds (e.g. WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}})'),
  chunkMode: z.enum(CHUNK_MODES).describe('time for indexed DATETIME/TIMESTAMP columns; integer for indexed integer PK/user_id ranges'),
  rangeStart: z.union([z.string().trim().min(1).max(64), z.number().int()])
    .describe('Inclusive lower bound: ISO-8601 datetime string (e.g. 2026-01-01T00:00:00Z or 2026-01-01 00:00:00) for time mode, or integer for integer mode'),
  rangeEnd: z.union([z.string().trim().min(1).max(64), z.number().int()])
    .describe('Exclusive upper bound matching rangeStart type'),
  initialStep: z.union([
    z.string().trim().regex(/^\d+[mhdw]$/i, 'time step must match e.g. 30m, 6h, 1d, 7d'),
    z.number().int().min(1).max(50_000_000),
  ]).describe('Initial slice span: e.g. "1d" or "6h" for time mode, or integer batch size like 500000 for integer mode'),
  groupBy: z.array(z.string().trim().min(1).max(80)).max(8).default([])
    .describe('Group key columns from each chunk result to merge on; omit or pass [] for a single grand-total row'),
  aggregations: z.array(chunkAggregationSchema).max(20).default([])
    .describe('Columns to merge across chunks (sum for COUNT/SUM, min, max); if empty, chunk rows are concatenated after checking disjoint group keys'),
  perChunkTimeoutMs: z.number().int().min(2_000).max(CHUNK_MAX_TIMEOUT_MS).default(CHUNK_DEFAULT_TIMEOUT_MS)
    .describe('Per-chunk statement timeout in ms (2000-20000, default 12000); timed-out chunks automatically split in half'),
  cooldownMs: z.number().int().min(0).max(2_000).default(CHUNK_DEFAULT_COOLDOWN_MS)
    .describe('Pause in ms between serial chunks to protect online OLTP database (0-2000, default 100)'),
  maxChunks: z.number().int().min(1).max(CHUNK_MAX_CHUNKS_LIMIT).default(CHUNK_DEFAULT_MAX_CHUNKS)
    .describe('Hard upper bound on total executed chunks including adaptive splits (1-240, default 120)'),
}).strict();

export type SqlChunkedSpec = z.infer<typeof sqlChunkedSpecSchema>;
export type SqlChunkedInput = z.input<typeof sqlChunkedSpecSchema>;
