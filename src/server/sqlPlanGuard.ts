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

export interface PlanTableRisk {
  table: string;
  scanType: string;
  estimatedRows: number;
  cost?: number;
  key?: string | null;
  possibleKeys?: string[];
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

/** 提取 SQL 中 FROM / JOIN 后的表名（去引号与 schema 前缀，供语义约束静态匹配）。 */
export function extractReferencedTables(sql: string): string[] {
  const found = new Set<string>();
  const regex = /\b(?:FROM|JOIN)\s+([`"']?[A-Za-z_][A-Za-z0-9_$]*[`"']?(?:\.[`"']?[A-Za-z_][A-Za-z0-9_$]*[`"']?)?)/gi;
  for (const match of sql.matchAll(regex)) {
    const raw = match[1].replace(/[`"']/g, '');
    if (/^(SELECT|LATERAL|UNNEST|VALUES)$/i.test(raw)) continue;
    found.add(raw.toLowerCase());
    const dot = raw.lastIndexOf('.');
    if (dot >= 0) found.add(raw.slice(dot + 1).toLowerCase());
  }
  return [...found];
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
      const parts = [
        `Table \`${spec.table}\` requires an indexed filter on [${spec.requiredFilterColumns.join(', ')}] in WHERE.`,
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

/** 解析 MySQL 5.7 / 8.0 `EXPLAIN FORMAT=JSON` 结果树。 */
export function parseMysqlExplainJson(rawJson: unknown, config: PlanGuardConfig = planGuardConfig()): ExplainAnalysis {
  const root = typeof rawJson === 'string' ? JSON.parse(rawJson) as unknown : rawJson;
  const risks: PlanTableRisk[] = [];
  const tables = new Set<string>();
  let totalEstimatedRows = 0;

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.table_name === 'string' && typeof obj.access_type === 'string') {
      const table = obj.table_name;
      const scanType = obj.access_type;
      const rows = toNumber(obj.rows_examined_per_scan ?? obj.rows_produced_per_join ?? obj.rows);
      const key = typeof obj.key === 'string' ? obj.key : null;
      const possibleKeys = Array.isArray(obj.possible_keys) ? obj.possible_keys.filter((k): k is string => typeof k === 'string') : undefined;
      if (!table.startsWith('<')) tables.add(table);
      totalEstimatedRows += rows;
      if (scanType === 'ALL' && rows > config.maxFullScanRows) {
        risks.push({ table, scanType, estimatedRows: rows, key, possibleKeys, reason: 'full_scan' });
      } else if (rows > config.maxEstimatedRows) {
        risks.push({ table, scanType, estimatedRows: rows, key, possibleKeys, reason: 'large_scan' });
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
      reason: 'large_scan',
    });
  }
  return { risks, totalEstimatedRows, tables: [...tables] };
}

/** 解析 PostgreSQL `EXPLAIN (FORMAT JSON)` 结果树。 */
export function parsePostgresExplainJson(rawJson: unknown, config: PlanGuardConfig = planGuardConfig()): ExplainAnalysis {
  const root = typeof rawJson === 'string' ? JSON.parse(rawJson) as unknown : rawJson;
  const risks: PlanTableRisk[] = [];
  const tables = new Set<string>();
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
      reason: 'large_scan',
    });
  }
  return { risks, totalEstimatedRows, tables: [...tables] };
}

export function parseExplainPlan(dialect: SqlDialect, rawJson: unknown, config: PlanGuardConfig = planGuardConfig()): ExplainAnalysis {
  return dialect === 'mysql' ? parseMysqlExplainJson(rawJson, config) : parsePostgresExplainJson(rawJson, config);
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

export function formatBlockedPlanMessage(
  analysis: ExplainAnalysis,
  indexesByTable: Record<string, IndexInfo[]>,
  config: PlanGuardConfig,
  semanticTables?: readonly DataTableSpec[],
): string {
  const lines = ['Blocked by SQL plan guard before execution (online OLTP database protection):'];
  for (const risk of analysis.risks) {
    const detail = risk.reason === 'full_scan'
      ? `full table scan (${risk.scanType}), estimated ${risk.estimatedRows.toLocaleString('en-US')} rows (limit ${config.maxFullScanRows.toLocaleString('en-US')})`
      : risk.reason === 'high_cost'
        ? `high-cost scan (${risk.scanType}), cost ${Math.round(risk.cost ?? 0).toLocaleString('en-US')} (limit ${config.maxPgCost.toLocaleString('en-US')})`
        : `large scan (${risk.scanType}${risk.key ? ` via ${risk.key}` : ''}), estimated ${risk.estimatedRows.toLocaleString('en-US')} rows (limit ${config.maxEstimatedRows.toLocaleString('en-US')})`;
    lines.push(`- Table \`${risk.table}\`: ${detail}.`);
    const indexes = indexesByTable[risk.table];
    if (indexes?.length) {
      const formatted = indexes.map(idx => `${idx.name}(${idx.columns.join(', ')})${idx.unique ? ' [unique]' : ''}`).join('; ');
      lines.push(`  Available indexes on \`${risk.table}\`: ${formatted}.`);
    }
    const spec = semanticTables?.find(t => t.table.toLowerCase() === risk.table.toLowerCase() || t.table.toLowerCase().endsWith(`.${risk.table.toLowerCase()}`));
    if (spec?.preferredSummaryTable) {
      lines.push(`  Project catalog hint: prefer summary table \`${spec.preferredSummaryTable}\`.`);
    }
    if (spec?.preferredChunkColumn) {
      lines.push(`  Project catalog hint: slice with sql_chunked_query on \`${spec.preferredChunkColumn}\` (${spec.preferredChunkMode ?? 'time'}).`);
    }
  }
  lines.push('Action: narrow the WHERE predicate to an indexed column, query a summary table, or use `sql_chunked_query` to aggregate across small indexed time/ID slices serially.');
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
  const analysis = parseExplainPlan(dialect, rawPlan, config);
  if (!analysis.risks.length) return;

  const indexesByTable: Record<string, IndexInfo[]> = {};
  const distinctTables = [...new Set(analysis.risks.flatMap(risk => risk.table.split(/,\s*/)))].slice(0, 5);
  for (const table of distinctTables) {
    const safe = safeTableName(table);
    if (!safe) continue;
    try {
      indexesByTable[table] = await runner.listIndexes(safe);
    } catch { /* 查索引失败不掩盖主拦截信息 */ }
  }
  throw new Error(formatBlockedPlanMessage(analysis, indexesByTable, config, options.semanticTables));
}
