import type { DataTableSpec } from '../shared/contracts.js';
import type { SqlDialect } from './sqlGuard.js';

export const DEFAULT_MAX_FULL_SCAN_ROWS = 500_000;
export const DEFAULT_MAX_ESTIMATED_ROWS = 2_000_000;
export const DEFAULT_MAX_PG_COST = 500_000;

export interface PlanGuardConfig {
  enabled: boolean;
  maxFullScanRows: number;
  maxEstimatedRows: number;
  maxPgCost: number;
}

export interface PlanScanBreakdown {
  table: string;
  scans: number;
  scanType: string;
  estimatedRows: number;
  key?: string | null;
  usedKeyParts?: string[];
  possibleKeys?: string[];
}

export interface PlanTableRisk {
  table: string;
  scanType: string;
  estimatedRows: number;
  cost?: number;
  key?: string | null;
  usedKeyParts?: string[];
  possibleKeys?: string[];
  breakdown?: PlanScanBreakdown[];
  reason: 'full_scan' | 'large_scan' | 'high_cost';
}

export interface ExplainAnalysis {
  risks: PlanTableRisk[];
  totalEstimatedRows: number;
  tables: string[];
}

export type IndexInfo = { name: string; columns: string[]; unique: boolean };

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function planGuardConfig(): PlanGuardConfig {
  const disabled = process.env.CODEAI_OPS_SQL_PLAN_GUARD === '0' || process.env.CODEAI_OPS_SQL_PLAN_GUARD === 'false';
  return {
    enabled: !disabled,
    maxFullScanRows: envInt('CODEAI_OPS_SQL_MAX_FULL_SCAN_ROWS', DEFAULT_MAX_FULL_SCAN_ROWS),
    maxEstimatedRows: envInt('CODEAI_OPS_SQL_MAX_ESTIMATED_ROWS', DEFAULT_MAX_ESTIMATED_ROWS),
    maxPgCost: envInt('CODEAI_OPS_SQL_MAX_PG_COST', DEFAULT_MAX_PG_COST),
  };
}

/** 仅对业务 SELECT / WITH 做预检；SHOW / EXPLAIN / DESC 以及系统元数据查询直接放行。 */
export function shouldRunPlanGuard(sql: string): boolean {
  const trimmed = sql.trim();
  if (!/^(SELECT|WITH)\b/i.test(trimmed)) return false;
  if (!/\bFROM\b/i.test(trimmed)) return false;
  // 纯查系统字典/状态视图不拦
  const withoutSystem = trimmed.replace(/\b(information_schema|performance_schema|pg_catalog|pg_stat_[a-z_]+|pg_indexes|pg_tables|pg_class|pg_locks)\b/gi, '');
  if (withoutSystem !== trimmed && !/\bFROM\s+(?!information_schema|performance_schema|pg_catalog|pg_stat_|pg_indexes|pg_tables|pg_class|pg_locks)[`"a-zA-Z_]/i.test(trimmed)) {
    return false;
  }
  return true;
}

const SQL_NON_ALIAS_KEYWORDS = new Set([
  'where', 'on', 'using', 'join', 'inner', 'left', 'right', 'full', 'cross', 'straight_join',
  'natural', 'outer', 'group', 'order', 'having', 'limit', 'offset', 'union', 'except',
  'intersect', 'set', 'values', 'force', 'use', 'ignore', 'partition', 'into', 'for',
  'lock', 'window', 'qualify', 'fetch', 'lateral', 'as', 'select', 'from', 'and', 'or',
]);

function stripSqlStringLiterals(sql: string): string {
  return sql.replace(/'(?:\\.|''|[^'\\])*'/g, "''");
}

function unquoteIdent(raw: string): string {
  return raw.replace(/[`"]/g, '');
}

function isIdentToken(token: string | undefined): token is string {
  if (!token) return false;
  return /^(?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)$/.test(token);
}

/** 轻量词法扫描：提取 SQL 中所有物理表引用及 `alias -> physical_table` 映射（兼容 schema 前缀、引号、JOIN 与逗号隐式连接）。 */
function parseSqlTableReferences(sql: string): { tables: string[]; aliases: Record<string, string> } {
  const cleaned = stripSqlStringLiterals(sql);
  const tokens = cleaned.match(/`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*|[(),.]/g) ?? [];
  const tables = new Set<string>();
  const aliases: Record<string, string> = {};
  const fromDepthStack: number[] = [];
  let depth = 0;

  const consumeTableItem = (startIndex: number): number => {
    let i = startIndex;
    if (tokens[i] === '(') return i; // 子查询派生表：保留括号继续向内扫描内层表
    if (tokens[i]?.toUpperCase() === 'LATERAL') i += 1;
    if (!isIdentToken(tokens[i])) return startIndex;
    const first = unquoteIdent(tokens[i]);
    if (/^(SELECT|LATERAL|UNNEST|VALUES)$/i.test(first)) return startIndex;
    i += 1;

    let fullName = first;
    let shortName = first;
    if (tokens[i] === '.' && isIdentToken(tokens[i + 1])) {
      shortName = unquoteIdent(tokens[i + 1]);
      fullName = `${first}.${shortName}`;
      i += 2;
    }
    tables.add(fullName.toLowerCase());
    tables.add(shortName.toLowerCase());

    // 可选表别名：`table AS alias` 或 `table alias`
    if (tokens[i]?.toUpperCase() === 'AS' && isIdentToken(tokens[i + 1])) {
      const alias = unquoteIdent(tokens[i + 1]);
      if (alias.toLowerCase() !== shortName.toLowerCase()) {
        aliases[alias.toLowerCase()] = shortName;
      }
      i += 2;
    } else if (isIdentToken(tokens[i])) {
      const candidate = unquoteIdent(tokens[i]);
      if (!SQL_NON_ALIAS_KEYWORDS.has(candidate.toLowerCase())) {
        if (candidate.toLowerCase() !== shortName.toLowerCase()) {
          aliases[candidate.toLowerCase()] = shortName;
        }
        i += 1;
      }
    }
    return i;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '(') {
      depth += 1;
      continue;
    }
    if (token === ')') {
      while (fromDepthStack.length && fromDepthStack[fromDepthStack.length - 1] >= depth) {
        fromDepthStack.pop();
      }
      depth = Math.max(0, depth - 1);
      continue;
    }
    const upper = token.toUpperCase();
    if (upper === 'FROM') {
      if (fromDepthStack[fromDepthStack.length - 1] !== depth) fromDepthStack.push(depth);
      const next = consumeTableItem(i + 1);
      if (next > i + 1) i = next - 1;
      continue;
    }
    if (upper === 'JOIN' || upper === 'STRAIGHT_JOIN') {
      const next = consumeTableItem(i + 1);
      if (next > i + 1) i = next - 1;
      continue;
    }
    if (token === ',' && fromDepthStack[fromDepthStack.length - 1] === depth) {
      const next = consumeTableItem(i + 1);
      if (next > i + 1) i = next - 1;
      continue;
    }
    if (
      fromDepthStack[fromDepthStack.length - 1] === depth
      && (upper === 'WHERE' || upper === 'GROUP' || upper === 'ORDER' || upper === 'HAVING'
        || upper === 'LIMIT' || upper === 'UNION' || upper === 'EXCEPT' || upper === 'INTERSECT'
        || upper === 'WINDOW' || upper === 'FOR' || upper === 'LOCK' || upper === 'SET')
    ) {
      fromDepthStack.pop();
    }
  }
  return { tables: [...tables], aliases };
}

/** 提取 SQL 中 FROM / JOIN / 逗号连接后的表名（去引号与 schema 前缀，供语义约束静态匹配）。 */
export function extractReferencedTables(sql: string): string[] {
  return parseSqlTableReferences(sql).tables;
}

/** 提取 SQL 中表别名到物理表名的映射（key 为小写别名，value 为去 schema 后的物理表名）。 */
export function extractTableAliases(sql: string): Record<string, string> {
  return parseSqlTableReferences(sql).aliases;
}

/** 检查项目数据语义中声明的必选过滤列；命中违规时在发往数据库前直接拦截。 */
export function checkSemanticTableConstraints(sql: string, tables: readonly DataTableSpec[] | undefined): string | undefined {
  if (!tables?.length) return undefined;
  const referenced = new Set(extractReferencedTables(sql));
  if (!referenced.size) return undefined;
  const whereMatch = /\bWHERE\b([\s\S]*)$/i.exec(sql);
  const filterRegion = whereMatch ? whereMatch[1] : '';
  const violations: string[] = [];
  for (const spec of tables) {
    if (!spec.requiredFilterColumns.length) continue;
    const normalized = spec.table.toLowerCase();
    const shortName = normalized.includes('.') ? normalized.slice(normalized.lastIndexOf('.') + 1) : normalized;
    if (!referenced.has(normalized) && !referenced.has(shortName)) continue;
    const missing = spec.requiredFilterColumns.filter(col => {
      const escaped = col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return !new RegExp(`(?:^|[^A-Za-z0-9_$])${escaped}(?:$|[^A-Za-z0-9_$])`, 'i').test(filterRegion);
    });
    if (missing.length === spec.requiredFilterColumns.length) {
      const colClause = spec.requiredFilterColumns.length > 1
        ? `at least one of [${spec.requiredFilterColumns.join(', ')}]`
        : `[${spec.requiredFilterColumns.join(', ')}]`;
      const parts = [
        `Table \`${spec.table}\` requires an indexed filter on ${colClause} in WHERE.`,
      ];
      if (spec.preferredSummaryTable) parts.push(`Prefer summary table \`${spec.preferredSummaryTable}\` when possible.`);
      if (spec.preferredChunkColumn) parts.push(`For multi-day totals, use sql_chunked_query sliced by \`${spec.preferredChunkColumn}\` (${spec.preferredChunkMode ?? 'time'}).`);
      violations.push(parts.join(' '));
    }
  }
  if (!violations.length) return undefined;
  return `Blocked by project data catalog constraints before hitting the online database:\n- ${violations.join('\n- ')}`;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const MAX_SAFE_TOP_N_ROWS = 1_000;
const SAFE_TOP_N_ACCESS_TYPES = new Set(['range', 'index', 'ref', 'ref_or_null', 'eq_ref', 'const', 'system']);

/**
 * 判断 SQL 是否为单层简单 Top-N（无聚合/分组/去重/集合运算，且 LIMIT+OFFSET <= 1000）。
 * 仅作保守前置条件，需结合 EXPLAIN 确认单表纯索引扫描且无 filesort / temp table / attached_condition。
 */
function hasBoundedSimpleTopNLimit(sql: string | undefined): boolean {
  if (!sql) return false;
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (!/^SELECT\b/i.test(trimmed)) return false;
  if (/\b(GROUP\s+BY|HAVING|UNION|DISTINCT|FOR\s+UPDATE)\b/i.test(trimmed)) return false;
  if (/\b(COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT|JSON_ARRAYAGG|JSON_OBJECTAGG)\s*\(/i.test(trimmed)) return false;
  const limitOffset = /\bLIMIT\s+(\d+)\s+OFFSET\s+(\d+)\s*$/i.exec(trimmed);
  if (limitOffset) return Number(limitOffset[1]) + Number(limitOffset[2]) <= MAX_SAFE_TOP_N_ROWS;
  const offsetLimit = /\bLIMIT\s+(\d+)\s*,\s*(\d+)\s*$/i.exec(trimmed);
  if (offsetLimit) return Number(offsetLimit[1]) + Number(offsetLimit[2]) <= MAX_SAFE_TOP_N_ROWS;
  const simpleLimit = /\bLIMIT\s+(\d+)\s*$/i.exec(trimmed);
  if (simpleLimit) return Number(simpleLimit[1]) <= MAX_SAFE_TOP_N_ROWS;
  return false;
}

function recordBreakdown(
  map: Map<string, PlanScanBreakdown & { peakRows: number }>,
  entry: Omit<PlanScanBreakdown, 'scans'>,
): void {
  const existing = map.get(entry.table);
  if (!existing) {
    map.set(entry.table, { ...entry, scans: 1, peakRows: entry.estimatedRows });
    return;
  }
  existing.scans += 1;
  existing.estimatedRows += entry.estimatedRows;
  if (entry.possibleKeys?.length) {
    existing.possibleKeys = [...new Set([...(existing.possibleKeys ?? []), ...entry.possibleKeys])];
  }
  if (entry.estimatedRows > existing.peakRows) {
    existing.peakRows = entry.estimatedRows;
    existing.scanType = entry.scanType;
    existing.key = entry.key;
    existing.usedKeyParts = entry.usedKeyParts;
  }
}

function finalizeBreakdown(map: Map<string, PlanScanBreakdown & { peakRows: number }>): PlanScanBreakdown[] {
  return [...map.values()]
    .sort((a, b) => b.estimatedRows - a.estimatedRows)
    .map(({ peakRows: _peak, ...rest }) => rest);
}

/** 解析 MySQL 5.7 / 8.0 `EXPLAIN FORMAT=JSON` 结果树。 */
export function parseMysqlExplainJson(rawJson: unknown, config: PlanGuardConfig = planGuardConfig(), sql?: string): ExplainAnalysis {
  const root = typeof rawJson === 'string' ? JSON.parse(rawJson) as unknown : rawJson;
  const risks: PlanTableRisk[] = [];
  const tables = new Set<string>();
  const breakdownMap = new Map<string, PlanScanBreakdown & { peakRows: number }>();
  let totalEstimatedRows = 0;
  let tableNodeCount = 0;
  let hasFilesort = false;
  let hasTempTable = false;
  let hasGrouping = false;
  let hasAttachedCondition = false;

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.using_filesort === true) hasFilesort = true;
    if (obj.using_temporary_table === true) hasTempTable = true;
    if ('grouping_operation' in obj || 'duplicates_removal' in obj) hasGrouping = true;
    if (typeof obj.table_name === 'string' && typeof obj.access_type === 'string') {
      tableNodeCount += 1;
      const table = obj.table_name;
      const scanType = obj.access_type;
      const rows = toNumber(obj.rows_examined_per_scan ?? obj.rows_produced_per_join ?? obj.rows);
      const key = typeof obj.key === 'string' ? obj.key : null;
      const usedKeyParts = Array.isArray(obj.used_key_parts)
        ? obj.used_key_parts.filter((k): k is string => typeof k === 'string')
        : undefined;
      const possibleKeys = Array.isArray(obj.possible_keys) ? obj.possible_keys.filter((k): k is string => typeof k === 'string') : undefined;
      if (typeof obj.attached_condition === 'string' && obj.attached_condition.trim() !== '') {
        hasAttachedCondition = true;
      }
      if (!table.startsWith('<')) tables.add(table);
      totalEstimatedRows += rows;
      recordBreakdown(breakdownMap, { table, scanType, estimatedRows: rows, key, usedKeyParts, possibleKeys });
      if (scanType === 'ALL' && rows > config.maxFullScanRows) {
        risks.push({ table, scanType, estimatedRows: rows, key, usedKeyParts, possibleKeys, reason: 'full_scan' });
      } else if (rows > config.maxEstimatedRows) {
        risks.push({ table, scanType, estimatedRows: rows, key, usedKeyParts, possibleKeys, reason: 'large_scan' });
      }
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(root);
  if (!risks.length && totalEstimatedRows > config.maxEstimatedRows && tables.size > 0) {
    risks.push({
      table: [...tables].join(', '),
      scanType: 'combined',
      estimatedRows: totalEstimatedRows,
      breakdown: finalizeBreakdown(breakdownMap),
      reason: 'large_scan',
    });
  }
  const isSafeIndexTopN = hasBoundedSimpleTopNLimit(sql)
    && tableNodeCount === 1
    && tables.size === 1
    && !hasFilesort
    && !hasTempTable
    && !hasGrouping
    && !hasAttachedCondition
    && risks.length === 1
    && risks[0].reason === 'large_scan'
    && SAFE_TOP_N_ACCESS_TYPES.has(risks[0].scanType);
  if (isSafeIndexTopN) {
    return { risks: [], totalEstimatedRows, tables: [...tables] };
  }
  return { risks, totalEstimatedRows, tables: [...tables] };
}

/** 解析 PostgreSQL `EXPLAIN (FORMAT JSON)` 结果树。 */
export function parsePostgresExplainJson(rawJson: unknown, config: PlanGuardConfig = planGuardConfig()): ExplainAnalysis {
  const root = typeof rawJson === 'string' ? JSON.parse(rawJson) as unknown : rawJson;
  const risks: PlanTableRisk[] = [];
  const tables = new Set<string>();
  const breakdownMap = new Map<string, PlanScanBreakdown & { peakRows: number }>();
  let totalEstimatedRows = 0;

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    const nodeType = typeof obj['Node Type'] === 'string' ? obj['Node Type'] : undefined;
    const relation = typeof obj['Relation Name'] === 'string' ? obj['Relation Name'] : undefined;
    if (nodeType && relation) {
      const rows = toNumber(obj['Plan Rows']);
      const cost = toNumber(obj['Total Cost']);
      const key = typeof obj['Index Name'] === 'string' ? obj['Index Name'] : null;
      tables.add(relation);
      totalEstimatedRows += rows;
      recordBreakdown(breakdownMap, { table: relation, scanType: nodeType, estimatedRows: rows, key });
      if (nodeType === 'Seq Scan' && rows > config.maxFullScanRows) {
        risks.push({ table: relation, scanType: nodeType, estimatedRows: rows, cost, key, reason: 'full_scan' });
      } else if (rows > config.maxEstimatedRows) {
        risks.push({ table: relation, scanType: nodeType, estimatedRows: rows, cost, key, reason: 'large_scan' });
      } else if (nodeType === 'Seq Scan' && rows === 0 && cost > config.maxPgCost) {
        risks.push({ table: relation, scanType: nodeType, estimatedRows: rows, cost, key, reason: 'high_cost' });
      }
    }
    if (obj.Plan) visit(obj.Plan);
    if (Array.isArray(obj.Plans)) visit(obj.Plans);
  };
  visit(root);
  if (!risks.length && totalEstimatedRows > config.maxEstimatedRows && tables.size > 0) {
    risks.push({
      table: [...tables].join(', '),
      scanType: 'combined',
      estimatedRows: totalEstimatedRows,
      breakdown: finalizeBreakdown(breakdownMap),
      reason: 'large_scan',
    });
  }
  return { risks, totalEstimatedRows, tables: [...tables] };
}

export function parseExplainPlan(dialect: SqlDialect, rawJson: unknown, config: PlanGuardConfig = planGuardConfig(), sql?: string): ExplainAnalysis {
  return dialect === 'mysql' ? parseMysqlExplainJson(rawJson, config, sql) : parsePostgresExplainJson(rawJson, config);
}

/** 仅允许安全标识符进入 SHOW INDEX / pg_indexes 查索引。 */
const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/;
export function safeTableName(table: string): string | undefined {
  const cleaned = table.replace(/[`"']/g, '');
  const parts = cleaned.split('.');
  if (parts.length === 1 && SAFE_IDENT.test(parts[0])) return parts[0];
  if (parts.length === 2 && SAFE_IDENT.test(parts[0]) && SAFE_IDENT.test(parts[1])) return parts[1];
  return undefined;
}

const MAX_INDEXES_PER_TABLE = 10;
const INDEX_SUMMARY_TOTAL_BUDGET = 480;
const BLOCKED_MESSAGE_MAX_BYTES = 1460;
const MAX_BREAKDOWN_ITEMS = 4;

type IndexHintTarget = Pick<PlanTableRisk, 'scanType' | 'key' | 'usedKeyParts' | 'possibleKeys'>;

function analyzeRangeTruncation(indexes: readonly IndexInfo[], target: IndexHintTarget) {
  const chosenLower = target.key?.toLowerCase();
  const chosenIndex = chosenLower ? indexes.find(idx => idx.name.toLowerCase() === chosenLower) : undefined;
  const usedCount = target.usedKeyParts?.length ?? 0;
  if (target.scanType !== 'range' || !chosenIndex || usedCount === 0 || chosenIndex.columns.length <= usedCount) {
    return { rangePrefixCol: undefined as string | undefined, truncatedCols: new Set<string>(), truncatedOriginal: [] as string[] };
  }
  const truncatedOriginal = chosenIndex.columns.slice(usedCount);
  return {
    rangePrefixCol: target.usedKeyParts?.[0]?.toLowerCase(),
    truncatedCols: new Set(truncatedOriginal.map(col => col.toLowerCase())),
    truncatedOriginal,
  };
}

function rankIndexes(indexes: readonly IndexInfo[], target: IndexHintTarget) {
  const possible = new Set((target.possibleKeys ?? []).map(name => name.toLowerCase()));
  const chosen = target.key?.toLowerCase();
  const { rangePrefixCol, truncatedCols, truncatedOriginal } = analyzeRangeTruncation(indexes, target);

  const priority = (idx: IndexInfo) => {
    const lower = idx.name.toLowerCase();
    const lead = idx.columns[0]?.toLowerCase() ?? '';
    const isPrimary = lower === 'primary';
    if (chosen && lower === chosen) return 0;
    if (possible.has(lower)) {
      if (truncatedCols.size > 0) {
        if (truncatedCols.has(lead)) return 1;
        if (rangePrefixCol && lead !== rangePrefixCol && !isPrimary) return 2;
      }
      return 3;
    }
    if (truncatedCols.size > 0 && truncatedCols.has(lead)) return 4;
    if (isPrimary || idx.unique) return 5;
    return 6;
  };

  const ranked = [...indexes]
    .map((idx, order) => ({ idx, order, rank: priority(idx) }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order);

  const uniqueByColumns: Array<{ idx: IndexInfo; rank: number }> = [];
  const seenColumns = new Set<string>();
  let duplicateColumnSets = 0;
  for (const item of ranked) {
    const signature = item.idx.columns.map(col => col.toLowerCase()).join('\0');
    if (seenColumns.has(signature)) {
      duplicateColumnSets += 1;
      continue;
    }
    seenColumns.add(signature);
    uniqueByColumns.push({ idx: item.idx, rank: item.rank });
  }
  return { uniqueByColumns, duplicateColumnSets, rangePrefixCol, truncatedOriginal };
}

/** 按相关性排序并去重同列组合，把每张表的索引列表控制在安全字节预算内，避免撑爆上游 1500B 错误截断线。 */
function formatCompactIndexes(indexes: readonly IndexInfo[], target: IndexHintTarget, maxBytes: number): string {
  const { uniqueByColumns, duplicateColumnSets } = rankIndexes(indexes, target);

  const kept: string[] = [];
  let usedBytes = 0;
  for (const { idx } of uniqueByColumns) {
    if (kept.length >= MAX_INDEXES_PER_TABLE) break;
    const item = `${idx.name}(${idx.columns.join(', ')})${idx.unique ? ' [unique]' : ''}`;
    const sep = kept.length ? '; ' : '';
    const nextBytes = usedBytes + Buffer.byteLength(sep + item);
    if (kept.length > 0 && nextBytes > maxBytes) break;
    kept.push(item);
    usedBytes = nextBytes;
  }

  const omitted = uniqueByColumns.length - kept.length;
  const notes: string[] = [];
  if (omitted > 0) notes.push(`+${omitted} more`);
  if (duplicateColumnSets > 0) notes.push(`${duplicateColumnSets} duplicate column ${duplicateColumnSets === 1 ? 'set' : 'sets'} omitted`);
  return `${kept.join('; ')}${notes.length ? ` (${notes.join(', ')})` : ''}`;
}

function buildRangeIndexHint(indexes: readonly IndexInfo[], target: IndexHintTarget, dialect?: SqlDialect): string | undefined {
  if (dialect === 'postgresql' || !target.key || !target.usedKeyParts?.length) return undefined;
  const { uniqueByColumns, truncatedOriginal } = rankIndexes(indexes, target);
  if (!truncatedOriginal.length) return undefined;
  const preferred = uniqueByColumns.filter(item => item.rank === 1 || item.rank === 2).slice(0, 2);
  const candidates = preferred.length ? preferred : uniqueByColumns.filter(item => item.rank === 4).slice(0, 2);
  if (!candidates.length) return undefined;
  const cols = truncatedOriginal.slice(0, 2).map(col => `\`${col}\``).join('/');
  const hints = candidates.map(item => `\`FORCE INDEX (${item.idx.name})\``).join(' or ');
  return `  Index hint: \`${target.key}\` stopped at range prefix \`${target.usedKeyParts[0]}\`; if filtering by ${cols}, try ${hints}.`;
}

function resolvePhysicalTable(table: string, tableAliases?: Readonly<Record<string, string>>): string {
  const mapped = tableAliases?.[table.toLowerCase()];
  return mapped || table;
}

function formatTableLabel(table: string, tableAliases?: Readonly<Record<string, string>>): string {
  const real = resolvePhysicalTable(table, tableAliases);
  return real.toLowerCase() !== table.toLowerCase() ? `\`${table}\` (\`${real}\`)` : `\`${table}\``;
}

function findSemanticSpec(table: string, semanticTables?: readonly DataTableSpec[]): DataTableSpec | undefined {
  const lower = table.toLowerCase();
  return semanticTables?.find(t => t.table.toLowerCase() === lower || t.table.toLowerCase().endsWith(`.${lower}`));
}

function lookupIndexes(table: string, realTable: string, indexesByTable: Record<string, IndexInfo[]>): IndexInfo[] | undefined {
  return indexesByTable[realTable]
    ?? indexesByTable[realTable.toLowerCase()]
    ?? indexesByTable[table]
    ?? indexesByTable[table.toLowerCase()];
}

export interface BlockedPlanFormatContext {
  dialect?: SqlDialect;
  tableAliases?: Readonly<Record<string, string>>;
}

export function formatBlockedPlanMessage(
  analysis: ExplainAnalysis,
  indexesByTable: Record<string, IndexInfo[]>,
  config: PlanGuardConfig,
  semanticTables?: readonly DataTableSpec[],
  context?: BlockedPlanFormatContext,
): string {
  const lines = ['Blocked by SQL plan guard before execution (online OLTP database protection):'];
  const aliases = context?.tableAliases;
  const seenCatalogTables = new Set<string>();
  const indexTargets = new Map<string, { table: string; indexes: IndexInfo[]; target: IndexHintTarget }>();

  const appendCatalogHints = (realTable: string) => {
    const key = realTable.toLowerCase();
    if (seenCatalogTables.has(key)) return;
    const spec = findSemanticSpec(realTable, semanticTables);
    if (!spec) return;
    seenCatalogTables.add(key);
    if (spec.preferredSummaryTable) {
      lines.push(`  Project catalog hint: prefer summary table \`${spec.preferredSummaryTable}\`.`);
    }
    if (spec.preferredChunkColumn) {
      lines.push(`  Project catalog hint: slice with sql_chunked_query on \`${spec.preferredChunkColumn}\` (${spec.preferredChunkMode ?? 'time'}).`);
    }
  };

  const registerIndexTarget = (realTable: string, indexes: IndexInfo[] | undefined, target: IndexHintTarget) => {
    if (!indexes?.length) return;
    const key = realTable.toLowerCase();
    const existing = indexTargets.get(key);
    if (!existing) {
      indexTargets.set(key, { table: realTable, indexes, target });
      return;
    }
    if (target.possibleKeys?.length) {
      existing.target = {
        ...existing.target,
        possibleKeys: [...new Set([...(existing.target.possibleKeys ?? []), ...target.possibleKeys])],
      };
    }
  };

  for (const risk of analysis.risks) {
    const usedParts = risk.usedKeyParts?.length ? ` [used: ${risk.usedKeyParts.join(', ')}]` : '';
    const detail = risk.reason === 'full_scan'
      ? `full table scan (${risk.scanType}), estimated ${risk.estimatedRows.toLocaleString('en-US')} rows (limit ${config.maxFullScanRows.toLocaleString('en-US')})`
      : risk.reason === 'high_cost'
        ? `high-cost scan (${risk.scanType}), cost ${Math.round(risk.cost ?? 0).toLocaleString('en-US')} (limit ${config.maxPgCost.toLocaleString('en-US')})`
        : `large scan (${risk.scanType}${risk.key ? ` via ${risk.key}${usedParts}` : ''}), estimated ${risk.estimatedRows.toLocaleString('en-US')} rows (limit ${config.maxEstimatedRows.toLocaleString('en-US')})`;

    if (risk.scanType === 'combined') {
      lines.push(`- Table \`${risk.table}\`: ${detail}.`);
      const items = risk.breakdown ?? [];
      if (items.length) {
        const shown = items.slice(0, MAX_BREAKDOWN_ITEMS).map(item => {
          const real = resolvePhysicalTable(item.table, aliases);
          const meta: string[] = [];
          if (real.toLowerCase() !== item.table.toLowerCase()) meta.push(`\`${real}\``);
          if (item.scans > 1) meta.push(`x${item.scans}`);
          const used = item.usedKeyParts?.length ? ` [used: ${item.usedKeyParts.join(', ')}]` : '';
          meta.push(`${item.scanType}${item.key ? ` via ${item.key}${used}` : ''}`);
          meta.push(item.estimatedRows.toLocaleString('en-US'));
          return `\`${item.table}\` (${meta.join(', ')})`;
        });
        const extra = items.length > MAX_BREAKDOWN_ITEMS ? `; +${items.length - MAX_BREAKDOWN_ITEMS} more` : '';
        lines.push(`  Breakdown: ${shown.join('; ')}${extra}.`);

        let emittedIndexHint = false;
        for (const item of items) {
          if (item.table.startsWith('<')) continue;
          const real = resolvePhysicalTable(item.table, aliases);
          appendCatalogHints(real);
          const indexes = lookupIndexes(item.table, real, indexesByTable);
          if (indexes?.length) {
            if (!emittedIndexHint) {
              const hint = buildRangeIndexHint(indexes, item, context?.dialect);
              if (hint) {
                lines.push(hint);
                emittedIndexHint = true;
              }
            }
            if (indexTargets.size < 2 || indexTargets.has(real.toLowerCase())) {
              registerIndexTarget(real, indexes, item);
            }
          }
        }
      } else {
        for (const part of risk.table.split(/,\s*/)) {
          const real = resolvePhysicalTable(part, aliases);
          appendCatalogHints(real);
          const indexes = lookupIndexes(part, real, indexesByTable);
          if (indexes?.length && (indexTargets.size < 2 || indexTargets.has(real.toLowerCase()))) {
            registerIndexTarget(real, indexes, risk);
          }
        }
      }
      continue;
    }

    const realTable = resolvePhysicalTable(risk.table, aliases);
    lines.push(`- Table ${formatTableLabel(risk.table, aliases)}: ${detail}.`);
    appendCatalogHints(realTable);
    const indexes = lookupIndexes(risk.table, realTable, indexesByTable);
    if (indexes?.length) {
      const hint = buildRangeIndexHint(indexes, risk, context?.dialect);
      if (hint) lines.push(hint);
      registerIndexTarget(realTable, indexes, risk);
    }
  }

  lines.push('Action: narrow the WHERE range or add a more selective leading indexed column, query a summary table, or use `sql_chunked_query` to aggregate across small indexed time/integer slices serially (use chunkMode="integer" for Unix epoch timestamp or ID columns).');

  const targets = [...indexTargets.values()];
  if (targets.length) {
    const baseBytes = Buffer.byteLength(lines.join('\n'));
    const available = BLOCKED_MESSAGE_MAX_BYTES - baseBytes;
    if (available >= 120) {
      const totalIndexBudget = Math.min(INDEX_SUMMARY_TOTAL_BUDGET, available);
      const perTableBudget = Math.max(120, Math.floor((totalIndexBudget - targets.length * 36) / targets.length));
      for (const entry of targets) {
        const line = `Relevant indexes on \`${entry.table}\`: ${formatCompactIndexes(entry.indexes, entry.target, perTableBudget)}.`;
        if (Buffer.byteLength(lines.join('\n')) + 1 + Buffer.byteLength(line) <= BLOCKED_MESSAGE_MAX_BYTES) {
          lines.push(line);
        }
      }
    }
  }
  return lines.join('\n');
}

export interface PlanExplainRunner {
  explainJson(sql: string, params?: unknown[]): Promise<unknown>;
  listIndexes(table: string): Promise<IndexInfo[]>;
}

/** 在执行目标 SQL 前运行语义过滤检查 + EXPLAIN 预检；命中风险直接抛可读错误，不触达实际数据扫描。 */
export async function enforceSqlPlanGuard(
  dialect: SqlDialect,
  sql: string,
  runner: PlanExplainRunner,
  options: { params?: unknown[]; semanticTables?: readonly DataTableSpec[]; config?: PlanGuardConfig } = {},
): Promise<void> {
  const config = options.config ?? planGuardConfig();
  if (!config.enabled || !shouldRunPlanGuard(sql)) return;

  const semanticError = checkSemanticTableConstraints(sql, options.semanticTables);
  if (semanticError) throw new Error(semanticError);

  let rawPlan: unknown;
  try {
    rawPlan = await runner.explainJson(sql, options.params);
  } catch (error) {
    // 语法错误 / 权限错误等直接上抛，让模型立刻修正 SQL，而不是继续盲跑同一句错误 SQL
    throw error;
  }
  const analysis = parseExplainPlan(dialect, rawPlan, config, sql);
  if (!analysis.risks.length) return;

  const tableAliases = extractTableAliases(sql);
  const indexesByTable: Record<string, IndexInfo[]> = {};
  const rawNames = analysis.risks.flatMap(risk => (
    risk.breakdown?.length
      ? risk.breakdown.map(item => item.table)
      : risk.table.split(/,\s*/)
  ));
  const distinctPhysical = [...new Set(
    rawNames
      .filter(name => !name.startsWith('<'))
      .map(name => resolvePhysicalTable(name, tableAliases)),
  )].slice(0, 5);
  for (const table of distinctPhysical) {
    const safe = safeTableName(table);
    if (!safe) continue;
    try {
      indexesByTable[table] = await runner.listIndexes(safe);
    } catch { /* 查索引失败不掩盖主拦截信息 */ }
  }
  throw new Error(formatBlockedPlanMessage(analysis, indexesByTable, config, options.semanticTables, { dialect, tableAliases }));
}
