import { randomUUID } from 'node:crypto';
import { type ConversationTurn, type Evidence, type EvidenceOperation, type ErrorCategory, type Project, type Report, type ResultTable, type Run, type RunMode, type RunStatus, type DiagnosticEvent, DEFAULT_ENVIRONMENT, analyzeInput, isRepositoryEnabled, isResourceEnabled, reportSchema, repositoryCommit, toolInput, type ToolInput } from '../shared/contracts.js';
import type { DiagnosticAgentPort } from './agent.js';
import { applyAnalyze } from './analysis.js';
import { evidenceLimitFor, resolveResourceId } from './collectors/index.js';
import { repoCollector } from './collectors/repo.js';
import { collectRemote, type SecretStore } from './connectors.js';
import { buildConversationContext } from './conversationContext.js';
import { log } from './log.js';
import { readProjectSkill, skillsPromptSection } from './skills.js';
import { excerpt } from './redaction.js';
import { agentSystemPrompt, buildPrompt } from './prompts.js';
import { scenarioFor } from './scenarios.js';
import { parseReportJson } from './reportJson.js';
import { groundReport } from './grounding.js';
import { repoHead, repoLayout } from './repository.js';
import { cbmStatus } from './codebaseMemory.js';
import { inventoryEntry } from './resourceKinds/index.js';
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

const EVIDENCE_READ_PAGE = 200;

/** evidence_read：按 id 在本轮证据中取完整结果表的分页视图（固定 200 行/页，可选列），只读不登记新来源。 */
export function readEvidenceTable(run: Run, input: ToolInput): ResultTable {
  const evidenceId = input.evidenceId;
  if (!evidenceId) throw new Error('evidence_read 需要提供 evidenceId（来自此前 collect 或 analyze 结果中的 evidence id）');
  const found = run.events.find((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence' && event.evidence.id === evidenceId)?.evidence;
  if (!found) throw new Error(`本会话中没有 id 为 ${evidenceId} 的证据；请使用此前 collect 或 analyze 结果里的 evidence id`);
  const source = found.table;
  if (!source) throw new Error(`证据 ${evidenceId}（${found.operation}）没有结构化结果表（旧版本或非表格采集），无法 evidence_read`);
  const selected = input.columns;
  const missing = selected?.filter((name: string) => !source.columns.some(column => column.name === name)) ?? [];
  if (missing.length) throw new Error(`列 ${missing.join(', ')} 不存在；可用列：${source.columns.map(column => column.name).join(', ')}`);
  const wanted = selected?.length ? source.columns.map((column, index) => ({ column, index })).filter(({ column }) => selected.includes(column.name)) : source.columns.map((column, index) => ({ column, index }));
  if (!wanted.length) throw new Error(`columns 与结果表的列都不匹配；可用列：${source.columns.map(column => column.name).join(', ')}`);
  const offset = input.offset ?? 0;
  const page = source.rows.slice(offset, offset + EVIDENCE_READ_PAGE);
  return {
    columns: wanted.map(({ column }) => column),
    rows: page.map(row => wanted.map(({ index }) => row[index] ?? null)),
    truncated: offset + page.length < source.rows.length || source.truncated,
    note: `rows ${offset}-${offset + page.length} of ${source.rows.length}${source.truncated ? ' (source already truncated)' : ''}`,
  };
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
  const repositories = enabledRepositories.map(repository => {
    const productionCommit = repositoryCommit(repository, environment);
    return { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), ...(productionCommit ? { productionCommit } : {}) };
  });
  const inventory = scopedProject.resources.map(inventoryEntry);
  const mode = run.mode ?? 'incident';
  if (!run.turns) restoreConversation(run);
  const context = buildConversationContext(run);
  // 历史或证据被预算裁剪时告知前端，避免用户误以为 Agent 仍掌握完整上下文
  if (isFollowup && (context.truncated.turns > 0 || context.truncated.evidence > 0)) {
    emit({ type: 'context_truncated', turns: context.truncated.turns, evidence: context.truncated.evidence });
  }
  const prompt = buildPrompt({
    mode, symptom: run.symptom, repositories, environment, projectKnowledge: scopedProject.knowledge ?? '', skillsCatalog: skillsPromptSection(project), userMessage, isFollowup,
    history: context.history, lastReport: context.lastReport, previousEvidence: context.previousEvidence, tables: context.tables,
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
      return JSON.stringify(registerEvidence('analyze', source.resourceId, table, callId));
    } catch (error) {
      signal.throwIfAborted();
      const message = excerpt(error instanceof Error ? error.message : String(error), 1500);
      log('warn', 'analyze.failed', { runId: run.id, action: parsed.data.action, message });
      emit({ type: 'tool_error', callId, operation: 'analyze', ...(source?.resourceId ? { resourceId: source.resourceId } : {}), message });
      return `Analysis failed: ${message}`;
    }
  };
  try {
    const result = await agent.run({
      prompt,
      analyze: analyzeEvidence,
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
      // skill_read 是宿主本地只读操作：返回手册正文指引，不登记证据，不需要 resourceId。
      if (input.operation === 'skill_read') {
        const callId = randomUUID();
        const argument = input.skillId ? excerpt(input.skillId, 300) : undefined;
        emit({ type: 'tool_start', callId, operation: 'skill_read', ...(argument ? { argument } : {}) });
        try {
          const body = readProjectSkill(project, input.skillId);
          emit({ type: 'tool_done', callId });
          return body;
        } catch (error) {
          signal.throwIfAborted();
          const message = excerpt(error instanceof Error ? error.message : String(error), 1200);
          emit({ type: 'tool_error', callId, operation: 'skill_read', message });
          return message;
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
      const argument = input.argument ? excerpt(input.argument, 300) : undefined;
      emit({ type: 'tool_start', callId, operation: input.operation, ...(input.resourceId ? { resourceId: input.resourceId } : {}), ...(argument ? { argument } : {}) });
      let value: unknown;
      try {
        switch (input.operation) {
          case 'inventory': value = { resources: inventory, repositories: await Promise.all(enabledRepositories.map(async repository => {
            const summary = { id: repository.id, name: repository.name, ...(repository.description ? { description: repository.description } : {}), productionCommit: repositoryCommit(repository, environment) ?? null };
            // 仓库地图：首轮即给顶层布局与 CBM 可用性，避免模型从逐层 repo_list 起步。探测失败按空布局/未索引处理。
            const [layout, cbm] = await Promise.all([
              repoLayout(repository.path, signal).catch(() => ({ top: [] as string[], truncated: false })),
              cbmStatus(repository.path, signal).catch(() => ({ available: false, indexed: false })),
            ]);
            const cbmInfo = { indexed: cbm.indexed, ...(cbm.indexed ? { hint: 'CBM index available: prefer repo_architecture (aspect=structure, optional argument directory prefix) / repo_symbols / repo_trace over manual browsing.' } : {}) };
            try { return { ...summary, head: await repoHead(repository.path, signal), layout, cbm: cbmInfo }; }
            catch (error) {
              signal.throwIfAborted();
              return { ...summary, head: null, error: excerpt(error instanceof Error ? error.message : String(error), 500), layout, cbm: cbmInfo };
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
          case 'evidence_read': value = readEvidenceTable(run, input); break;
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
      const evidence = registerEvidence(input.operation, input.resourceId, value, callId);
      return JSON.stringify(evidence);
      },
      signal,
      cwd: enabledRepositories[0]?.path ?? process.cwd(),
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
