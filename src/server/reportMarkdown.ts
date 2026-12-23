import type { ChangeDraft, Evidence, Report, Run } from '../shared/contracts.js';

export type ReportLocale = 'zh' | 'en';

type ReportLabels = {
  colon: string; title: string; conversation: string; round: (n: number) => string;
  conclusion: string; findings: string; evidence: string; gaps: string; nextSteps: string;
  drafts: string; proposal: string; impact: string; verification: string; rollback: string;
  user: string; collectedEvidence: string; status: string; engine: string; mode: string; createdAt: string;
  confidence: Record<'high' | 'medium' | 'low', string>;
};

/** 导出报告的界面语言文案；zh 为默认，en 由 Accept-Language 触发。 */
const REPORT_LOCALES: Record<ReportLocale, ReportLabels> = {
  zh: {
    colon: '：', title: '运维诊断报告', conversation: '对话', round: (n: number) => `第 ${n} 轮报告`,
    conclusion: '结论', findings: '发现', evidence: '证据', gaps: '仍需确认', nextSteps: '建议下一步',
    drafts: '操作草案 · 需人工执行', proposal: '方案', impact: '预期影响', verification: '验证', rollback: '回滚',
    user: '用户', collectedEvidence: '采集证据', status: '状态', engine: '引擎', mode: '模式', createdAt: '创建时间',
    confidence: { high: '高', medium: '中', low: '低' },
  },
  en: {
    colon: ': ', title: 'Diagnostic Report', conversation: 'Conversation', round: (n: number) => `Round ${n} Report`,
    conclusion: 'Conclusion', findings: 'Findings', evidence: 'Evidence', gaps: 'Open Questions', nextSteps: 'Next Steps',
    drafts: 'Change Drafts · Requires Manual Execution', proposal: 'Proposal', impact: 'Expected impact', verification: 'Verification', rollback: 'Rollback',
    user: 'User', collectedEvidence: 'Collected Evidence', status: 'Status', engine: 'Engine', mode: 'Mode', createdAt: 'Created at',
    confidence: { high: 'High', medium: 'Medium', low: 'Low' },
  },
};

function indentLines(text: string, prefix: string) {
  return text.split('\n').map(line => `${prefix}${line}`).join('\n');
}

function draftLines(draft: ChangeDraft, index: number, t: ReportLabels): string[] {
  if (typeof draft === 'string') return [`${index}. ${indentLines(draft, '   ').trimStart()}`];
  return [
    `${index}. **${draft.title}**${draft.target ? ` · ${draft.target}` : ''}`,
    `   - ${t.proposal}${t.colon}\n${indentLines(draft.proposal, '     ')}`,
    `   - ${t.impact}${t.colon}${draft.impact}`,
    `   - ${t.verification}${t.colon}${draft.verification}`,
    `   - ${t.rollback}${t.colon}${draft.rollback}`,
  ];
}

function reportLines(report: Report, round: number, evidenceById: Map<string, Evidence>, t: ReportLabels): string[] {
  const lines = [`## ${t.round(round)}`, ''];
  if (report.summary) lines.push(`### ${t.conclusion}`, '', report.summary, '');
  lines.push(`### ${t.findings}`);
  report.findings.forEach((finding, index) => {
    lines.push(`${index + 1}. **[${t.confidence[finding.confidence]}]** ${finding.title ? `**${finding.title}**${t.colon}` : ''}${finding.cause}`);
    if (finding.evidenceIds.length) {
      const refs = finding.evidenceIds.map(id => evidenceById.has(id) ? `${id} (${evidenceById.get(id)!.operation})` : id);
      lines.push(`   - ${t.evidence}${t.colon}${refs.join(', ')}`);
    }
  });
  if (report.gaps.length) {
    lines.push('', `### ${t.gaps}`);
    report.gaps.forEach(gap => lines.push(`- ${gap}`));
  }
  if (report.nextSteps.length) {
    lines.push('', `### ${t.nextSteps}`);
    report.nextSteps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
  }
  if (report.changeDrafts.length) {
    lines.push('', `### ${t.drafts}`);
    report.changeDrafts.forEach((draft, index) => lines.push(...draftLines(draft, index + 1, t)));
  }
  lines.push('');
  return lines;
}

export function runToMarkdown(run: Run, locale: ReportLocale = 'zh'): string {
  const t = REPORT_LOCALES[locale];
  const evidence = run.events
    .filter((event): event is Extract<typeof event, { type: 'evidence' }> => event.type === 'evidence')
    .map(event => event.evidence);
  const evidenceById = new Map(evidence.map(item => [item.id, item]));
  const reports: Report[] = (run.turns ?? [])
    .filter((turn): turn is typeof turn & { report: Report } => !!turn.report)
    .map(turn => turn.report);
  if (!reports.length) {
    const last = [...run.events].reverse().find(event => event.type === 'report');
    if (last?.type === 'report') reports.push(last.report);
  }
  const lines = [
    `# ${t.title}${t.colon}${run.symptom}`,
    '',
    `- ${t.status}${t.colon}${run.status}`,
    `- ${t.engine}${t.colon}${run.engine}`,
    `- ${t.mode}${t.colon}${run.mode ?? 'incident'}`,
    `- ${t.createdAt}${t.colon}${run.createdAt}`,
    '',
  ];
  if (run.turns?.length) {
    lines.push(`## ${t.conversation}`, '');
    for (const turn of run.turns) {
      lines.push(`- **${turn.role === 'user' ? t.user : 'Agent'}** (${turn.at})${t.colon}${turn.content}`);
    }
    lines.push('');
  }
  reports.forEach((report, index) => lines.push(...reportLines(report, index + 1, evidenceById, t)));
  if (evidence.length) {
    lines.push(`## ${t.collectedEvidence}`, '');
    for (const item of evidence) {
      const label = `${item.operation}${item.resourceId ? ` · ${item.resourceId}` : ''}`;
      lines.push(`### ${label}`, '', '```', item.excerpt, '```', '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
