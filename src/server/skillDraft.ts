import type { DiagnosticEvent, Project, Report, Run, SkillDraft } from '../shared/contracts.js';
import { projectSkillInput, TOOL_OPERATIONS } from '../shared/contracts.js';
import { excerpt } from './redaction.js';
import { parseReportJson } from './reportJson.js';

export type SkillDraftComplete = (system: string, user: string) => Promise<string>;

const MAX_TOOL_CALLS = 60;
const MAX_EVIDENCE_ITEMS = 6;
const MAX_EVIDENCE_CHARS = 1200;
const MAX_REPORT_CHARS = 16_000;
const DRAFT_CONTENT_HINT = 4000;

/** 最终报告：最后一次 report 事件（run 完成时即最终报告）。 */
export function lastReport(run: Run): Report | null {
  const event = [...run.events].reverse().find(item => item.type === 'report');
  return event && event.type === 'report' ? event.report : null;
}

/** 工具调用序列（按发生顺序，最多 MAX_TOOL_CALLS 条）：`operation @ kind/name — argument摘要`。 */
export function toolCallSummary(run: Run, project: Pick<Project, 'resources'>): string[] {
  return run.events
    .filter((event): event is Extract<DiagnosticEvent, { type: 'tool_start' }> => event.type === 'tool_start')
    .slice(-MAX_TOOL_CALLS)
    .map(event => {
      const resource = event.resourceId ? project.resources.find(item => item.id === event.resourceId) : undefined;
      const where = resource ? `${resource.kind}/${resource.name}` : event.resourceId ? 'unknown-resource' : '';
      const argument = event.argument ? ` — ${excerpt(event.argument, 200)}` : '';
      return `${event.operation}${where ? ` @ ${where}` : ''}${argument}`;
    });
}

/** 关键证据摘要：报告 findings 引用的 evidenceIds 优先，其余按时间倒序补齐；每条截断且脱敏，不含结果表原始行。 */
export function keyEvidenceExcerpts(run: Run, report: Report | null, project: Pick<Project, 'resources'>): string[] {
  const cited = new Set((report?.findings ?? []).flatMap(finding => finding.evidenceIds));
  const evidences = run.events
    .filter((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence')
    .map(event => event.evidence);
  const ordered = [
    ...evidences.filter(item => cited.has(item.id)),
    ...evidences.filter(item => !cited.has(item.id)).reverse(),
  ];
  return ordered.slice(0, MAX_EVIDENCE_ITEMS).map(item => {
    const resource = item.resourceId ? project.resources.find(resourceItem => resourceItem.id === item.resourceId) : undefined;
    const where = resource ? ` @ ${resource.kind}/${resource.name}` : '';
    return `- ${item.operation}${where} (${item.at}): ${excerpt(item.excerpt, MAX_EVIDENCE_CHARS)}`;
  });
}

/** 组装沉淀草稿的 system / user prompt：骨架来自本次运行的事件，模型只做通用化与结构改写。 */
export function buildSkillDraftPrompt(run: Run, project: Pick<Project, 'name' | 'resources'>): { system: string; user: string } {
  const report = lastReport(run);
  const calls = toolCallSummary(run, project);
  const evidence = keyEvidenceExcerpts(run, report, project);
  const system = `You turn a completed read-only diagnosis run into a reusable troubleshooting skill for the same project. Generalize instance-specific identifiers (host/pod/table/request IDs) into descriptions of what to inspect; keep generic error signatures and exact operation names. Use ONLY read-only operations that appear in the run tool call log; never invent tools or steps. Use this exact markdown structure in content: ## Goal, ## Workflow (numbered; each step names the operation and what to look for), ## Synthesize Findings, ## Remediation Draft (draft only, include verification and rollback). Do not include passwords, tokens, secrets or raw customer data. Reply with one JSON object only: {"name":"kebab-case-slug","description":"when this skill applies","content":"markdown"} (name <= 60, description <= 200, content <= ${DRAFT_CONTENT_HINT} chars).`;
  const user = [
    `Project: ${JSON.stringify(project.name)}`,
    `Mode: ${run.mode ?? 'incident'}`,
    `Symptom: ${JSON.stringify(run.symptom)}`,
    `Final report: ${excerpt(JSON.stringify(report ?? null), MAX_REPORT_CHARS)}`,
    `Tool calls (in order, up to ${MAX_TOOL_CALLS}):\n${calls.map((line, index) => `${index + 1}. ${line}`).join('\n') || '(none)'}`,
    `Key evidence excerpts (redacted, truncated):\n${evidence.join('\n') || '(none)'}`,
  ].join('\n');
  return { system, user };
}

/** 从模型输出中提取 JSON 并走 projectSkillInput 校验（容错 markdown fence 与前后文本）。 */
export function parseSkillDraft(raw: string): SkillDraft {
  let parsed: { name?: unknown; description?: unknown; content?: unknown };
  try { parsed = parseReportJson(raw) as { name?: unknown; description?: unknown; content?: unknown }; }
  catch { throw new Error('模型未返回 JSON 草稿'); }
  const result = projectSkillInput.safeParse({ name: parsed.name, description: parsed.description, content: parsed.content });
  if (!result.success) throw new Error(result.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '));
  return result.data;
}

/** 草稿中出现过的已知操作名必须全部来自本次 run 的工具调用（analyze/evidence_read 除外）。 */
export function assertDraftOperations(content: string, run: Run): void {
  const known = [...TOOL_OPERATIONS, 'analyze'].sort((left, right) => right.length - left.length);
  const used = new Set<string>(run.events
    .filter((event): event is Extract<DiagnosticEvent, { type: 'tool_start' }> => event.type === 'tool_start')
    .map(event => event.operation));
  used.add('analyze');
  used.add('evidence_read');
  const pattern = new RegExp(`\\b(${known.join('|')})\\b`, 'g');
  const mentioned = new Set(Array.from(content.matchAll(pattern), match => match[1]));
  const unexpected = [...mentioned].filter(name => !used.has(name));
  if (unexpected.length) throw new Error(`草稿引用了本次排障未使用的操作：${unexpected.join(', ')}`);
}

export async function generateSkillDraft(input: { complete: SkillDraftComplete; run: Run; project: Pick<Project, 'name' | 'resources'> }): Promise<SkillDraft> {
  const { system, user } = buildSkillDraftPrompt(input.run, input.project);
  const raw = await input.complete(system, user);
  const draft = parseSkillDraft(raw);
  assertDraftOperations(draft.content, input.run);
  return draft;
}
