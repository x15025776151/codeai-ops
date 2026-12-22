import type { ConversationTurn, Evidence, Report, Run } from '../shared/contracts.js';

/** 每轮重建多轮上下文时的上限，集中定义便于测试与调优。 */
export type ConversationBudget = {
  maxTurns: number;
  maxEvidence: number;
  maxEvidenceChars: number;
  maxHistoryChars: number;
  maxEvidenceTotalChars: number;
};
export const CONVERSATION_BUDGET: ConversationBudget = {
  maxTurns: 12,
  maxEvidence: 30,
  maxEvidenceChars: 16000,
  maxHistoryChars: 24000,
  maxEvidenceTotalChars: 64000,
};
export type BudgetedEvidence = Evidence & { excerpt: string };
export type ConversationContext = {
  history: string;
  lastReport: Report | null;
  previousEvidence: BudgetedEvidence[];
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
    const item = { ...evidence, excerpt: evidence.excerpt.slice(0, budget.maxEvidenceChars) };
    if (total + JSON.stringify(item).length > budget.maxEvidenceTotalChars) { droppedEvidence++; continue; }
    capped.push(item); total += JSON.stringify(item).length;
  }
  capped.sort((a, b) => a.at.localeCompare(b.at));
  return { history: JSON.stringify(selected), lastReport, previousEvidence: capped, truncated: { turns: droppedTurns, evidence: droppedEvidence } };
}
