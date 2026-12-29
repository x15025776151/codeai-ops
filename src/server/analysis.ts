import { ANALYZE_ACTIONS, type AnalyzeInput, type ResultColumn, type ResultTable } from '../shared/contracts.js';
import { boundTable } from './tableOps.js';

type Cell = ResultTable['rows'][number][number];
type Row = Record<string, Cell>;
/** zod 入参里 limit 可选（schema 侧有 default）；纯函数内部统一按已填充值处理。 */
type ResolvedAnalyze = AnalyzeInput & { limit: number };
const resolveAnalyze = (input: AnalyzeInput): ResolvedAnalyze => ({ ...input, limit: input.limit ?? 500 });

const metricName = (metric: NonNullable<AnalyzeInput['metrics']>[number], index: number) => metric.as ?? `${metric.fn}_${metric.column ?? `rows${index}`}`;

function columnIndex(table: ResultTable, name: string): number {
  const index = table.columns.findIndex(column => column.name === name);
  if (index < 0) throw new Error(`column "${name}" not found; available: ${table.columns.map(column => column.name).join(', ')}`);
  return index;
}

function numeric(cell: Cell | undefined): number | null {
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell : null;
  if (typeof cell === 'string' && cell.trim() !== '' && Number.isFinite(Number(cell))) return Number(cell);
  return null;
}

/** filter 谓词：数值比较把两侧转数；in 只接受字符串数组；isNull/notNull 忽略 value。 */
function matches(row: Row, filter: NonNullable<AnalyzeInput['filters']>[number]): boolean {
  const cell = row[filter.field];
  switch (filter.op) {
    case 'isNull': return cell === null || cell === undefined;
    case 'notNull': return cell !== null && cell !== undefined;
    case 'in': return cell !== null && cell !== undefined && Array.isArray(filter.value) && filter.value.map(String).includes(String(cell));
    case 'contains': return typeof cell === 'string' && typeof filter.value === 'string' && cell.includes(filter.value);
    case 'notContains': return typeof cell === 'string' && typeof filter.value === 'string' && !cell.includes(filter.value);
    case '=': return cell === null || filter.value === null ? cell === filter.value : String(cell) === String(filter.value);
    case '!=': return cell === null || filter.value === null ? cell !== filter.value : String(cell) !== String(filter.value);
    default: {
      const left = numeric(cell);
      const right = numeric(filter.value as Cell);
      if (left === null || right === null) return false;
      if (filter.op === '>') return left > right;
      if (filter.op === '>=') return left >= right;
      if (filter.op === '<') return left < right;
      return left <= right;
    }
  }
}

const percentile = (values: number[], p: number) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
};

function aggregate(values: Cell[], fn: NonNullable<AnalyzeInput['metrics']>[number]['fn']): number | null {
  if (fn === 'count') return values.length;
  const numbers = values.map(numeric).filter((value): value is number => value !== null);
  if (!numbers.length) return null;
  switch (fn) {
    case 'sum': return numbers.reduce((sum, value) => sum + value, 0);
    case 'avg': return numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
    case 'min': return Math.min(...numbers);
    case 'max': return Math.max(...numbers);
    case 'p50': return percentile(numbers, 50);
    case 'p90': return percentile(numbers, 90);
    case 'p99': return percentile(numbers, 99);
  }
}

/** 分组键：多列用 JSON 数组序列化，避免 "a|b" 拼接歧义。 */
const groupKey = (row: Row, groupBy: string[]) => JSON.stringify(groupBy.map(name => row[name] ?? null));

/** 排序前校验 orderBy 引用的列存在于当前列集（filter 用原表列，aggregate/compare 用输出列）。 */
function sortRows(rows: Row[], orderBy: ResolvedAnalyze['orderBy'], columns: ResultColumn[]): Row[] {
  if (!orderBy?.length) return rows;
  const names = columns.map(column => column.name);
  const types = new Map(columns.map(column => [column.name, column.type]));
  for (const { column } of orderBy!) {
    if (!names.includes(column)) throw new Error(`column "${column}" not found; available: ${names.join(', ')}`);
  }
  return [...rows].sort((a, b) => {
    for (const { column, direction } of orderBy!) {
      const left = a[column] ?? null;
      const right = b[column] ?? null;
      const comparable = (types.get(column) === 'number' || types.get(column) === 'time') && numeric(left) !== null && numeric(right) !== null;
      const compared = comparable ? numeric(left)! - numeric(right)! : String(left ?? '').localeCompare(String(right ?? ''));
      if (compared !== 0) return direction === 'desc' ? -compared : compared;
    }
    return 0;
  });
}

/** 公共尾部：按列顺序投影成矩阵 → limit 截断 → 有界化。 */
function finish(rows: Row[], columns: ResultColumn[], input: ResolvedAnalyze, truncated: boolean, note?: string): ResultTable {
  const kept = rows.slice(0, input.limit);
  const omitted = rows.length - kept.length;
  const mergedNote = [note, omitted > 0 ? `omittedRows=${omitted} (limit ${input.limit})` : ''].filter(Boolean).join('; ').slice(0, 1000) || undefined;
  return boundTable({ columns, rows: kept.map(row => columns.map(column => row[column.name] ?? null)), truncated: truncated || omitted > 0, ...(mergedNote ? { note: mergedNote } : {}) });
}

/** 对一条结果表做一次纯函数变换：filter → aggregate/compare → orderBy → limit；不访问任何资源。 */
export function applyAnalyze(table: ResultTable, input: AnalyzeInput): ResultTable {
  const resolved = resolveAnalyze(input);
  if (!ANALYZE_ACTIONS.includes(resolved.action)) throw new Error(`unknown analyze action "${resolved.action}"`);
  const rows: Row[] = table.rows.map(row => Object.fromEntries(table.columns.map((column, index) => [column.name, row[index] ?? null])));
  for (const filter of resolved.filters ?? []) columnIndex(table, filter.field);
  const filtered = resolved.filters?.length ? rows.filter(row => resolved.filters!.every(filter => matches(row, filter))) : rows;

  if (resolved.action === 'filter') {
    const ordered = sortRows(filtered, resolved.orderBy, table.columns);
    return finish(ordered, table.columns, resolved, table.truncated, table.note);
  }

  const groupBy = resolved.groupBy ?? [];
  for (const name of groupBy) columnIndex(table, name);
  const metrics = resolved.metrics ?? [];
  if (!metrics.length) throw new Error(`${resolved.action} requires at least one metric in metrics`);
  for (const metric of metrics) if (metric.fn !== 'count' && !metric.column) throw new Error(`metric ${metric.fn} requires a column`);
  for (const metric of metrics) if (metric.column) columnIndex(table, metric.column);

  const groups = new Map<string, Row[]>();
  for (const row of filtered) {
    const key = groupKey(row, groupBy);
    const bucket = groups.get(key);
    if (bucket) bucket.push(row); else groups.set(key, [row]);
  }
  const groupColumns: ResultColumn[] = groupBy.map(name => ({ name, type: table.columns[columnIndex(table, name)].type }));
  const groupRow = (key: string): Row => {
    const keys = JSON.parse(key) as Cell[];
    return Object.fromEntries(groupBy.map((name, index) => [name, keys[index]]));
  };
  const valueOf = (metric: NonNullable<AnalyzeInput['metrics']>[number], bucket: Row[]) => metric.fn === 'count' ? bucket.length : aggregate(bucket.map(row => row[metric.column!]), metric.fn);

  if (resolved.action === 'aggregate') {
    const columns = [...groupColumns];
    metrics.forEach((metric, index) => columns.push({ name: metricName(metric, index), type: 'number' }));
    const out = [...groups.entries()].map(([key, bucket]) => {
      const record = groupRow(key);
      metrics.forEach((metric, index) => { record[metricName(metric, index)] = valueOf(metric, bucket); });
      return record;
    });
    return finish(sortRows(out, resolved.orderBy, columns), columns, resolved, table.truncated, table.note);
  }

  // compare：先算各组指标，再按 orderBy（或默认分组键升序）排序；首组作为基准组，输出 value / _baseline / _deltaPct
  const metricNames = metrics.map((metric, index) => metricName(metric, index));
  const metricColumns: ResultColumn[] = metricNames.map(name => ({ name, type: 'number' }));
  const rawGrouped = [...groups.entries()].map(([key, bucket]) => {
    const record = groupRow(key);
    metrics.forEach((metric, index) => { record[metricNames[index]] = valueOf(metric, bucket); });
    return record;
  });
  const defaultOrder = groupBy.map(column => ({ column, direction: 'asc' as const }));
  const sortedGrouped = sortRows(rawGrouped, resolved.orderBy?.length ? resolved.orderBy : defaultOrder, [...groupColumns, ...metricColumns]);
  const baselineRecord = sortedGrouped[0];
  const baselineKey = baselineRecord ? groupKey(baselineRecord, groupBy) : '(none)';
  const columns: ResultColumn[] = [...groupColumns];
  metricNames.forEach(name => {
    columns.push({ name, type: 'number' }, { name: `${name}_baseline`, type: 'number' }, { name: `${name}_deltaPct`, type: 'number' });
  });
  const deltaPct = (value: number | null, base: number | null) => value === null || base === null || base === 0 ? null : Math.round(((value - base) / base) * 10_000) / 100;
  const out = sortedGrouped.map(record => {
    const next: Row = { ...record };
    metricNames.forEach(name => {
      const value = typeof record[name] === 'number' ? record[name] : null;
      const base = baselineRecord && typeof baselineRecord[name] === 'number' ? baselineRecord[name] : null;
      next[name] = value;
      next[`${name}_baseline`] = base;
      next[`${name}_deltaPct`] = deltaPct(value, base);
    });
    return next;
  });
  return finish(out, columns, resolved, table.truncated, `baseline group ${baselineKey}`);
}

export function describeAnalyzeTool(): string {
  return `Transform an existing result table from this conversation without re-collecting. Input: evidenceId (from a previous collect or analyze result), action (filter | aggregate | compare) and optional filters [{field, op, value}] with op one of = != > >= < <= contains notContains in isNull notNull, groupBy [column], metrics [{fn: count|sum|avg|min|max|p50|p90|p99, column?, as?}], orderBy [{column, direction: asc|desc}] and limit (default 500). filter keeps matching rows of the original table; aggregate collapses rows into one row per group (omit groupBy for a single total row); compare adds <metric>_baseline and <metric>_deltaPct columns against the baseline group, which is the first group in orderBy order (or the first group in key order without orderBy). Only evidence created in this conversation with a result table can be analyzed; chain analyze calls by passing the evidence id of a previous analyze result. The output is a new result table registered as evidence that findings can cite.`;
}
