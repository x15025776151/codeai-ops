import type { DiagnosticScenario, EvalJudge, EvalMetrics, EvalScoreBreakdown, Evaluation, Run } from '../shared/contracts.js';

/** 评分权重：根因 60 + 要点 20 + 证据 20；每命中一个干扰项扣 20，总分钳到 0–100。 */
export const SCORE_WEIGHTS = { rootCause: 60, expectedOutput: 20, evidence: 20, distractorPenalty: 20 } as const;

/** 词组匹配（AND-of-OR，与 rootCauseTerms 同构）；空词组不匹配。 */
export function matchesTerms(text: string, groups: string[][]): boolean {
  return groups.length > 0 && groups.every(group => group.some(term => text.includes(term.toLowerCase())));
}

/** 报告片段：summary 与每条 finding 的 title+cause，各自小写、跳过空片段。 */
export function reportSegments(run: Run): string[] {
  const reportEvent = [...run.events].reverse().find(event => event.type === 'report');
  if (!reportEvent || reportEvent.type !== 'report') return [];
  const { summary = '', findings } = reportEvent.report;
  return [summary, ...findings.map(finding => `${finding.title ?? ''} ${finding.cause}`)]
    .map(text => text.toLowerCase())
    .filter(text => text.trim().length > 0);
}

/** 报告文本：最后一条 report 事件的 summary + findings(title + cause)，小写。 */
export function reportText(run: Run): string {
  return reportSegments(run).join('\n');
}

/** 干扰项命中：片段不含正确根因词组，却包含某干扰项任一关键词。 */
export function distractorHitsOf(segments: string[], scenario: DiagnosticScenario): string[] {
  const hits: string[] = [];
  for (const segment of segments) {
    if (matchesTerms(segment, scenario.rootCauseTerms)) continue;
    for (const distractor of scenario.distractors ?? []) {
      if (!distractor.some(term => segment.includes(term.toLowerCase()))) continue;
      const label = distractor.join('/');
      if (!hits.includes(label)) hits.push(label);
    }
  }
  return hits;
}

export function clampScore(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function scoreOf(input: {
  rootCauseMatched: boolean;
  evidenceSatisfied: number; evidenceTotal: number;
  outputSatisfied: number; outputTotal: number;
  distractorHits: number;
}): { score: number; breakdown: EvalScoreBreakdown } {
  const rootCause = input.rootCauseMatched ? SCORE_WEIGHTS.rootCause : 0;
  const evidence = input.evidenceTotal ? Math.round(SCORE_WEIGHTS.evidence * input.evidenceSatisfied / input.evidenceTotal) : SCORE_WEIGHTS.evidence;
  const expectedOutput = input.outputTotal ? Math.round(SCORE_WEIGHTS.expectedOutput * input.outputSatisfied / input.outputTotal) : SCORE_WEIGHTS.expectedOutput;
  const distractorPenalty = input.distractorHits > 0 ? -SCORE_WEIGHTS.distractorPenalty * input.distractorHits : 0;
  const breakdown: EvalScoreBreakdown = { rootCause, evidence, expectedOutput, distractorPenalty };
  return { score: clampScore(rootCause + evidence + expectedOutput + distractorPenalty), breakdown };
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
  const segments = reportSegments(run);
  const text = segments.join('\n');
  const rootCauseMatched = matchesTerms(text, scenario.rootCauseTerms);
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
  const distractorHits = distractorHitsOf(segments, scenario);
  const { score, breakdown } = scoreOf({
    rootCauseMatched,
    evidenceSatisfied: requirements.length - missingEvidence.length,
    evidenceTotal: requirements.length,
    outputSatisfied: requiredOutput.length - missingOutput.length,
    outputTotal: requiredOutput.length,
    distractorHits: distractorHits.length,
  });
  const failureReasons: string[] = [];
  if (!rootCauseMatched) failureReasons.push(`根因未命中。预期根因：${scenario.rootCause}`);
  if (!expectedOutputMatched) failureReasons.push(`预期要点未覆盖：${missingOutput.join(' / ')}`);
  if (!evidenceMatched) failureReasons.push(`未收集到全部预期证据：${requirements.join(' / ')}`);
  if (distractorHits.length) failureReasons.push(`命中对抗干扰项：${distractorHits.join(' / ')}`);
  const details = [
    rootCauseMatched ? '根因线索匹配' : `根因未命中。预期根因：${scenario.rootCause}`,
    ...(requiredOutput.length ? [expectedOutputMatched ? '预期输出要点匹配' : `预期输出要点未命中：${missingOutput.join(' / ')}`] : []),
    evidenceMatched ? '所有预期来源证据均已收集' : `未收集到全部预期证据：${requirements.join(' / ')}`,
    `得分 ${score}（根因 ${breakdown.rootCause} + 要点 ${breakdown.expectedOutput} + 证据 ${breakdown.evidence} - 干扰项 ${Math.abs(breakdown.distractorPenalty)}）`,
    ...(distractorHits.length ? [`命中对抗干扰项：${distractorHits.join(' / ')}`] : []),
  ];
  return {
    passed: rootCauseMatched && expectedOutputMatched && evidenceMatched && distractorHits.length === 0,
    rootCauseMatched, evidenceMatched, expectedOutputMatched,
    score, scoreBreakdown: breakdown, distractorHits,
    details, failureReasons, metrics: metricsOf(run),
  };
}

/** 确定性判定未命中根因或要点时，才需要一次 LLM 裁判。 */
export function expectsJudge(evaluation: Evaluation): boolean {
  return !evaluation.rootCauseMatched || evaluation.expectedOutputMatched === false;
}

/** judge 结论并入评测：judge 通过时补满根因与要点分并重算总分；passed 仍要求证据覆盖且无干扰项命中。 */
export function applyJudgeOutcome(evaluation: Evaluation, judge: EvalJudge): Evaluation {
  const next: Evaluation = { ...evaluation, judge };
  if (judge.invoked && judge.passed === true && next.scoreBreakdown) {
    const breakdown: EvalScoreBreakdown = {
      ...next.scoreBreakdown,
      rootCause: SCORE_WEIGHTS.rootCause,
      expectedOutput: SCORE_WEIGHTS.expectedOutput,
    };
    next.scoreBreakdown = breakdown;
    next.score = clampScore(breakdown.rootCause + breakdown.evidence + breakdown.expectedOutput + breakdown.distractorPenalty);
  }
  const deterministicPass = evaluation.rootCauseMatched && evaluation.expectedOutputMatched !== false;
  next.passed = evaluation.evidenceMatched
    && (judge.passed === true || deterministicPass)
    && (evaluation.distractorHits?.length ?? 0) === 0;
  return next;
}
