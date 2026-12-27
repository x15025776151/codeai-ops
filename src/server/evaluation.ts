import type { DiagnosticScenario, EvalMetrics, Evaluation, Run } from '../shared/contracts.js';

/** 报告文本：最后一条 report 事件的 summary + findings(title + cause)，小写。 */
export function reportText(run: Run): string {
  const reportEvent = [...run.events].reverse().find(event => event.type === 'report');
  if (!reportEvent || reportEvent.type !== 'report') return '';
  const { summary = '', findings } = reportEvent.report;
  return [summary, ...findings.flatMap(finding => [finding.title ?? '', finding.cause])].join('\n').toLowerCase();
}

/** 报告指标：工具调用次数、证据条数、已完成用户轮数、首末事件耗时、token 用量合计。 */
export function metricsOf(run: Run): EvalMetrics {
  const toolCalls = run.events.filter(event => event.type === 'tool_start').length;
  const evidenceCount = run.events.filter(event => event.type === 'evidence').length;
  const turns = (run.turns ?? []).filter(turn => turn.role === 'user' && turn.status === 'completed').length;
  const times = run.events.map(event => Date.parse(event.at)).filter(Number.isFinite);
  const durationMs = times.length >= 2 ? Math.max(...times) - Math.min(...times) : 0;
  const usage = run.events.filter((event): event is Extract<typeof event, { type: 'usage' }> => event.type === 'usage').map(event => event.usage);
  const sum = (pick: (snapshot: typeof usage[number]) => number | undefined) => usage.reduce((total, snapshot) => total + (pick(snapshot) ?? 0), 0);
  return {
    toolCalls, evidenceCount, turns, durationMs,
    inputTokens: sum(snapshot => snapshot.inputTokens),
    outputTokens: sum(snapshot => snapshot.outputTokens),
    cacheReadTokens: sum(snapshot => snapshot.cacheReadTokens),
    cacheWriteTokens: sum(snapshot => snapshot.cacheWriteTokens),
  };
}

/** 确定性评测（纯函数，无网络）。resourceIds 把夹具 source 映射到实际资源 id。 */
export function evaluateDeterministic(run: Run, scenario: DiagnosticScenario, resourceIds: Record<string, string>): Evaluation {
  const text = reportText(run);
  const rootCauseMatched = scenario.rootCauseTerms.length > 0
    && scenario.rootCauseTerms.every(group => group.some(term => text.includes(term.toLowerCase())));
  const requiredOutput = scenario.expectedOutput ?? [];
  const missingOutput = requiredOutput.filter(point => !text.includes(point.toLowerCase()));
  const expectedOutputMatched = missingOutput.length === 0;
  const evidence = run.events.filter(event => event.type === 'evidence').map(event => event.evidence);
  const requirements = scenario.evidence;
  const missingEvidence = requirements.filter(requirement => {
    const [source, operation] = requirement.split(':');
    return !evidence.some(item => item.operation === operation && (source === 'repo' || item.resourceId === resourceIds[source]));
  });
  const evidenceMatched = requirements.length > 0 && missingEvidence.length === 0;
  const failureReasons: string[] = [];
  if (!rootCauseMatched) failureReasons.push(`根因未命中。预期根因：${scenario.rootCause}`);
  if (!expectedOutputMatched) failureReasons.push(`预期要点未覆盖：${missingOutput.join(' / ')}`);
  if (!evidenceMatched) failureReasons.push(`未收集到全部预期证据：${requirements.join(' / ')}`);
  const details = [
    rootCauseMatched ? '根因线索匹配' : `根因未命中。预期根因：${scenario.rootCause}`,
    ...(requiredOutput.length ? [expectedOutputMatched ? '预期输出要点匹配' : `预期输出要点未命中：${missingOutput.join(' / ')}`] : []),
    evidenceMatched ? '所有预期来源证据均已收集' : `未收集到全部预期证据：${requirements.join(' / ')}`,
  ];
  return {
    passed: rootCauseMatched && expectedOutputMatched && evidenceMatched,
    rootCauseMatched, evidenceMatched, expectedOutputMatched,
    details, failureReasons, metrics: metricsOf(run),
  };
}

/** 确定性判定未命中根因或要点时，才需要一次 LLM 裁判。 */
export function expectsJudge(evaluation: Evaluation): boolean {
  return !evaluation.rootCauseMatched || evaluation.expectedOutputMatched === false;
}
