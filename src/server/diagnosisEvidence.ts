import type { DiagnosticEvent, Evidence, ResultTable, Run, ToolInput } from '../shared/contracts.js';

const EVIDENCE_READ_PAGE = 200;

/** 给模型返回的证据摘要：剥离宿主留存的完整 table，只透出 excerpt 与轻量表元信息，避免把 256KB 原始表灌入上下文。 */
export function evidenceForAgent(evidence: Evidence) {
  if (!evidence.table) return evidence;
  const { table, ...rest } = evidence;
  return {
    ...rest,
    tableMeta: {
      rows: table.rows.length,
      columns: table.columns.map(column => column.name),
      truncated: table.truncated,
    },
  };
}

/** evidence_read：按 id 在本轮证据中取完整结果表的分页视图（固定 200 行/页，可选列），只读不登记新来源。 */
export function readEvidenceTable(run: Run, input: ToolInput): ResultTable {
  const evidenceId = input.evidenceId;
  if (!evidenceId) throw new Error('evidence_read 需要提供 evidenceId（来自此前 collect 或 analyze 结果中的 evidence id）');
  const found = run.events.find((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence' && event.evidence.id === evidenceId)?.evidence;
  if (!found) throw new Error(`本会话中没有 id 为 ${evidenceId} 的证据；请使用此前 collect 或 analyze 结果里的 evidence id`);
  const source = found.table;
  if (!source) throw new Error(`证据 ${evidenceId}（${found.operation}）没有结构化结果表（旧版本或非表格采集），无法 evidence_read`);
  const selected = input.columns;
  const missing = selected?.filter((name: string) => !source.columns.some(column => column.name === name)) ?? [];
  if (missing.length) throw new Error(`列 ${missing.join(', ')} 不存在；可用列：${source.columns.map(column => column.name).join(', ')}`);
  const wanted = selected?.length ? source.columns.map((column, index) => ({ column, index })).filter(({ column }) => selected.includes(column.name)) : source.columns.map((column, index) => ({ column, index }));
  if (!wanted.length) throw new Error(`columns 与结果表的列都不匹配；可用列：${source.columns.map(column => column.name).join(', ')}`);
  const offset = input.offset ?? 0;
  const page = source.rows.slice(offset, offset + EVIDENCE_READ_PAGE);
  return {
    columns: wanted.map(({ column }) => column),
    rows: page.map(row => wanted.map(({ index }) => row[index] ?? null)),
    truncated: offset + page.length < source.rows.length || source.truncated,
    note: `rows ${offset}-${offset + page.length} of ${source.rows.length}${source.truncated ? ' (source already truncated)' : ''}`,
  };
}

/** 模型可能给出非证据 ID（幻觉/自编号），解析前先按本轮真实证据集合清洗，避免 UUID 校验整轮失败。 */
export function sanitizeEvidenceIds(candidate: unknown, evidenceIds: Set<string>): unknown {
  if (!candidate || typeof candidate !== 'object' || !Array.isArray((candidate as { findings?: unknown }).findings)) return candidate;
  return {
    ...(candidate as Record<string, unknown>),
    findings: (candidate as { findings: unknown[] }).findings.map(finding => {
      if (!finding || typeof finding !== 'object' || !Array.isArray((finding as { evidenceIds?: unknown }).evidenceIds)) return finding;
      return { ...finding, evidenceIds: (finding as { evidenceIds: unknown[] }).evidenceIds.filter(id => typeof id === 'string' && evidenceIds.has(id)) };
    }),
  };
}
