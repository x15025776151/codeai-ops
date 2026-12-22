import { randomUUID } from 'node:crypto';
import { type ConversationTurn, type Evidence, type ErrorCategory, type Project, type Report, type Run, type RunMode, type RunStatus, type DiagnosticEvent, type Skill, DEFAULT_ENVIRONMENT, isRepositoryEnabled, isResourceEnabled, reportSchema, repositoryCommit, toolInput } from '../shared/contracts.js';
import type { DiagnosticAgentPort } from './agent.js';
import { resolveResourceId } from './collectors/index.js';
import { repoCollector } from './collectors/repo.js';
import { collectRemote, type SecretStore } from './connectors.js';
import { buildConversationContext } from './conversationContext.js';
import { log } from './log.js';
import { excerpt } from './redaction.js';
import { agentSystemPrompt, buildPrompt } from './prompts.js';
import { scenarioFor } from './scenarios.js';
import { parseReportJson } from './reportJson.js';
import { repoHead } from './repository.js';
import { inventoryEntry } from './resourceKinds/index.js';
import { callSkillHttp, loadSkillInstructions, skillCatalogFor, type SkillCall } from './skillRuntime.js';

/** 把诊断异常归类给前端展示；只按错误文案与异常名判断，不依赖具体 SDK 类型。 */
export function classifyDiagnosisError(error: unknown): ErrorCategory {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'TimeoutError' || name === 'AbortError' || /\btimed? ?out\b|超时/i.test(message)) return 'timeout';
  if (/\b(401|403)\b|invalid api key|unauthori[sz]ed|forbidden|authentication/i.test(message)) return 'auth';
  if (/\b429\b|\b5\d\d\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|socket hang up|network/i.test(message)) return 'network';
  if (/报告不是|JSON|ZodError|invalid_type|invalid report/i.test(message)) return 'parse';
  if (error instanceof Error) return 'engine';
  return 'unknown';
}

type EventFields<E = DiagnosticEvent> = E extends DiagnosticEvent ? Omit<E, 'at' | 'seq'> : never;
export const eventTime = () => new Date().toISOString();
export const appendEvent = (run: Run, data: EventFields) => {
  const event: DiagnosticEvent = { ...data, seq: run.events.length + 1, at: eventTime() };
  run.events.push(event);
  return event;
};

export function restoreConversation(run: Run) {
  if (run.turns?.length) return;
  const recorded = run.events.filter((event): event is Extract<DiagnosticEvent, { type: 'turn' }> => event.type === 'turn');
  if (recorded.length) {
    run.turns = recorded.map(event => event.turn);
    return;
  }
  run.turns = [{ id: randomUUID(), role: 'user', content: run.symptom, at: run.createdAt }];
  const lastReport = [...run.events].reverse().find(event => event.type === 'report');
  if (lastReport?.type === 'report') run.turns.push({ id: randomUUID(), role: 'assistant', content: turnSummary(lastReport.report, run.mode ?? 'incident'), at: lastReport.at, report: lastReport.report });
}

/** assistant 轮次的正文摘要：findings 细节仅在 turn.report 的折叠报告中展示，避免三重重复。 */
function turnSummary(report: Report, mode: RunMode): string {
  return `本轮${scenarioFor(mode).turnLabel}完成：${report.findings.length} 项发现、${report.nextSteps.length} 个后续步骤`;
}

/** 模型可能给出非证据 ID（幻觉/自编号），解析前先按本轮真实证据集合清洗，避免 UUID 校验整轮失败。 */
function sanitizeEvidenceIds(candidate: unknown, evidenceIds: Set<string>): unknown {
  if (!candidate || typeof candidate !== 'object' || !Array.isArray((candidate as { findings?: unknown }).findings)) return candidate;
  return {
    ...(candidate as Record<string, unknown>),
    findings: (candidate as { findings: unknown[] }).findings.map(finding => {
      if (!finding || typeof finding !== 'object' || !Array.isArray((finding as { evidenceIds?: unknown }).evidenceIds)) return finding;
      return { ...finding, evidenceIds: (finding as { evidenceIds: unknown[] }).evidenceIds.filter(id => typeof id === 'string' && evidenceIds.has(id)) };
    }),
  };
}

export async function diagnose(run: Run, project: Project, agent: DiagnosticAgentPort, secrets: SecretStore, signal: AbortSignal, emit: (event: EventFields) => void, userMessage = run.symptom, isFollowup = false, skillLibrary?: Map<string, Skill>): Promise<RunStatus> {
  const evidenceIds = new Set(run.events.filter((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence').map(event => event.evidence.id));
  const environment = run.environment ?? DEFAULT_ENVIRONMENT;
  const skillCatalog = skillLibrary ? skillCatalogFor(project, environment, skillLibrary) : [];
  if (skillCatalog.length) log('info', 'diagnose.skills.bound', { runId: run.id, environment, skills: skillCatalog.map(({ skill }) => skill.name) });
  const enabledRepositories = project.repositories.filter(isRepositoryEnabled);
  const scopedProject: Project = {
    ...project,
    repositories: enabledRepositories,
    resources: project.resources.filter(resource => (resource.environment ?? DEFAULT_ENVIRONMENT) === environment && isResourceEnabled(resource)),
  };
  const repositories = enabledRepositories.map(repository => {
    const productionCommit = repositoryCommit(repository, environment);
    return { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), ...(productionCommit ? { productionCommit } : {}) };
  });
  const inventory = scopedProject.resources.map(inventoryEntry);
  const mode = run.mode ?? 'incident';
  if (!run.turns) restoreConversation(run);
  const context = buildConversationContext(run);
  const prompt = buildPrompt({
    mode, symptom: run.symptom, repositories, environment, projectKnowledge: scopedProject.knowledge ?? '', userMessage, isFollowup,
    skills: skillCatalog.map(({ skill, binding }) => ({ name: skill.name, description: skill.description, capabilities: skill.capabilities.map(item => item.id), inputs: skill.inputs, params: binding.params, ...(binding.http ? { http: binding.http } : {}) })),
    history: context.history, lastReport: context.lastReport, previousEvidence: context.previousEvidence,
  });
  const userTurn: ConversationTurn = { id: randomUUID(), role: 'user', content: isFollowup ? userMessage : run.symptom, at: eventTime(), status: 'pending' };
  run.turns!.push(userTurn);
  emit({ type: 'turn', turn: { ...userTurn } });
  /** 轮次状态落定：发出快照，避免已入列事件被后续修改。 */
  const markUserTurn = (status: ConversationTurn['status']) => {
    userTurn.status = status;
    emit({ type: 'turn', turn: { ...userTurn } });
  };
  /** 失败/取消轮追加占位 assistant 轮，供前端展示与重试，不进入后续上下文。 */
  const appendFailureTurn = (status: 'failed' | 'cancelled', error?: string) => {
    markUserTurn(status);
    const placeholder: ConversationTurn = {
      id: randomUUID(), role: 'assistant', at: eventTime(), status,
      content: status === 'cancelled' ? '本轮已取消' : scenarioFor(mode).failurePlaceholder,
      ...(error ? { error } : {}),
    };
    run.turns!.push(placeholder);
    emit({ type: 'turn', turn: placeholder });
  };
  let pendingText = '';
  const flushText = () => {
    if (!pendingText) return;
    emit({ type: 'text', text: excerpt(pendingText, 2048) });
    pendingText = '';
  };
  const onText = (text: string) => {
    pendingText += text;
    if (pendingText.includes('\n')) flushText();
  };
  log('info', 'diagnose.turn.start', { runId: run.id, engine: agent.engine, mode, followup: isFollowup });
  try {
    const result = await agent.run({
      prompt,
      collect: async raw => {
      signal.throwIfAborted();
      const parsed = toolInput.safeParse(raw);
      if (!parsed.success) {
        const rawResourceId = typeof (raw as { resourceId?: unknown })?.resourceId === 'string' ? (raw as { resourceId: string }).resourceId : undefined;
        const suffix = rawResourceId !== undefined ? ` (resourceId received: "${excerpt(rawResourceId, 120)}")` : '';
        const message = excerpt(parsed.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '), 1200) + suffix;
        const operation = typeof (raw as { operation?: unknown })?.operation === 'string' ? String((raw as { operation: string }).operation) : 'unknown';
        emit({ type: 'tool_error', operation, message });
        return `Invalid tool input: ${message}`;
      }
      let input = parsed.data;
      if (input.resourceId !== undefined) {
        const resolution = resolveResourceId(scopedProject, input.resourceId);
        if (!resolution.ok) {
          const message = excerpt(resolution.message, 1200);
          emit({ type: 'tool_error', operation: input.operation, resourceId: input.resourceId, message });
          return `Invalid resourceId for ${input.operation}: ${message}`;
        }
        input = { ...input, resourceId: resolution.id };
      }
      const callId = randomUUID();
      const argument = input.argument ? excerpt(input.argument, 300) : undefined;
      emit({ type: 'tool_start', callId, operation: input.operation, ...(input.resourceId ? { resourceId: input.resourceId } : {}), ...(argument ? { argument } : {}) });
      let value: unknown;
      try {
        switch (input.operation) {
          case 'inventory': value = { resources: inventory, repositories: await Promise.all(enabledRepositories.map(async repository => {
            const summary = { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), productionCommit: repositoryCommit(repository, environment) ?? null };
            try { return { ...summary, head: await repoHead(repository.path, signal) }; }
            catch (error) {
              signal.throwIfAborted();
              return { ...summary, head: null, error: excerpt(error instanceof Error ? error.message : String(error), 500) };
            }
          })) }; break;
          case 'repo_list':
          case 'repo_read':
          case 'repo_search':
          case 'repo_diff':
          case 'repo_log':
          case 'repo_show':
          case 'repo_blame':
          case 'repo_symbols':
          case 'repo_trace':
          case 'repo_architecture': value = await repoCollector.collect(scopedProject, input, secrets, signal, environment); break;
          default: value = await collectRemote(scopedProject, input, secrets, signal);
        }
      } catch (error) {
        signal.throwIfAborted();
        const message = excerpt(error instanceof Error ? error.message : String(error), 1500);
        log('warn', 'collect.failed', { runId: run.id, operation: input.operation, message });
        emit({ type: 'tool_error', callId, operation: input.operation, ...(input.resourceId ? { resourceId: input.resourceId } : {}), message });
        return `Collection failed for ${input.operation}: ${message}`;
      }
      signal.throwIfAborted();
      const evidence: Evidence = { id: randomUUID(), at: eventTime(), operation: input.operation, resourceId: input.resourceId, excerpt: excerpt(value) };
      evidenceIds.add(evidence.id);
      emit({ type: 'evidence', callId, evidence });
      return JSON.stringify(evidence);
      },
      signal,
      cwd: enabledRepositories[0]?.path ?? process.cwd(),
      ...(skillCatalog.length ? {
        skill: async (call: SkillCall) => {
          signal.throwIfAborted();
          if (call.type === 'load') {
            log('info', 'diagnose.skill.load', { runId: run.id, skill: call.skill });
            return loadSkillInstructions(skillCatalog, call.skill);
          }
          const callId = randomUUID();
          const params = call.params && Object.keys(call.params).length ? excerpt(JSON.stringify(call.params), 300) : undefined;
          emit({ type: 'skill_start', callId, skill: call.skill, capability: call.capability, ...(params ? { params } : {}) });
          try {
            const value = await callSkillHttp(skillCatalog, call, secrets, signal);
            const evidence: Evidence = { id: randomUUID(), at: eventTime(), operation: 'skill', skill: call.skill, capability: call.capability, excerpt: excerpt(value) };
            evidenceIds.add(evidence.id);
            emit({ type: 'evidence', callId, evidence });
            return JSON.stringify(evidence);
          } catch (error) {
            signal.throwIfAborted();
            const message = excerpt(error instanceof Error ? error.message : String(error), 1500);
            emit({ type: 'tool_error', callId, operation: 'skill', message });
            return `Skill call failed for ${call.skill}: ${message}`;
          }
        },
      } : {}),
      context: { mode, systemPrompt: agentSystemPrompt(mode) },
      callbacks: {
        onText,
        onUsage: usage => emit({ type: 'usage', usage }),
        onDenied: denial => emit({
          type: 'permission_denied',
          toolName: excerpt(denial.toolName, 120),
          ...(denial.toolInput !== undefined ? { toolInput: excerpt(JSON.stringify(denial.toolInput), 600) } : {}),
          reason: excerpt(denial.reason, 1200),
        }),
      },
    });
    flushText();
    signal.throwIfAborted();
    if (result.length > 65_536) throw new Error('Report too large');
    const report = reportSchema.parse(sanitizeEvidenceIds(parseReportJson(result), evidenceIds));
    if (report.summary !== undefined) report.summary = excerpt(report.summary);
    for (const finding of report.findings) {
      finding.evidenceIds = finding.evidenceIds.filter(id => evidenceIds.has(id));
      if (!finding.evidenceIds.length) finding.confidence = 'low';
      if (finding.title !== undefined) finding.title = excerpt(finding.title);
      finding.cause = excerpt(finding.cause);
    }
    report.gaps = report.gaps.map(value => excerpt(value));
    report.nextSteps = report.nextSteps.map(value => excerpt(value));
    report.changeDrafts = report.changeDrafts.map(value => typeof value === 'string' ? excerpt(value) : {
      title: excerpt(value.title),
      target: excerpt(value.target),
      proposal: excerpt(value.proposal),
      impact: excerpt(value.impact),
      verification: excerpt(value.verification),
      rollback: excerpt(value.rollback),
    });
    emit({ type: 'report', report });
    markUserTurn('completed');
    const assistantTurn: ConversationTurn = { id: randomUUID(), role: 'assistant', content: turnSummary(report, mode), at: eventTime(), status: 'completed', report };
    run.turns!.push(assistantTurn);
    emit({ type: 'turn', turn: assistantTurn });
    log('info', 'diagnose.turn.complete', { runId: run.id, findings: report.findings.length });
    return 'completed';
  } catch (error) {
    if (signal.aborted) {
      log('info', 'diagnose.turn.cancelled', { runId: run.id });
      appendFailureTurn('cancelled');
      return 'cancelled';
    }
    const category = classifyDiagnosisError(error);
    const detail = error instanceof Error ? error.message : String(error);
    log('error', 'diagnose.turn.failed', { runId: run.id, category, detail });
    const fallback = scenarioFor(mode).failureFallback;
    emit({ type: 'error', message: detail ? excerpt(detail, 1500) : fallback, category });
    appendFailureTurn('failed', detail ? excerpt(detail, 1500) : fallback);
    return 'failed';
  }
}
