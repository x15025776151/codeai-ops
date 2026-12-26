import type { ConversationTurn, Evidence, Report, Run } from '../shared/contracts.js';

/** 每轮重建多轮上下文时的上限，集中定义便于测试与调优。 */
export type ConversationBudget = {
  maxTurns: number;
  maxEvidence: number;
  maxEvidenceChars: number;
  maxHistoryChars: number;
  maxEvidenceTotalChars: number;
  /** 追问 prompt 里「可用结果表清单」最多列多少条。 */
  maxTables?: number;
};
export const CONVERSATION_BUDGET: ConversationBudget = {
  maxTurns: 12,
  maxEvidence: 30,
  maxEvidenceChars: 16000,
  maxHistoryChars: 24000,
  maxEvidenceTotalChars: 64000,
  maxTables: 20,
};
/** 追问 prompt 中的证据：只带元信息与 excerpt，结果表行数据由 evidence_read / analyze 按 id 取。 */
export type BudgetedEvidence = Omit<Evidence, 'table'> & { excerpt: string };
/** 追问 prompt 里的结果表摘要：只列元信息，不带行数据（行数据由 evidence_read / analyze 按 id 取）。 */
export type TableSummary = { id: string; operation: string; resourceId?: string; at: string; rows: number; columns: string[]; truncated: boolean };
export type ConversationContext = {
  history: string;
  lastReport: Report | null;
  previousEvidence: BudgetedEvidence[];
  tables: TableSummary[];
  truncated: { turns: number; evidence: number };
};

/** 旧数据缺失 status 视为 completed；pending / failed / cancelled 均不进入后续上下文。 */
const isCompleted = (turn: ConversationTurn) => (turn.status ?? 'completed') === 'completed';

/**
 * 从 run.turns + run.events 重建一轮追问所需的上下文：
 * - 历史轮只取已完成轮次，assistant 轮展开为摘要/发现标题/待确认点并带时间戳；
 * - 最新完整报告单独返回，不再在 history 中重复；
 * - 证据优先保留最新报告引用的，再按时间倒序补齐，并遵守总字符预算。
 */
export function buildConversationContext(run: Run, budget = CONVERSATION_BUDGET): ConversationContext {
  const completed = (run.turns ?? []).filter(isCompleted);
  const lastAssistant = [...completed].reverse().find(turn => turn.role === 'assistant' && turn.report);
  const lastReport = lastAssistant?.report ?? null;
  const cited = new Set(lastReport?.findings.flatMap(finding => finding.evidenceIds) ?? []);

  const candidates = completed.filter(turn => turn !== lastAssistant).map(turn =>
    turn.role === 'assistant' && turn.report
      ? {
          role: 'assistant', at: turn.at, summary: turn.report.summary ?? turn.content,
          findings: turn.report.findings.map(finding => ({ title: finding.title, confidence: finding.confidence })),
          gaps: turn.report.gaps,
        }
      : { role: turn.role, at: turn.at, content: turn.content });
  const selected: typeof candidates = [];
  let used = 0, droppedTurns = 0;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const cost = JSON.stringify(candidates[i]).length;
    if (selected.length >= budget.maxTurns || used + cost > budget.maxHistoryChars) { droppedTurns++; continue; }
    selected.unshift(candidates[i]); used += cost;
  }

  const allEvidence: Evidence[] = run.events
    .filter((event): event is Extract<typeof event, { type: 'evidence' }> => event.type === 'evidence')
    .map(event => event.evidence);
  const byId = new Map(allEvidence.map(evidence => [evidence.id, evidence]));
  const picked: Evidence[] = [];
  const seen = new Set<string>();
  for (const id of cited) {
    const evidence = byId.get(id);
    if (evidence && !seen.has(id)) { seen.add(id); picked.push(evidence); }
  }
  const citedCount = picked.length;
  for (let i = allEvidence.length - 1; i >= 0 && picked.length < budget.maxEvidence; i--) {
    const evidence = allEvidence[i];
    if (!seen.has(evidence.id)) { seen.add(evidence.id); picked.push(evidence); }
  }
  const ordered = [...picked.slice(0, citedCount), ...picked.slice(citedCount).sort((a, b) => b.at.localeCompare(a.at))];
  const capped: BudgetedEvidence[] = [];
  let total = 0, droppedEvidence = 0;
  for (const evidence of ordered) {
    const { id, resourceId, operation, at, excerpt } = evidence;
    const item: BudgetedEvidence = { id, operation, at, ...(resourceId ? { resourceId } : {}), excerpt: excerpt.slice(0, budget.maxEvidenceChars) };
    const cost = JSON.stringify(item).length;
    // 最新报告引用的证据无条件保留，避免报告里的 evidenceIds 指向已被裁掉的内容；其余按总字符预算丢弃。
    if (!cited.has(id) && total + cost > budget.maxEvidenceTotalChars) { droppedEvidence++; continue; }
    capped.push(item); total += cost;
  }
  capped.sort((a, b) => a.at.localeCompare(b.at));
  const tables: TableSummary[] = allEvidence
    .filter(evidence => evidence.table)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, budget.maxTables ?? CONVERSATION_BUDGET.maxTables)
    .map(evidence => ({
      id: evidence.id, operation: evidence.operation, ...(evidence.resourceId ? { resourceId: evidence.resourceId } : {}), at: evidence.at,
      rows: evidence.table!.rows.length, columns: evidence.table!.columns.map(column => column.name), truncated: evidence.table!.truncated,
    }));
  return { history: JSON.stringify(selected), lastReport, previousEvidence: capped, tables, truncated: { turns: droppedTurns, evidence: droppedEvidence } };
}
