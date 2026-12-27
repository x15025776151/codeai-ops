import type { DiagnosticEvent, Evidence, Project, Report, Run, SkillRecommendation } from '../shared/contracts.js';
import { lastReport } from './skillDraft.js';

const BASE_SCORE = 60;

/** 推荐判定（确定性、纯函数）：依据本次运行的工具调用路径、证据来源与报告接地情况，不调用模型。 */
export function recommendSkill(run: Run, project: Pick<Project, 'resources'>): SkillRecommendation {
  const blocked = (reason: string, score = 0): SkillRecommendation => ({ recommended: false, score, reasons: [reason] });
  if (run.status !== 'completed') return blocked('诊断尚未完成');
  const report: Report | null = lastReport(run);
  if (!report) return blocked('没有最终报告');
  const evidenceList = run.events
    .filter((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence')
    .map(event => event.evidence);
  const evidenceIds = new Set(evidenceList.map(item => item.id));
  const grounded = report.findings.filter(finding => finding.confidence !== 'low' && finding.evidenceIds.some(id => evidenceIds.has(id)));
  if (!grounded.length) return blocked('没有带证据支撑的结论');
  const toolStarts = run.events.filter((event): event is Extract<DiagnosticEvent, { type: 'tool_start' }> => event.type === 'tool_start');
  if (toolStarts.some(event => event.operation === 'skill_read')) return blocked('已按现有手册执行，无需重复沉淀');
  if ((run.mode ?? 'incident') !== 'incident') return blocked('非故障诊断场景，不推荐沉淀为排查手册');
  const calls = toolStarts.filter(event => event.operation !== 'inventory');
  const collectOps = new Set(calls.map(event => event.operation).filter(op => op !== 'skill_read' && op !== 'evidence_read'));
  if (calls.length < 3 || collectOps.size < 2) return blocked(`排查路径过短（${calls.length} 次调用 / ${collectOps.size} 个操作）`);
  const kinds = new Set(evidenceList.map(item => sourceKind(item, project.resources)).filter(kind => kind !== 'unknown'));
  if (kinds.size < 2) return blocked(`证据仅来自单一来源（${[...kinds].join('、') || '未知'}）`);

  const reasons = [
    `${grounded.length} 条带证据支撑的结论`,
    `路径 ${calls.length} 次采集调用 / ${collectOps.size} 个操作`,
    `证据覆盖 ${kinds.size} 类来源：${[...kinds].join('、')}`,
  ];
  let score = BASE_SCORE;
  if (report.changeDrafts.length > 0 || report.nextSteps.length > 0) {
    score += 20;
    reasons.push(`含 ${report.changeDrafts.length} 条修复草案 / ${report.nextSteps.length} 条建议`);
  }
  if (report.findings.length >= 2) {
    score += 10;
    reasons.push(`${report.findings.length} 条发现`);
  }
  const toolErrors = run.events.filter(event => event.type === 'tool_error').length;
  if (toolErrors >= 3) {
    score -= 15;
    reasons.push(`路径有 ${toolErrors} 次工具失败，已扣分`);
  }
  score = Math.max(0, Math.min(100, score));
  return { recommended: score >= 60, score, reasons };
}

function sourceKind(evidence: Evidence, resources: Project['resources']): string {
  if (evidence.resourceId) return resources.find(resource => resource.id === evidence.resourceId)?.kind ?? 'unknown';
  return evidence.operation.startsWith('repo_') ? 'repo' : 'unknown';
}
