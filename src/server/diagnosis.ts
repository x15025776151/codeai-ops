import { randomUUID } from 'node:crypto';
import { type ConversationTurn, type Evidence, type EvidenceOperation, type ErrorCategory, type Project, type Report, type Run, type RunMode, type RunStatus, type DiagnosticEvent, DEFAULT_ENVIRONMENT, analyzeInput, isRepositoryEnabled, isResourceEnabled, reportSchema, repositoryCommit, toolInput } from '../shared/contracts.js';
import type { DiagnosticAgentPort } from './agent.js';
import { applyAnalyze } from './analysis.js';
import { collectRepo, evidenceLimitFor, isRepoOperation, resolveResourceId, toolDescription, visibleResourcesForCollectors } from './collectors/index.js';
import { collectRemote, type SecretStore } from './connectors.js';
import { buildConversationContext } from './conversationContext.js';
import { dataCatalogPromptSection, readDataCatalog } from './dataCatalog.js';
import { evidenceForAgent, readEvidenceTable, sanitizeEvidenceIds } from './diagnosisEvidence.js';
import { log } from './log.js';

export { readEvidenceTable };
import { readProjectSkill, skillsPromptSection } from './skills.js';
import { buildMemoryPromptContext, readProjectMemory, touchMemoryHits } from './memory.js';
import { excerpt } from './redaction.js';
import { agentSystemPrompt, buildPrompt } from './prompts.js';
import { scenarioFor } from './scenarios.js';
import { parseReportJson } from './reportJson.js';
import { groundReport } from './grounding.js';
import { repoHead, repoLayout } from './repository.js';
import { existingWorktreeForCommit } from './repoWorktree.js';
import { inventoryEntry } from './resourceKinds/index.js';
import { withRunScope } from './runScope.js';
import { runReadOnlyScript } from './scriptTool.js';
import { boundTable, isResultTable, renderTableExcerpt } from './tableOps.js';

/** 把诊断异常归类给前端展示；只按错误文案与异常名判断，不依赖具体 SDK 类型。 */
export function classifyDiagnosisError(error: unknown): ErrorCategory {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'TimeoutError' || name === 'AbortError' || /\btimed? ?out\b|超时/i.test(message)) return 'timeout';
  if (/\b(401|403)\b|invalid api key|unauthori[sz]ed|forbidden|authentication/i.test(message)) return 'auth';
  if (/\b429\b|\b5\d\d\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|socket hang up|network|rate.?limit|too many requests|concurrency limit|overloaded/i.test(message)) return 'network';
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
    const byId = new Map<string, ConversationTurn>();
    for (const event of recorded) byId.set(event.turn.id, event.turn);
    run.turns = [...byId.values()];
    return;
  }
  run.turns = [{ id: randomUUID(), role: 'user', content: run.symptom, at: run.createdAt }];
  const lastReport = [...run.events].reverse().find(event => event.type === 'report');
  if (lastReport?.type === 'report') run.turns.push({ id: randomUUID(), role: 'assistant', content: turnSummary(lastReport.report, run.mode ?? 'incident'), at: lastReport.at, report: lastReport.report });
}

/** assistant 轮次的正文摘要：按场景配置仅拼接非零项，避免在无后续步骤/草案时产生冗余计数。 */
function turnSummary(report: Report, mode: RunMode): string {
  const scenario = scenarioFor(mode);
  const parts = [`${report.findings.length} ${scenario.summaryLabels.findings}`];
  if (scenario.summaryLabels.drafts && report.changeDrafts.length > 0) {
    parts.push(`${report.changeDrafts.length} ${scenario.summaryLabels.drafts}`);
  }
  if (scenario.summaryLabels.nextSteps && report.nextSteps.length > 0) {
    parts.push(`${report.nextSteps.length} ${scenario.summaryLabels.nextSteps}`);
  }
  return `本轮${scenario.turnLabel}完成 · ${parts.join(' · ')}`;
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
  const repositories = enabledRepositories.map(repository => {
    const productionCommit = repositoryCommit(repository, environment);
    return { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), ...(productionCommit ? { productionCommit } : {}) };
  });
  const mode = run.mode ?? 'incident';
  const scenario = scenarioFor(mode);
  const inventory = visibleResourcesForCollectors(scopedProject.resources, scenario.collectorIds).map(inventoryEntry);
  if (!run.turns) restoreConversation(run);
  const context = buildConversationContext(run);
  // 历史或证据被预算裁剪时告知前端，避免用户误以为 Agent 仍掌握完整上下文
  if (isFollowup && (context.truncated.turns > 0 || context.truncated.evidence > 0)) {
    emit({ type: 'context_truncated', turns: context.truncated.turns, evidence: context.truncated.evidence });
  }
  const collectInventorySnapshot = async () => ({
    resources: inventory,
    repositories: await Promise.all(enabledRepositories.map(async repository => {
      const commit = repositoryCommit(repository, environment);
      const summary = { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), productionCommit: commit ?? null };
      // 按环境生产 commit 对齐 worktree：layout 在已有 worktree 时读对应提交目录。
      const layoutRoot = commit ? (await existingWorktreeForCommit(repository.path, commit, signal).catch(() => undefined)) ?? repository.path : repository.path;
      const layout = await repoLayout(layoutRoot, signal).catch(() => ({ top: [] as string[], truncated: false }));
      try { return { ...summary, head: await repoHead(repository.path, signal), layout }; }
      catch (error) {
        signal.throwIfAborted();
        return { ...summary, head: null, error: excerpt(error instanceof Error ? error.message : String(error), 500), layout };
      }
    })),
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
  /** 证据分阶：ResultTable → excerpt（给模型，按采集器预算）+ 完整 table（留宿主，≤256KB）；纯字符串保持原样。先脱敏后裁剪。 */
  const registerEvidence = (operation: EvidenceOperation, resourceId: string | undefined, value: unknown, callId?: string): Evidence => {
    const limit = evidenceLimitFor(operation) ?? 8192;
    const table = isResultTable(value) ? boundTable(value) : undefined;
    const evidence: Evidence = {
      id: randomUUID(), at: eventTime(), operation, resourceId,
      excerpt: table ? renderTableExcerpt(table, limit) : excerpt(value, limit),
      ...(table ? { table } : {}),
    };
    evidenceIds.add(evidence.id);
    emit({ type: 'evidence', ...(callId ? { callId } : {}), evidence });
    return evidence;
  };
  /** ops_analyze 回调：对本轮已有结果表做纯函数变换，结果登记为 operation=analyze 的新证据（resourceId 继承源证据）。 */
  const analyzeEvidence = async (raw: unknown): Promise<string> => {
    signal.throwIfAborted();
    const parsed = analyzeInput.safeParse(raw);
    if (!parsed.success) {
      const message = excerpt(parsed.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '), 1200);
      emit({ type: 'tool_error', operation: 'analyze', message });
      return `Invalid analyze input: ${message}`;
    }
    const source = run.events.find((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence' && event.evidence.id === parsed.data.evidenceId)?.evidence;
    const callId = randomUUID();
    emit({ type: 'tool_start', callId, operation: 'analyze', ...(source?.resourceId ? { resourceId: source.resourceId } : {}), argument: excerpt(`${parsed.data.action} ${parsed.data.evidenceId}`, 300) });
    try {
      if (!source) throw new Error(`本会话中没有 id 为 ${parsed.data.evidenceId} 的证据；请使用此前 collect 或 analyze 结果里的 evidence id`);
      if (!source.table) throw new Error(`证据 ${parsed.data.evidenceId}（${source.operation}）没有结构化结果表，无法分析；请先通过 sql_query / grafana_query 等产生结果表`);
      const table = applyAnalyze(source.table, parsed.data);
      return JSON.stringify(evidenceForAgent(registerEvidence('analyze', source.resourceId, table, callId)));
    } catch (error) {
      signal.throwIfAborted();
      const message = excerpt(error instanceof Error ? error.message : String(error), 1500);
      log('warn', 'analyze.failed', { runId: run.id, action: parsed.data.action, message });
      emit({ type: 'tool_error', callId, operation: 'analyze', ...(source?.resourceId ? { resourceId: source.resourceId } : {}), message });
      return `Analysis failed: ${message}`;
    }
  };
  return withRunScope(signal, async () => {
  try {
    const initialInventory = isFollowup ? undefined : excerpt(await collectInventorySnapshot(), 8192);
    const memoryContext = buildMemoryPromptContext(scopedProject, { mode, environment, query: isFollowup ? `${run.symptom}\n${userMessage}` : run.symptom });
    if (memoryContext.injected.length) { emit({ type: 'memory_injected', memories: memoryContext.injected }); touchMemoryHits(project, memoryContext.injected.map(item => item.id)); }
    const prompt = buildPrompt({
      mode, symptom: run.symptom, repositories, environment, projectKnowledge: scopedProject.knowledge ?? '',
      projectMemories: memoryContext.promptSection,
      dataCatalog: dataCatalogPromptSection(scopedProject, scenario.includeDataCatalog),
      skillsCatalog: skillsPromptSection(project, { mode, resources: scopedProject.resources }), userMessage, isFollowup,
      history: context.history, lastReport: context.lastReport, previousEvidence: context.previousEvidence, tables: context.tables, initialInventory,
    });
    const collectEvidence = async (raw: unknown): Promise<string> => {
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
      const runLocalRead = (op: 'skill_read' | 'data_catalog_read' | 'memory_read', arg: string | undefined, read: () => string) => {
        const callId = randomUUID();
        emit({ type: 'tool_start', callId, operation: op, ...(arg ? { argument: excerpt(arg, 300) } : {}) });
        try {
          const body = read();
          emit({ type: 'tool_done', callId });
          return body;
        } catch (error) {
          signal.throwIfAborted();
          const message = excerpt(error instanceof Error ? error.message : String(error), 1200);
          emit({ type: 'tool_error', callId, operation: op, message });
          return message;
        }
      };
      if (input.operation === 'skill_read') return runLocalRead('skill_read', input.skillId, () => readProjectSkill(project, input.skillId));
      if (input.operation === 'data_catalog_read') return runLocalRead('data_catalog_read', input.argument, () => readDataCatalog(project, input.argument));
      if (input.operation === 'memory_read') return runLocalRead('memory_read', input.memoryId ?? input.argument, () => readProjectMemory(project, input.memoryId ?? input.argument, { mode, environment, resources: scopedProject.resources, onHit: ids => touchMemoryHits(project, ids) }));
      // evidence_read 是宿主本地只读分页：直接返回分页结果，不重复登记带 table 的新证据。
      if (input.operation === 'evidence_read') {
        const callId = randomUUID();
        const argument = input.evidenceId ? excerpt(input.evidenceId, 300) : undefined;
        emit({ type: 'tool_start', callId, operation: 'evidence_read', ...(argument ? { argument } : {}) });
        try {
          const page = readEvidenceTable(run, input);
          emit({ type: 'tool_done', callId });
          return JSON.stringify({ operation: 'evidence_read', evidenceId: input.evidenceId, table: page });
        } catch (error) {
          signal.throwIfAborted();
          const message = excerpt(error instanceof Error ? error.message : String(error), 1500);
          log('warn', 'collect.failed', { runId: run.id, operation: 'evidence_read', message });
          emit({ type: 'tool_error', callId, operation: 'evidence_read', message });
          return `Collection failed for evidence_read: ${message}`;
        }
      }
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
      const rawArg = input.argument ?? (input.chunked ? `${input.chunked.chunkMode} [${input.chunked.rangeStart}, ${input.chunked.rangeEnd}) step=${input.chunked.initialStep}` : undefined);
      const argument = rawArg ? excerpt(rawArg, 300) : undefined;
      emit({ type: 'tool_start', callId, operation: input.operation, ...(input.resourceId ? { resourceId: input.resourceId } : {}), ...(argument ? { argument } : {}) });
      let value: unknown;
      try {
        switch (input.operation) {
          case 'inventory': value = await collectInventorySnapshot(); break;
          default: value = isRepoOperation(input.operation)
            ? await collectRepo(scopedProject, input, secrets, signal, environment)
            : await collectRemote(scopedProject, input, secrets, signal);
        }
      } catch (error) {
        signal.throwIfAborted();
        const message = excerpt(error instanceof Error ? error.message : String(error), 1500);
        log('warn', 'collect.failed', { runId: run.id, operation: input.operation, message });
        emit({ type: 'tool_error', callId, operation: input.operation, ...(input.resourceId ? { resourceId: input.resourceId } : {}), message });
        return `Collection failed for ${input.operation}: ${message}`;
      }
      signal.throwIfAborted();
      const evidence = registerEvidence(input.operation, input.resourceId, value, callId);
      return JSON.stringify(evidenceForAgent(evidence));
    };
    const runScript = async (raw: unknown): Promise<string> => {
      const callId = randomUUID();
      const purpose = typeof (raw as { purpose?: unknown })?.purpose === 'string' ? excerpt((raw as { purpose: string }).purpose, 200) : undefined;
      emit({ type: 'tool_start', callId, operation: 'script', ...(purpose ? { argument: purpose } : {}) });
      const outcome = await runReadOnlyScript(raw, { collect: collectEvidence, analyze: analyzeEvidence, signal });
      if (outcome.ok) emit({ type: 'tool_done', callId });
      else emit({ type: 'tool_error', callId, operation: 'script', message: excerpt(outcome.output, 1500) });
      return outcome.output;
    };
    const result = await agent.run({
      prompt,
      analyze: analyzeEvidence,
      script: runScript,
      collect: collectEvidence,
      signal,
      cwd: enabledRepositories[0]?.path ?? process.cwd(),
      context: { mode, systemPrompt: agentSystemPrompt(mode, scopedProject.resources), toolDescription: toolDescription(scopedProject.resources, scenario.collectorIds) },
      callbacks: {
        onText,
        onUsage: usage => emit({ type: 'usage', usage }),
        onDenied: denial => emit({
          type: 'permission_denied',
          toolName: excerpt(denial.toolName, 120),
          ...(denial.toolInput !== undefined ? { toolInput: excerpt(JSON.stringify(denial.toolInput), 600) } : {}),
          reason: excerpt(denial.reason, 1200),
        }),
        onModelRetry: info => emit({ type: 'model_retry', attempt: info.attempt, maxRetries: info.maxRetries, error: excerpt(info.error, 300) }),
      },
    });
    flushText();
    signal.throwIfAborted();
    if (result.length > 65_536) throw new Error('Report too large');
    const parsed = reportSchema.parse(sanitizeEvidenceIds(parseReportJson(result), evidenceIds));
    const grounded = groundReport(parsed, evidenceIds);
    if (grounded.issues.length) {
      log('info', 'diagnose.grounding', { runId: run.id, issues: grounded.issues.length, codes: grounded.issues.map(issue => issue.code) });
    }
    const report = grounded.report;
    if (report.summary !== undefined) report.summary = excerpt(report.summary);
    for (const finding of report.findings) {
      if (finding.title !== undefined) finding.title = excerpt(finding.title);
      finding.cause = excerpt(finding.cause);
    }
    report.gaps = report.gaps.map(value => excerpt(value));
    report.nextSteps = report.nextSteps.map(value => excerpt(value));
    report.changeDrafts = report.changeDrafts.map(value => typeof value === 'string' ? excerpt(value) : {
      ...(value.kind ? { kind: value.kind } : {}),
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
  });
}
