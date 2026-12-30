import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import type { DataTableTier, Project, Resource, SchemaImportCandidate, SchemaImportResult } from '../shared/contracts.js';
import { openResourceConnection, type SecretStore } from './collectors/connection.js';

type SqlResource = Extract<Resource, { kind: 'mysql' | 'postgresql' }>;

export interface RawTableMeta {
  table: string;
  estimatedRows: number;
  sizeMb: number;
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>;
  columnTypes: Record<string, string>;
}

const SUMMARY_NAME_REGEX = /(^|_)(dws|ads|dm|agg|stat|stats|summary|report|daily|hourly|monthly)(_|$)/i;
const TIME_TYPE_REGEX = /(timestamp|datetime|date)/i;
const INT_TYPE_REGEX = /(int|serial|bigint|smallint)/i;
const PREFERRED_TIME_COL_REGEX = /(created?_?at|create_?time|order_?time|pay_?time|event_?time|biz_?time|log_?time|^dt$|^stat_?date$)/i;

export function formatEstimatedRows(rows: number): string | undefined {
  if (!Number.isFinite(rows) || rows <= 0) return undefined;
  if (rows >= 100_000_000) return `${(rows / 100_000_000).toFixed(1)}亿`;
  if (rows >= 1_000_000) return `${(rows / 1_000_000).toFixed(1)}M`;
  if (rows >= 1_000) return `${(rows / 1_000).toFixed(1)}K`;
  return String(Math.round(rows));
}

export function inferTableTier(table: string, estimatedRows: number): DataTableTier {
  if (SUMMARY_NAME_REGEX.test(table)) return 'summary';
  return estimatedRows >= 50_000 ? 'detail' : 'dimension';
}

/** 纯函数：根据表行数、索引与列类型推断语义候选（必选过滤列、推荐分片列与表层级）。 */
export function buildSchemaCandidates(rawTables: readonly RawTableMeta[]): SchemaImportCandidate[] {
  return rawTables.map(meta => {
    const tier = inferTableTier(meta.table, meta.estimatedRows);
    const leadingCols = [...new Set(meta.indexes.map(idx => idx.columns[0]).filter((c): c is string => Boolean(c)))];
    const timeIndexed = leadingCols.filter(col => TIME_TYPE_REGEX.test(meta.columnTypes[col.toLowerCase()] ?? ''));
    const intIndexed = leadingCols.filter(col => INT_TYPE_REGEX.test(meta.columnTypes[col.toLowerCase()] ?? ''));

    const preferredTime = timeIndexed.find(col => PREFERRED_TIME_COL_REGEX.test(col)) ?? timeIndexed[0];
    const primaryIdx = meta.indexes.find(idx => idx.name.toUpperCase() === 'PRIMARY' || idx.name.endsWith('_pkey'));
    const primaryCol = primaryIdx?.columns[0];
    const primaryIsInt = primaryCol ? INT_TYPE_REGEX.test(meta.columnTypes[primaryCol.toLowerCase()] ?? '') : false;

    const suggestedChunkColumn = preferredTime ?? (primaryIsInt ? primaryCol : intIndexed[0]);
    const suggestedChunkMode = preferredTime ? 'time' as const : suggestedChunkColumn ? 'integer' as const : undefined;
    const suggestedFilterColumns = tier === 'detail'
      ? [...new Set([preferredTime, ...timeIndexed].filter((c): c is string => Boolean(c)))].slice(0, 3)
      : [];
    if (tier === 'detail' && !suggestedFilterColumns.length && suggestedChunkColumn) {
      suggestedFilterColumns.push(suggestedChunkColumn);
    }

    return {
      table: meta.table,
      estimatedRows: formatEstimatedRows(meta.estimatedRows),
      sizeMb: meta.sizeMb,
      tier,
      indexes: meta.indexes,
      suggestedFilterColumns,
      ...(suggestedChunkColumn ? { suggestedChunkColumn, suggestedChunkMode } : {}),
    };
  });
}

function parsePgIndexCols(indexDef: string): { unique: boolean; columns: string[] } {
  const unique = /\bUNIQUE\s+INDEX\b/i.test(indexDef);
  const match = /\(([^)]+)\)/.exec(indexDef);
  const columns = match ? match[1].split(',').map(part => part.trim().replace(/^"|"$/g, '')).filter(Boolean) : [];
  return { unique, columns };
}

/** 只读扫描 MySQL（兼容 5.7/8.0）或 PostgreSQL 的 Top 50 大表及索引元数据，用于一键导入数据语义层。 */
export async function inspectSqlResourceSchema(
  project: Project,
  resource: SqlResource,
  secrets: SecretStore,
  signal: AbortSignal,
): Promise<SchemaImportResult> {
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const password = await secrets.get(resource.id);
  const connection = await openResourceConnection(project, resource, secrets, timeoutSignal);
  try {
    if (resource.kind === 'mysql') {
      const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectTimeout: 5000, multipleStatements: false });
      const onAbort = () => db.destroy();
      timeoutSignal.addEventListener('abort', onAbort, { once: true });
      try {
        await db.query('SET SESSION TRANSACTION READ ONLY');
        await db.query('SET SESSION MAX_EXECUTION_TIME = 10000');
        const [verRows] = await db.query('SELECT VERSION() AS version');
        const serverVersion = Array.isArray(verRows) ? String((verRows[0] as Record<string, unknown> | undefined)?.version ?? '') || undefined : undefined;
        const [tableRows] = await db.query(
          `SELECT TABLE_NAME AS table_name, COALESCE(TABLE_ROWS, 0) AS estimated_rows,
                  ROUND((COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)) / 1024 / 1024, 1) AS size_mb
             FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
            ORDER BY (COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)) DESC
            LIMIT 50`,
        );
        const tables = (Array.isArray(tableRows) ? tableRows : []) as Array<Record<string, unknown>>;
        if (!tables.length) return { resourceId: resource.id, dialect: 'mysql', serverVersion, candidates: [] };
        const names = tables.map(r => String(r.table_name));
        const placeholders = names.map(() => '?').join(',');
        const [statRows] = await db.query(
          `SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS column_name
             FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})
            ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
          names,
        );
        const [colRows] = await db.query(
          `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, DATA_TYPE AS data_type
             FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`,
          names,
        );
        const idxByTable = new Map<string, Map<string, { unique: boolean; columns: string[] }>>();
        for (const row of (Array.isArray(statRows) ? statRows : []) as Array<Record<string, unknown>>) {
          const t = String(row.table_name ?? '');
          const idx = String(row.index_name ?? '');
          const col = String(row.column_name ?? '');
          if (!t || !idx || !col) continue;
          const tMap = idxByTable.get(t) ?? new Map();
          const entry = tMap.get(idx) ?? { unique: Number(row.non_unique ?? 1) === 0, columns: [] };
          entry.columns.push(col);
          tMap.set(idx, entry);
          idxByTable.set(t, tMap);
        }
        const colsByTable = new Map<string, Record<string, string>>();
        for (const row of (Array.isArray(colRows) ? colRows : []) as Array<Record<string, unknown>>) {
          const t = String(row.table_name ?? '');
          const c = String(row.column_name ?? '').toLowerCase();
          if (!t || !c) continue;
          const rec = colsByTable.get(t) ?? {};
          rec[c] = String(row.data_type ?? '');
          colsByTable.set(t, rec);
        }
        const rawMeta: RawTableMeta[] = tables.map(r => {
          const name = String(r.table_name);
          const idxMap = idxByTable.get(name);
          return {
            table: name,
            estimatedRows: Number(r.estimated_rows ?? 0),
            sizeMb: Number(r.size_mb ?? 0),
            indexes: idxMap ? [...idxMap.entries()].map(([idxName, v]) => ({ name: idxName, columns: v.columns, unique: v.unique })) : [],
            columnTypes: colsByTable.get(name) ?? {},
          };
        });
        return { resourceId: resource.id, dialect: 'mysql', serverVersion, candidates: buildSchemaCandidates(rawMeta) };
      } finally {
        timeoutSignal.removeEventListener('abort', onAbort);
        db.destroy();
      }
    }

    const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 10_000, lock_timeout: 1000 });
    db.on('error', () => undefined);
    const onAbort = () => { void db.end().catch(() => undefined); };
    timeoutSignal.addEventListener('abort', onAbort, { once: true });
    try {
      await db.connect();
      await db.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
      const pgSchema = resource.schema;
      const verRes = await db.query('SHOW server_version');
      const serverVersion = String(verRes.rows[0]?.server_version ?? '') || undefined;
      const tableRes = await db.query(
        pgSchema
          ? `SELECT relname AS table_name, COALESCE(n_live_tup, 0) AS estimated_rows,
                    round(pg_total_relation_size(relid) / 1024.0 / 1024.0, 1) AS size_mb
               FROM pg_stat_user_tables
              WHERE schemaname = $1
              ORDER BY pg_total_relation_size(relid) DESC
              LIMIT 50`
          : `SELECT relname AS table_name, COALESCE(n_live_tup, 0) AS estimated_rows,
                    round(pg_total_relation_size(relid) / 1024.0 / 1024.0, 1) AS size_mb
               FROM pg_stat_user_tables
              WHERE schemaname = current_schema()
              ORDER BY pg_total_relation_size(relid) DESC
              LIMIT 50`,
        pgSchema ? [pgSchema] : [],
      );
      if (!tableRes.rows.length) return { resourceId: resource.id, dialect: 'postgresql', serverVersion, candidates: [] };
      const names = tableRes.rows.map(r => String(r.table_name));
      const idxRes = await db.query(
        pgSchema
          ? 'SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = ANY($2::text[]) ORDER BY tablename, indexname'
          : 'SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ANY($1::text[]) ORDER BY tablename, indexname',
        pgSchema ? [pgSchema, names] : [names],
      );
      const colRes = await db.query(
        pgSchema
          ? 'SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2::text[])'
          : 'SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1::text[])',
        pgSchema ? [pgSchema, names] : [names],
      );
      const idxByTable = new Map<string, Array<{ name: string; columns: string[]; unique: boolean }>>();
      for (const row of idxRes.rows) {
        const t = String(row.tablename ?? '');
        const parsed = parsePgIndexCols(String(row.indexdef ?? ''));
        const list = idxByTable.get(t) ?? [];
        list.push({ name: String(row.indexname ?? ''), columns: parsed.columns, unique: parsed.unique });
        idxByTable.set(t, list);
      }
      const colsByTable = new Map<string, Record<string, string>>();
      for (const row of colRes.rows) {
        const t = String(row.table_name ?? '');
        const rec = colsByTable.get(t) ?? {};
        rec[String(row.column_name ?? '').toLowerCase()] = String(row.data_type ?? '');
        colsByTable.set(t, rec);
      }
      const rawMeta: RawTableMeta[] = tableRes.rows.map(r => {
        const name = String(r.table_name);
        return {
          table: name,
          estimatedRows: Number(r.estimated_rows ?? 0),
          sizeMb: Number(r.size_mb ?? 0),
          indexes: idxByTable.get(name) ?? [],
          columnTypes: colsByTable.get(name) ?? {},
        };
      });
      return { resourceId: resource.id, dialect: 'postgresql', serverVersion, candidates: buildSchemaCandidates(rawMeta) };
    } finally {
      timeoutSignal.removeEventListener('abort', onAbort);
      await db.end().catch(() => undefined);
    }
  } finally {
    connection.close();
  }
}
