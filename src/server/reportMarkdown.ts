import type { ChangeDraft, ChangeDraftKind, Evidence, Report, Run, RunMode } from '../shared/contracts.js';

export type ReportLocale = 'zh' | 'en';

type ModeLabels = { title: string; findings: string; gaps: string; nextSteps: string; drafts: string };

type ReportLabels = {
  colon: string; conversation: string; round: (n: number) => string;
  conclusion: string; evidence: string;
  proposal: string; impact: string; verification: string; rollback: string;
  user: string; collectedEvidence: string; status: string; engine: string; mode: string; createdAt: string;
  confidence: Record<'high' | 'medium' | 'low', string>;
  draftKind: Record<ChangeDraftKind, string>;
  modes: Record<RunMode, ModeLabels>;
};

/** 导出报告的界面语言文案；zh 为默认，en 由 Accept-Language 触发。 */
const REPORT_LOCALES: Record<ReportLocale, ReportLabels> = {
  zh: {
    colon: '：', conversation: '对话', round: (n: number) => `第 ${n} 轮报告`,
    conclusion: '结论', evidence: '证据',
    proposal: '方案', impact: '风险与影响', verification: '验证方式', rollback: '回滚方式',
    user: '用户', collectedEvidence: '采集证据', status: '状态', engine: '引擎', mode: '模式', createdAt: '创建时间',
    confidence: { high: '高', medium: '中', low: '低' },
    draftKind: { mitigation: '应急止血', fix: '长期根治', change: '变更方案' },
    modes: {
      incident: { title: '运维诊断报告', findings: '发现', gaps: '仍需确认', nextSteps: '人工核验步骤', drafts: '修复草案 · 需人工执行' },
      general: { title: '工程分析报告', findings: '分析要点', gaps: '前提与待确认', nextSteps: '建议下一步', drafts: '方案草案 · 需人工执行' },
      data: { title: '数据查询报告', findings: '数据结果', gaps: '口径与说明', nextSteps: '延伸查询', drafts: '变更草案 · 需人工执行' },
    },
  },
  en: {
    colon: ': ', conversation: 'Conversation', round: (n: number) => `Round ${n} Report`,
    conclusion: 'Conclusion', evidence: 'Evidence',
    proposal: 'Proposal', impact: 'Risk & impact', verification: 'Verification', rollback: 'Rollback',
    user: 'User', collectedEvidence: 'Collected Evidence', status: 'Status', engine: 'Engine', mode: 'Mode', createdAt: 'Created at',
    confidence: { high: 'High', medium: 'Medium', low: 'Low' },
    draftKind: { mitigation: 'Immediate Mitigation', fix: 'Permanent Fix', change: 'Change Proposal' },
    modes: {
      incident: { title: 'Incident Diagnostic Report', findings: 'Findings', gaps: 'Still to Confirm', nextSteps: 'Manual Verification Steps', drafts: 'Remediation Drafts · Requires Manual Execution' },
      general: { title: 'Engineering Analysis Report', findings: 'Analysis Points', gaps: 'Assumptions & Open Questions', nextSteps: 'Next Steps', drafts: 'Proposal Drafts · Requires Manual Execution' },
      data: { title: 'Data Query Report', findings: 'Query Results', gaps: 'Definitions & Notes', nextSteps: 'Explore Further', drafts: 'Change Drafts · Requires Manual Execution' },
    },
  },
};

function indentLines(text: string, prefix: string) {
  return text.split('\n').map(line => `${prefix}${line}`).join('\n');
}

function orderDrafts(drafts: ChangeDraft[], mode: RunMode): ChangeDraft[] {
  if (mode !== 'incident') return drafts;
  const rank = (draft: ChangeDraft) => typeof draft === 'string' ? 3 : draft.kind === 'mitigation' ? 0 : draft.kind === 'fix' ? 1 : 2;
  return drafts.map((draft, index) => ({ draft, index })).sort((a, b) => rank(a.draft) - rank(b.draft) || a.index - b.index).map(item => item.draft);
}

function draftLines(draft: ChangeDraft, index: number, t: ReportLabels): string[] {
  if (typeof draft === 'string') return [`${index}. ${indentLines(draft, '   ').trimStart()}`];
  const kindTag = draft.kind ? `[${t.draftKind[draft.kind]}] ` : '';
  return [
    `${index}. ${kindTag}**${draft.title}**${draft.target ? ` · \`${draft.target}\`` : ''}`,
    `   - ${t.proposal}${t.colon}\n${indentLines(draft.proposal, '     ')}`,
    `   - ${t.impact}${t.colon}${draft.impact}`,
    `   - ${t.verification}${t.colon}${draft.verification}`,
    `   - ${t.rollback}${t.colon}${draft.rollback}`,
  ];
}

function reportLines(report: Report, round: number, mode: RunMode, evidenceById: Map<string, Evidence>, t: ReportLabels): string[] {
  const m = t.modes[mode];
  const lines = [`## ${t.round(round)}`, ''];
  if (report.summary) lines.push(`### ${t.conclusion}`, '', report.summary, '');
  lines.push(`### ${m.findings}`);
  report.findings.forEach((finding, index) => {
    lines.push(`${index + 1}. **[${t.confidence[finding.confidence]}]** ${finding.title ? `**${finding.title}**${t.colon}` : ''}${finding.cause}`);
    if (finding.evidenceIds.length) {
      const refs = finding.evidenceIds.map(id => evidenceById.has(id) ? `${id} (${evidenceById.get(id)!.operation})` : id);
      lines.push(`   - ${t.evidence}${t.colon}${refs.join(', ')}`);
    }
  });
  if (report.changeDrafts.length) {
    lines.push('', `### ${m.drafts}`);
    orderDrafts(report.changeDrafts, mode).forEach((draft, index) => lines.push(...draftLines(draft, index + 1, t)));
  }
  if (report.gaps.length) {
    lines.push('', `### ${m.gaps}`);
    report.gaps.forEach(gap => lines.push(`- ${gap}`));
  }
  if (report.nextSteps.length) {
    lines.push('', `### ${m.nextSteps}`);
    report.nextSteps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
  }
  lines.push('');
  return lines;
}

export function runToMarkdown(run: Run, locale: ReportLocale = 'zh'): string {
  const t = REPORT_LOCALES[locale];
  const mode: RunMode = run.mode ?? 'incident';
  const m = t.modes[mode];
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
    `# ${m.title}${t.colon}${run.symptom}`,
    '',
    `- ${t.status}${t.colon}${run.status}`,
    `- ${t.engine}${t.colon}${run.engine}`,
    `- ${t.mode}${t.colon}${mode}`,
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
  reports.forEach((report, index) => lines.push(...reportLines(report, index + 1, mode, evidenceById, t)));
  if (evidence.length) {
    lines.push(`## ${t.collectedEvidence}`, '');
    for (const item of evidence) {
      const label = `${item.operation}${item.resourceId ? ` · ${item.resourceId}` : ''}`;
      lines.push(`### ${label}`, '', '```', item.excerpt, '```', '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
