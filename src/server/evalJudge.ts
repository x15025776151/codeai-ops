import type { DiagnosticScenario, EvalJudge, Run } from '../shared/contracts.js';
import { parseReportJson } from './reportJson.js';

export type JudgeComplete = (system: string, user: string) => Promise<string>;

/** 组装裁判 prompt：只带预期根因/要点与报告 summary + findings，不把证据原文塞给裁判。 */
export function buildJudgePrompt(scenario: DiagnosticScenario, run: Run): { system: string; user: string } {
  const lastReport = [...run.events].reverse().find(event => event.type === 'report');
  const summary = lastReport && lastReport.type === 'report' ? lastReport.report.summary ?? '' : '';
  const findings = lastReport && lastReport.type === 'report'
    ? lastReport.report.findings.map(finding => ({ title: finding.title ?? '', cause: finding.cause, confidence: finding.confidence }))
    : [];
  return {
    system: 'You are a strict evaluation judge for a read-only ops diagnosis agent. Decide whether the report identifies the expected root cause and covers every expected output point. Reply with one JSON object only: {"passed": true|false, "reasoning": "one short sentence"}.',
    user: `Expected root cause: ${scenario.rootCause}\nExpected output points: ${JSON.stringify(scenario.expectedOutput ?? [])}\nScenario description: ${scenario.description}\nReport summary: ${JSON.stringify(summary)}\nReport findings: ${JSON.stringify(findings)}`,
  };
}

/** 容错解析 judge 输出（剥离 markdown fence 与前后文本，取最后一个合法 JSON 对象）。 */
export function parseJudgeResponse(raw: string): { passed: boolean; reasoning?: string } {
  let parsed: { passed?: unknown; reasoning?: unknown };
  try { parsed = parseReportJson(raw) as { passed?: unknown; reasoning?: unknown }; }
  catch { throw new Error('judge returned no JSON object'); }
  if (typeof parsed.passed !== 'boolean') throw new Error('judge JSON missing boolean passed');
  return { passed: parsed.passed, ...(typeof parsed.reasoning === 'string' ? { reasoning: parsed.reasoning } : {}) };
}

/** 调一次裁判；任何异常都兜底成 passed=false 并写入 reasoning，不让评测本身失败。 */
export async function judgeEvaluation(input: {
  complete: JudgeComplete;
  scenario: DiagnosticScenario;
  run: Run;
  model?: string;
}): Promise<EvalJudge> {
  const { system, user } = buildJudgePrompt(input.scenario, input.run);
  try {
    const raw = await input.complete(system, user);
    const parsed = parseJudgeResponse(raw);
    return {
      invoked: true, passed: parsed.passed,
      ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
      ...(input.model ? { model: input.model } : {}),
    };
  } catch (error) {
    return {
      invoked: true, passed: false,
      reasoning: `judge error: ${error instanceof Error ? error.message : 'unknown'}`,
      ...(input.model ? { model: input.model } : {}),
    };
  }
}
