import type { DataTableSpec, ResultColumn, ResultTable, SqlChunkedSpec } from '../shared/contracts.js';
import { formatSqlFailure, isSqlTimeoutError } from './dbDiagnostics.js';
import { guardReadOnlySql, type SqlDialect } from './sqlGuard.js';
import { enforceSqlPlanGuard, type PlanExplainRunner, type PlanGuardConfig } from './sqlPlanGuard.js';
import { boundTable, inferColumns, rowsToMatrix } from './tableOps.js';

export const MAX_ROWS_PER_CHUNK = 2_000;
const MAX_ADAPTIVE_SPLIT_DEPTH = 5;
const MIN_TIME_CHUNK_MS = 15 * 60_000; // 15 分钟
const MIN_INT_CHUNK_SPAN = 1_000;
const PLACEHOLDER_REGEX = /\{\{(chunk_start|chunk_end)\}\}/g;
const NAIVE_DATETIME_REGEX = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/;

type BoundValue = string | number;
type ChunkSlice = { start: number; end: number; depth: number };

export interface CompiledChunkSql {
  sql: string;
  bindOrder: Array<'start' | 'end'>;
}

/** 校验并编译带 {{chunk_start}} / {{chunk_end}} 的只读模板 SQL 为驱动原生参数绑定。 */
export function compileChunkedSql(template: string, dialect: SqlDialect): CompiledChunkSql {
  if (!template.includes('{{chunk_start}}') || !template.includes('{{chunk_end}}')) {
    throw new Error('sql_chunked_query sql must contain both {{chunk_start}} and {{chunk_end}} placeholders');
  }
  const probeSql = template.replace(PLACEHOLDER_REGEX, '0');
  const guarded = guardReadOnlySql(probeSql, dialect);
  if (!/^(SELECT|WITH)\b/i.test(guarded)) {
    throw new Error('sql_chunked_query only supports a single read-only SELECT or WITH statement');
  }
  // 同步把原文末尾分号去掉并按占位符顺序替换为驱动参数
  const trimmed = template.trim().replace(/;\s*$/, '');
  const bindOrder: Array<'start' | 'end'> = [];
  let pgIndex = 0;
  const compiled = trimmed.replace(PLACEHOLDER_REGEX, (_match, key: string) => {
    bindOrder.push(key === 'chunk_start' ? 'start' : 'end');
    if (dialect === 'mysql') return '?';
    pgIndex += 1;
    return `$${pgIndex}`;
  });
  return { sql: compiled, bindOrder };
}

/** 解析时间步长，如 "30m" / "6h" / "1d" / "7d"。 */
export function parseTimeStepMs(step: string | number): number {
  if (typeof step !== 'string') throw new Error('time chunkMode requires a string initialStep like "1d" or "6h"');
  const match = /^(\d+)([mhdw])$/i.exec(step.trim());
  if (!match) throw new Error(`Invalid time initialStep "${step}"; use e.g. 30m, 6h, 1d, 7d`);
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 7 * 86_400_000;
  const ms = value * multiplier;
  if (!Number.isFinite(ms) || ms < MIN_TIME_CHUNK_MS) {
    throw new Error(`initialStep must be at least 15m (received "${step}")`);
  }
  return ms;
}

interface TimeCodec {
  startMs: number;
  endMs: number;
  format(ms: number): string;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
function formatUtcWallClock(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function parseTimeBound(raw: string | number): { ms: number; naive: boolean } {
  if (typeof raw !== 'string') throw new Error('time chunkMode requires string rangeStart and rangeEnd');
  const trimmed = raw.trim();
  const naive = NAIVE_DATETIME_REGEX.exec(trimmed);
  if (naive) {
    const [, y, m, d, h = '00', min = '00', s = '00'] = naive;
    return { ms: Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h), Number(min), Number(s)), naive: true };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp "${raw}"; use YYYY-MM-DD HH:mm:ss or ISO-8601`);
  return { ms, naive: false };
}

/** 构造时间边界编解码器：MySQL 5.7 严格模式统一输出 YYYY-MM-DD HH:mm:ss，避免 T/Z 触发 1292 报错。 */
export function buildTimeCodec(rangeStart: string | number, rangeEnd: string | number, dialect: SqlDialect): TimeCodec {
  const start = parseTimeBound(rangeStart);
  const end = parseTimeBound(rangeEnd);
  if (end.ms <= start.ms) throw new Error('rangeEnd must be strictly greater than rangeStart');
  const useWallClock = dialect === 'mysql' || (start.naive && end.naive);
  return {
    startMs: start.ms,
    endMs: end.ms,
    format: ms => useWallClock ? formatUtcWallClock(ms) : new Date(ms).toISOString(),
  };
}

export function buildInitialSlices(spec: SqlChunkedSpec, dialect: SqlDialect): { slices: ChunkSlice[]; formatBound: (n: number) => BoundValue } {
  let start: number;
  let end: number;
  let step: number;
  let formatBound: (n: number) => BoundValue;

  if (spec.chunkMode === 'time') {
    const codec = buildTimeCodec(spec.rangeStart, spec.rangeEnd, dialect);
    start = codec.startMs;
    end = codec.endMs;
    step = parseTimeStepMs(spec.initialStep);
    formatBound = codec.format;
  } else {
    if (typeof spec.rangeStart !== 'number' || typeof spec.rangeEnd !== 'number') {
      throw new Error('integer chunkMode requires integer rangeStart and rangeEnd');
    }
    if (typeof spec.initialStep !== 'number' || !Number.isInteger(spec.initialStep) || spec.initialStep < 1) {
      throw new Error('integer chunkMode requires a positive integer initialStep');
    }
    if (spec.rangeEnd <= spec.rangeStart) throw new Error('rangeEnd must be strictly greater than rangeStart');
    start = spec.rangeStart;
    end = spec.rangeEnd;
    step = spec.initialStep;
    formatBound = n => n;
  }

  const estimatedCount = Math.ceil((end - start) / step);
  if (estimatedCount > spec.maxChunks) {
    throw new Error(`Initial range produces ${estimatedCount} chunks, exceeding maxChunks (${spec.maxChunks}). Increase initialStep or raise maxChunks (up to 240).`);
  }
  const slices: ChunkSlice[] = [];
  for (let cursor = start; cursor < end; cursor += step) {
    slices.push({ start: cursor, end: Math.min(end, cursor + step), depth: 0 });
  }
  return { slices, formatBound };
}

type Cell = ResultTable['rows'][number][number];

function toNumeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** 宿主侧精确归并各分片结果：支持 groupBy + sum/min/max，避免浮点误差与空值丢失。 */
export function mergeChunkRows(
  allChunkRows: Array<Array<Record<string, unknown>>>,
  spec: Pick<SqlChunkedSpec, 'groupBy' | 'aggregations'>,
  note: string,
): ResultTable {
  const flat = allChunkRows.flat();
  if (!flat.length) {
    const fallbackCols: ResultColumn[] = [
      ...spec.groupBy.map(name => ({ name, type: 'string' as const })),
      ...spec.aggregations.map(agg => ({ name: agg.column, type: 'number' as const })),
    ];
    return boundTable({
      columns: fallbackCols.length ? fallbackCols : [{ name: 'result', type: 'null' }],
      rows: [],
      truncated: false,
      note,
    });
  }

  const sampleCols = inferColumns(flat);
  const colNames = new Set(sampleCols.map(c => c.name));
  for (const g of spec.groupBy) {
    if (!colNames.has(g)) throw new Error(`sql_chunked_query groupBy column "${g}" not found in query output (available: ${[...colNames].join(', ')})`);
  }
  for (const agg of spec.aggregations) {
    if (!colNames.has(agg.column)) throw new Error(`sql_chunked_query aggregation column "${agg.column}" not found in query output (available: ${[...colNames].join(', ')})`);
  }

  // 未指定 aggregations 时直接拼接（校验行归属，保留原始列序）
  if (!spec.aggregations.length) {
    return boundTable({
      columns: sampleCols,
      rows: rowsToMatrix(flat, sampleCols),
      truncated: false,
      note,
    });
  }

  const outputColumns: ResultColumn[] = [
    ...spec.groupBy.map(name => sampleCols.find(c => c.name === name) ?? { name, type: 'string' as const }),
    ...spec.aggregations.map(agg => ({ name: agg.column, type: 'number' as const })),
  ];
  const groups = new Map<string, Record<string, Cell>>();

  for (const row of flat) {
    const keyTuple = spec.groupBy.map(col => {
      const v = row[col];
      if (v === null || v === undefined) return null;
      return typeof v === 'object' ? JSON.stringify(v) : v as string | number | boolean;
    });
    const key = JSON.stringify(keyTuple);
    let acc = groups.get(key);
    if (!acc) {
      acc = {};
      spec.groupBy.forEach((col, i) => { acc![col] = keyTuple[i]; });
      for (const agg of spec.aggregations) acc[agg.column] = null;
      groups.set(key, acc);
    }
    for (const agg of spec.aggregations) {
      const val = toNumeric(row[agg.column]);
      if (val === null) continue;
      const prev = acc[agg.column] as number | null;
      if (prev === null) acc[agg.column] = val;
      else if (agg.op === 'sum') acc[agg.column] = Math.round((prev + val) * 1e9) / 1e9;
      else if (agg.op === 'min') acc[agg.column] = Math.min(prev, val);
      else acc[agg.column] = Math.max(prev, val);
    }
  }

  const rows = [...groups.values()].map(record => outputColumns.map(col => record[col.name] ?? null));
  return boundTable({ columns: outputColumns, rows, truncated: false, note });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ChunkQueryDriver extends PlanExplainRunner {
  queryChunk(sql: string, params: BoundValue[], timeoutMs: number): Promise<Array<Record<string, unknown>>>;
}

export interface RunChunkedOptions {
  dialect: SqlDialect;
  spec: SqlChunkedSpec;
  driver: ChunkQueryDriver;
  signal: AbortSignal;
  semanticTables?: readonly DataTableSpec[];
  planGuardConfig?: PlanGuardConfig;
}

interface ChunkProgress {
  startedAt: number;
  completedChunks: number;
  remainingChunks: number;
  adaptiveSplits: number;
  lastCompletedEnd?: number;
  formatBound: (n: number) => BoundValue;
}

function throwIfChunkedAborted(signal: AbortSignal, progress: ChunkProgress): void {
  if (!signal.aborted) return;
  const reason = signal.reason as { name?: string } | undefined;
  if (reason?.name === 'TimeoutError') {
    const elapsedSec = Math.max(1, Math.round((Date.now() - progress.startedAt) / 1000));
    const where = progress.lastCompletedEnd !== undefined
      ? `completed ${progress.completedChunks} chunks up to ${progress.formatBound(progress.lastCompletedEnd)} (${progress.remainingChunks} remaining, adaptiveSplits=${progress.adaptiveSplits})`
      : `failed before completing first chunk (${progress.remainingChunks} remaining, adaptiveSplits=${progress.adaptiveSplits})`;
    throw new Error(`sql_chunked_query exceeded overall timeout (${elapsedSec}s): ${where}. Narrow the range, adjust initialStep, or split into smaller sequential sql_chunked_query calls.`);
  }
  signal.throwIfAborted();
}

/**
 * 串行低冲击自适应分片聚合执行器：
 * - 第 0 片先走 EXPLAIN 预检闸门，拒绝无索引分片放大线上风险；
 * - 严格串行（concurrency = 1）+ 片间 cooldown 保护生产 OLTP；
 * - 单片触发语句超时时自动二分拆片重跑；
 * - 所有分片全部完成后在宿主侧精确归并，绝不返回残缺汇总。
 */
export async function executeChunkedSql(options: RunChunkedOptions): Promise<ResultTable> {
  const { dialect, spec, driver, signal, semanticTables, planGuardConfig: guardCfg } = options;
  const startedAt = Date.now();
  const compiled = compileChunkedSql(spec.sql, dialect);
  const { slices, formatBound } = buildInitialSlices(spec, dialect);
  const paramsFor = (slice: ChunkSlice): BoundValue[] =>
    compiled.bindOrder.map(which => formatBound(which === 'start' ? slice.start : slice.end));

  const queue: ChunkSlice[] = [...slices];
  const collected: Array<Array<Record<string, unknown>>> = [];
  let executedChunks = 0;
  let completedChunks = 0;
  let adaptiveSplits = 0;
  let lastCompletedEnd: number | undefined;
  const progress = (inFlight = 0): ChunkProgress => ({
    startedAt,
    completedChunks,
    remainingChunks: queue.length + inFlight,
    adaptiveSplits,
    lastCompletedEnd,
    formatBound,
  });

  throwIfChunkedAborted(signal, progress());

  // Chunk #0 EXPLAIN 预检：验证首片走索引且扫描行数可控
  if (slices.length > 0) {
    try {
      await enforceSqlPlanGuard(dialect, compiled.sql, driver, {
        params: paramsFor(slices[0]),
        semanticTables,
        config: guardCfg,
      });
    } catch (error) {
      throwIfChunkedAborted(signal, progress());
      throw error;
    }
  }

  while (queue.length > 0) {
    throwIfChunkedAborted(signal, progress());
    if (executedChunks >= spec.maxChunks) {
      const done = lastCompletedEnd !== undefined ? `completed up to ${formatBound(lastCompletedEnd)}` : 'no chunks completed';
      throw new Error(`sql_chunked_query reached maxChunks limit (${spec.maxChunks}, ${done}). Narrow the time range or increase initialStep.`);
    }
    const current = queue.shift()!;
    executedChunks += 1;
    try {
      const rows = await driver.queryChunk(compiled.sql, paramsFor(current), spec.perChunkTimeoutMs);
      if (rows.length > MAX_ROWS_PER_CHUNK) {
        throw new Error(`A single chunk [${formatBound(current.start)}, ${formatBound(current.end)}) returned >${MAX_ROWS_PER_CHUNK} rows. Aggregate to fewer groups in SQL (avoid high-cardinality GROUP BY) to prevent truncated partial totals.`);
      }
      collected.push(rows);
      completedChunks += 1;
      lastCompletedEnd = current.end;
      if (queue.length > 0 && spec.cooldownMs > 0) {
        await sleepAbortable(spec.cooldownMs, signal);
      }
    } catch (error) {
      throwIfChunkedAborted(signal, progress(1));
      if (isSqlTimeoutError(dialect, error)) {
        const span = current.end - current.start;
        const minSpan = spec.chunkMode === 'time' ? MIN_TIME_CHUNK_MS : MIN_INT_CHUNK_SPAN;
        if (current.depth < MAX_ADAPTIVE_SPLIT_DEPTH && span >= minSpan * 2) {
          const mid = current.start + Math.floor(span / 2);
          queue.unshift(
            { start: current.start, end: mid, depth: current.depth + 1 },
            { start: mid, end: current.end, depth: current.depth + 1 },
          );
          adaptiveSplits += 1;
          continue;
        }
        const done = lastCompletedEnd !== undefined ? `completed up to ${formatBound(lastCompletedEnd)}` : 'failed on first chunk';
        throw new Error(`Chunk [${formatBound(current.start)}, ${formatBound(current.end)}) still timed out after ${spec.perChunkTimeoutMs}ms (${done}, splits=${adaptiveSplits}). Check index selectivity or query a pre-aggregated summary table.`);
      }
      throw formatSqlFailure(dialect, error, spec.sql);
    }
  }

  const elapsedMs = Date.now() - startedAt;
  const note = `chunked serial query: chunks=${completedChunks}, adaptiveSplits=${adaptiveSplits}, elapsedMs=${elapsedMs}, range=[${formatBound(slices[0].start)}, ${formatBound(slices[slices.length - 1].end)}), cooldownMs=${spec.cooldownMs}`;
  return mergeChunkRows(collected, spec, note);
}
