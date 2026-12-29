import type { ChangeDraft, Report } from '../shared/contracts.js';
import { excerpt } from './redaction.js';

/** 宿主侧证据接地核查产生的问题项（不依赖模型）。 */
export type GroundingIssue =
  | { code: 'unverified_confidence'; findingIndex: number; from: 'high' | 'medium'; message: string }
  | { code: 'empty_conclusions'; message: string }
  | { code: 'uncorroborated_drafts'; message: string };

/** 与 reportSchema 的 gaps 上限保持一致；追加前先判上限，避免生成超限报告。 */
export const MAX_REPORT_GAPS = 12;

function isMeaningfulDraft(draft: ChangeDraft): boolean {
  if (typeof draft === 'string') return draft.trim().length > 0;
  return draft.proposal.trim().length > 0 || draft.title.trim().length > 0;
}

/**
 * 证据接地校验：
 * 1. 把每条 finding 的 evidenceIds 收敛到本会话真实证据集合，无证据的高/中置信度结论降为 low；
 * 2. 清洗空壳操作草案；
 * 3. 当报告包含操作草案但没有任何带证据支撑的中/高置信度结论时，在 gaps 写入风险提醒。
 * 纯函数：不修改入参对象，不发起模型调用。
 */
export function groundReport(report: Report, evidenceIds: ReadonlySet<string>): { report: Report; issues: GroundingIssue[] } {
  const issues: GroundingIssue[] = [];
  const findings = report.findings.map((finding, index) => {
    const valid = finding.evidenceIds.filter(id => evidenceIds.has(id));
    if (valid.length > 0 || finding.confidence === 'low') return { ...finding, evidenceIds: valid };
    const message = `结论「${excerpt(finding.title ?? finding.cause, 60)}」缺少可引用证据，置信度已由 ${finding.confidence} 降为 low`;
    issues.push({ code: 'unverified_confidence', findingIndex: index, from: finding.confidence, message });
    return { ...finding, evidenceIds: valid, confidence: 'low' as const };
  });
  const changeDrafts = report.changeDrafts.filter(isMeaningfulDraft);
  const gaps = [...report.gaps];
  const appendGap = (message: string) => {
    if (gaps.length < MAX_REPORT_GAPS && !gaps.includes(message)) gaps.push(message);
  };
  for (const issue of issues) appendGap(issue.message);
  const hasCorroboratedFinding = findings.some(finding => finding.confidence !== 'low');
  if (changeDrafts.length > 0 && !hasCorroboratedFinding) {
    const message = '当前结论尚未获得充分证据支撑，以上操作草案仅供参考，请先完成人工核验后再决定是否执行';
    issues.push({ code: 'uncorroborated_drafts', message });
    appendGap(message);
  }
  if (findings.length === 0 && gaps.length === 0) {
    const message = '本轮报告未给出任何发现或缺口说明';
    issues.push({ code: 'empty_conclusions', message });
    if (gaps.length < MAX_REPORT_GAPS) gaps.push(message);
  }
  return { report: { ...report, findings, gaps, changeDrafts }, issues };
}
