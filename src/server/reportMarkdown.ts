import type { ChangeDraft, Evidence, Report, Run } from '../shared/contracts.js';

const CONFIDENCE_LABEL = { high: '高', medium: '中', low: '低' } as const;

function indentLines(text: string, prefix: string) {
  return text.split('\n').map(line => `${prefix}${line}`).join('\n');
}

function draftLines(draft: ChangeDraft, index: number): string[] {
  if (typeof draft === 'string') return [`${index}. ${indentLines(draft, '   ').trimStart()}`];
  return [
    `${index}. **${draft.title}**${draft.target ? ` · ${draft.target}` : ''}`,
    `   - 方案：\n${indentLines(draft.proposal, '     ')}`,
    `   - 预期影响：${draft.impact}`,
    `   - 验证：${draft.verification}`,
    `   - 回滚：${draft.rollback}`,
  ];
}

function reportLines(report: Report, round: number, evidenceById: Map<string, Evidence>): string[] {
  const lines = [`## 第 ${round} 轮报告`, ''];
  if (report.summary) lines.push('### 结论', '', report.summary, '');
  lines.push('### 发现');
  report.findings.forEach((finding, index) => {
    lines.push(`${index + 1}. **[${CONFIDENCE_LABEL[finding.confidence]}]** ${finding.title ? `**${finding.title}**：` : ''}${finding.cause}`);
    if (finding.evidenceIds.length) {
      const refs = finding.evidenceIds.map(id => evidenceById.has(id) ? `${id} (${evidenceById.get(id)!.operation})` : id);
      lines.push(`   - 证据：${refs.join(', ')}`);
    }
  });
  if (report.gaps.length) {
    lines.push('', '### 仍需确认');
    report.gaps.forEach(gap => lines.push(`- ${gap}`));
  }
  if (report.nextSteps.length) {
    lines.push('', '### 建议下一步');
    report.nextSteps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
  }
  if (report.changeDrafts.length) {
    lines.push('', '### 操作草案 · 需人工执行');
    report.changeDrafts.forEach((draft, index) => lines.push(...draftLines(draft, index + 1)));
  }
  lines.push('');
  return lines;
}

export function runToMarkdown(run: Run): string {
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
    `# 运维诊断报告：${run.symptom}`,
    '',
    `- 状态：${run.status}`,
    `- 引擎：${run.engine}`,
    `- 模式：${run.mode ?? 'incident'}`,
    `- 创建时间：${run.createdAt}`,
    '',
  ];
  if (run.turns?.length) {
    lines.push('## 对话', '');
    for (const turn of run.turns) {
      lines.push(`- **${turn.role === 'user' ? '用户' : 'Agent'}**（${turn.at}）：${turn.content}`);
    }
    lines.push('');
  }
  reports.forEach((report, index) => lines.push(...reportLines(report, index + 1, evidenceById)));
  if (evidence.length) {
    lines.push('## 采集证据', '');
    for (const item of evidence) {
      const label = item.operation === 'skill' ? `skill ${item.skill ?? ''}${item.capability ? ` · ${item.capability}` : ''}` : `${item.operation}${item.resourceId ? ` · ${item.resourceId}` : ''}`;
      lines.push(`### ${label}`, '', '```', item.excerpt, '```', '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
