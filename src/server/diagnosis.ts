import { randomUUID } from 'node:crypto';
import { type ConversationTurn, type Evidence, type ErrorCategory, type Project, type Report, type Run, type RunMode, type RunStatus, type DiagnosticEvent, DEFAULT_ENVIRONMENT, isRepositoryEnabled, isResourceEnabled, reportSchema, toolInput } from '../shared/contracts.js';
import { RUNTIME_PROVIDERS } from '../shared/runtime.js';
import { k8sReadActionNames } from '../shared/kubernetes.js';
import { dockerReadActionNames } from '../shared/docker.js';
import type { DiagnosticAgentPort } from './agent.js';
import { resolveResourceId } from './collectors/index.js';
import { repoCollector } from './collectors/repo.js';
import { collectRemote, type SecretStore } from './connectors.js';
import { buildConversationContext } from './conversationContext.js';
import { log } from './log.js';
import { excerpt } from './redaction.js';
import { agentSystemPrompt, buildPrompt } from './prompts.js';
import { parseReportJson } from './reportJson.js';
import { scanRepo } from './repository.js';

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
  return `本轮${mode === 'general' ? '分析' : '诊断'}完成：${report.findings.length} 项发现、${report.nextSteps.length} 个后续步骤`;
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

export async function diagnose(run: Run, project: Project, agent: DiagnosticAgentPort, secrets: SecretStore, signal: AbortSignal, emit: (event: EventFields) => void, userMessage = run.symptom, isFollowup = false): Promise<RunStatus> {
  const evidenceIds = new Set(run.events.filter((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence').map(event => event.evidence.id));
  const environment = run.environment ?? DEFAULT_ENVIRONMENT;
  const enabledRepositories = project.repositories.filter(isRepositoryEnabled);
  const scopedProject: Project = {
    ...project,
    repositories: enabledRepositories,
    resources: project.resources.filter(resource => (resource.environment ?? DEFAULT_ENVIRONMENT) === environment && isResourceEnabled(resource)),
  };
  const repositories = enabledRepositories.map(repository => ({
    id: repository.id, name: repository.name,
    ...(repository.description ? { description: repository.description } : {}),
    ...(repository.productionCommit ? { productionCommit: repository.productionCommit } : {}),
  }));
  const inventory = scopedProject.resources.map(resource => {
    const base = { id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT };
    if (resource.kind === 'docker') {
      const logFiles = resource.logFiles ?? [];
      return {
        ...base, transport: resource.transport,
        ...(resource.transport === 'socket' ? { socketPath: resource.socketPath } : { scheme: resource.scheme }),
        ...(resource.via ? { via: resource.via } : {}),
        containers: resource.containers, logFiles, execAvailable: logFiles.length > 0, actions: dockerReadActionNames(),
      };
    }
    const scoped = { ...base, host: resource.host, port: resource.port };
    if (resource.kind === 'ssh') return { ...scoped, logs: resource.logs, units: resource.units };
    if (resource.kind === 'runtime') {
      const hostPart = resource.host.includes(':') ? `[${resource.host}]` : resource.host;
      return {
        ...scoped, provider: resource.provider, scheme: resource.scheme, basePath: resource.basePath, auth: resource.auth,
        endpoint: `${resource.scheme}://${hostPart}:${resource.port}${resource.basePath}`,
        actions: RUNTIME_PROVIDERS[resource.provider].actions.map(action => action.name),
      };
    }
    if (resource.kind === 'kubernetes') {
      const api = resource.api ?? 'dashboard';
      const logFiles = resource.logFiles ?? [];
      return { ...scoped, api, scheme: resource.scheme, basePath: resource.basePath, namespace: resource.namespace, workloads: resource.workloads, logFiles, execAvailable: api === 'apiserver' && logFiles.length > 0, actions: k8sReadActionNames() };
    }
    if (resource.kind === 'redis') return { ...scoped, db: resource.db ?? 0 };
    return { ...scoped, database: resource.database };
  });
  const mode = run.mode ?? 'incident';
  if (!run.turns) restoreConversation(run);
  const context = buildConversationContext(run);
  const prompt = buildPrompt({
    mode, symptom: run.symptom, repositories, environment, userMessage, isFollowup,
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
      content: status === 'cancelled' ? '本轮已取消' : mode === 'general' ? '本轮分析失败' : '本轮诊断失败',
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
    const result = await agent.run(prompt, async raw => {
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
            const summary = { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), productionCommit: repository.productionCommit ?? null };
            try { return { ...summary, scan: await scanRepo(repository.path, signal) }; }
            catch (error) {
              signal.throwIfAborted();
              return { ...summary, scan: { error: excerpt(error instanceof Error ? error.message : String(error), 500) } };
            }
          })) }; break;
          case 'repo_list':
          case 'repo_read':
          case 'repo_search':
          case 'repo_diff':
          case 'repo_log':
          case 'repo_show':
          case 'repo_blame': value = await repoCollector.collect(scopedProject, input, secrets, signal); break;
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
    }, signal, enabledRepositories[0]?.path ?? process.cwd(), onText, { mode, systemPrompt: agentSystemPrompt(mode) }, usage => emit({ type: 'usage', usage }), denial => emit({
      type: 'permission_denied',
      toolName: excerpt(denial.toolName, 120),
      ...(denial.toolInput !== undefined ? { toolInput: excerpt(JSON.stringify(denial.toolInput), 600) } : {}),
      reason: excerpt(denial.reason, 1200),
    }));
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
    const fallback = mode === 'general' ? '分析失败。请检查引擎认证、网络及报告格式。' : '诊断失败。请检查引擎认证、网络及报告格式。';
    emit({ type: 'error', message: detail ? excerpt(detail, 1500) : fallback, category });
    appendFailureTurn('failed', detail ? excerpt(detail, 1500) : fallback);
    return 'failed';
  }
}
