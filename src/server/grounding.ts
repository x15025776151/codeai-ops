import type { Report } from '../shared/contracts.js';
import { excerpt } from './redaction.js';

/** 宿主侧证据接地核查产生的问题项（不依赖模型）。 */
export type GroundingIssue =
  | { code: 'unverified_confidence'; findingIndex: number; from: 'high' | 'medium'; message: string }
  | { code: 'empty_conclusions'; message: string };

/** 与 reportSchema 的 gaps 上限保持一致；追加前先判上限，避免生成超限报告。 */
export const MAX_REPORT_GAPS = 12;

/**
 * 证据接地校验：把每条 finding 的 evidenceIds 收敛到本会话真实证据集合，
 * 无证据的高/中置信度结论降为 low，并把核查提示写入 gaps。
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
  const gaps = [...report.gaps];
  const appendGap = (message: string) => {
    if (gaps.length < MAX_REPORT_GAPS && !gaps.includes(message)) gaps.push(message);
  };
  for (const issue of issues) appendGap(issue.message);
  if (findings.length === 0 && gaps.length === 0) {
    const message = '本轮报告未给出任何发现或缺口说明';
    issues.push({ code: 'empty_conclusions', message });
    if (gaps.length < MAX_REPORT_GAPS) gaps.push(message);
  }
  return { report: { ...report, findings, gaps }, issues };
}
