import { EVIDENCE_TABLE_MAX_BYTES, resultTable, type ResultColumn, type ResultTable } from '../shared/contracts.js';
import { redact } from './redaction.js';

export function isResultTable(value: unknown): value is ResultTable {
  return resultTable.safeParse(value).success;
}

/** 单元格级脱敏：只处理字符串，数字/布尔/null 原样。 */
const redactCell = (cell: ResultTable['rows'][number][number]) => typeof cell === 'string' ? redact(cell) : cell;

function serialize(table: ResultTable) {
  return JSON.stringify({ columns: table.columns, rows: table.rows, truncated: table.truncated, ...(table.note ? { note: table.note } : {}) });
}

/** 完整表入库前的有界化：字符串单元格脱敏 → 超预算时按行二分裁剪并记录 omittedRows。 */
export function boundTable(table: ResultTable, maxBytes = EVIDENCE_TABLE_MAX_BYTES): ResultTable {
  const columns = table.columns;
  let kept = table.rows.map(row => row.map(redactCell));
  let omitted = 0;
  let text = serialize({ columns, rows: kept, truncated: table.truncated });
  // 二分到只剩 1 行仍未入预算时保留该行（truncated 标记已提示模型数据不完整），不返回空表。
  while (Buffer.byteLength(text) > maxBytes && kept.length > 1) {
    const next = Math.floor(kept.length / 2);
    omitted += kept.length - next;
    kept = kept.slice(0, next);
    text = serialize({ columns, rows: kept, truncated: true });
  }
  // 单行仍超预算时保留该行：truncated 取「原本已截 / 有行被裁 / 最终仍超预算」三者任一，提示模型数据不完整。
  const truncated = table.truncated || omitted > 0 || Buffer.byteLength(text) > maxBytes;
  if (!omitted) return { columns, rows: kept, truncated, ...(table.note ? { note: table.note } : {}) };
  return { columns, rows: kept, truncated, note: `omittedRows=${omitted}; ${table.note ?? ''}`.slice(0, 1000) };
}

/** 给模型看的摘要：紧凑 JSON，time 列的 epoch ms 转 ISO 字符串；脱敏后按字节上限截断。 */
export function renderTableExcerpt(table: ResultTable, maxBytes: number): string {
  const timeIndexes = new Set<number>();
  table.columns.forEach((column, index) => { if (column.type === 'time') timeIndexes.add(index); });
  const rows = table.rows.map(row => row.map((cell, index) => timeIndexes.has(index) && typeof cell === 'number' ? new Date(cell).toISOString() : cell));
  const text = redact(JSON.stringify({ columns: table.columns.map(column => column.name), rows, truncated: table.truncated, ...(table.note ? { note: table.note } : {}) }));
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  return `${bytes.subarray(0, Math.max(0, maxBytes - 24)).toString('utf8')}\n[OUTPUT TRUNCATED]`;
}

/** 按首行非空值推断列类型（SQL 驱动返回对象数组时使用）；空列记 null。 */
export function inferColumns(rows: Array<Record<string, unknown>>): ResultColumn[] {
  if (!rows.length) return [];
  const names = Object.keys(rows[0]);
  const columns = names.slice(0, 64).map(name => {
    const sample = rows.find(row => row[name] !== null && row[name] !== undefined)?.[name];
    const type: ResultColumn['type'] = typeof sample === 'number' ? 'number' : typeof sample === 'boolean' ? 'boolean' : sample === undefined ? 'null' : 'string';
    return { name, type };
  });
  return columns;
}

/** 把 SQL 驱动返回的对象数组转为 ResultTable 的行数组（按 inferColumns 的列顺序取值）。 */
export function rowsToMatrix(rows: Array<Record<string, unknown>>, columns: ResultColumn[]) {
  return rows.map(row => columns.map(column => {
    const value = row[column.name];
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && value !== null) return JSON.stringify(value);
    return value as string | number | boolean;
  }));
}
