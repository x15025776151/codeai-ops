import { z } from 'zod';
import {
  DEFAULT_ENVIRONMENT,
  MEMORY_CATEGORIES,
  MEMORY_CONTENT_MAX,
  MEMORY_PROPOSAL_KINDS,
  MEMORY_REASON_MAX,
  MEMORY_TAG_MAX,
  MEMORY_TAGS_MAX,
  MEMORY_TITLE_MAX,
  RUN_MODES,
  assessMemoryFreshness,
  normalizeEnvironmentName,
  type DiagnosticEvent,
  type MemoryCategory,
  type MemoryConfidence,
  type MemoryProposalKind,
  type MemoryRecommendation,
  type Project,
  type ProjectMemory,
  type Run,
  type RunMode,
} from '../shared/contracts.js';
import { log } from './log.js';
import { lexicalJaccard } from './memory.js';
import { excerpt, redact } from './redaction.js';
import { parseReportJson } from './reportJson.js';
import { lastReport } from './skillDraft.js';

export type MemoryComplete = (system: string, user: string) => Promise<string>;

export type ExtractedMemoryOp = {
  action: MemoryProposalKind;
  targetMemoryId?: string;
  confidence: MemoryConfidence;
  category: MemoryCategory;
  title: string;
  content: string;
  environment?: string;
  modes?: RunMode[];
  resourceKinds?: string[];
  tags: string[];
  reason?: string;
};

const MAX_EXTRACTED_OPS = 4;
const MAX_EXISTING_IN_PROMPT = 40;
const MAX_RESOURCES_IN_DIGEST = 40;
const MAX_TOOL_CALLS_IN_DIGEST = 50;
const MAX_PITFALL_PAIRS = 8;
const DEDUP_JACCARD_THRESHOLD = 0.75;
const REPAIR_INPUT_MAX_CHARS = 12_000;

/** 对模型原始输出做容错解析（避免模型轻微超长或输出 null/多余字段导致整次提炼失败），后续统一经 sanitizeText 按契约上限安全裁剪。 */
const rawOpSchema = z.object({
  action: z.enum(MEMORY_PROPOSAL_KINDS),
  targetMemoryId: z.string().nullish(),
  confidence: z.string().nullish(),
  category: z.enum(MEMORY_CATEGORIES),
  title: z.string().nullish(),
  content: z.string().nullish(),
  environment: z.string().nullish(),
  modes: z.array(z.string()).nullish(),
  resourceKinds: z.array(z.string()).nullish(),
  tags: z.array(z.string()).nullish(),
  reason: z.string().nullish(),
});

const extractionOutputSchema = z.object({
  operations: z.array(rawOpSchema).default([]),
});

export function completedUserTurnCount(run: Run): number {
  const turns = run.turns ?? [];
  const counted = turns.filter(turn => turn.role === 'user' && (turn.status ?? 'completed') === 'completed').length;
  return counted > 0 ? counted : 1;
}

/** 确定性提炼建议（纯函数，零模型开销）：仅用于前端轻量提示，绝不自动调模型或自动写入。 */
export function recommendMemoryExtraction(
  run: Run,
  options: { isTestProject?: boolean } = {},
): MemoryRecommendation {
  const none = (reason?: string): MemoryRecommendation => ({ recommended: false, signals: [], reasons: reason ? [reason] : [] });
  if (run.status !== 'completed') return none('会话尚未完成');
  if (run.scenarioId || options.isTestProject) return none('评测/测试项目不参与经验记忆沉淀');
  const report = lastReport(run);
  if (!report) return none('没有完整的最终报告');

  const signals: string[] = [];
  const reasons: string[] = [];
  const turnCount = completedUserTurnCount(run);
  const evidenceEvents = run.events.filter((e): e is Extract<DiagnosticEvent, { type: 'evidence' }> => e.type === 'evidence');
  const evidenceIds = new Set(evidenceEvents.map(e => e.evidence.id));
  const toolErrors = run.events.filter((e): e is Extract<DiagnosticEvent, { type: 'tool_error' }> => e.type === 'tool_error');
  const toolStarts = run.events.filter((e): e is Extract<DiagnosticEvent, { type: 'tool_start' }> => e.type === 'tool_start');
  const injectedMemories = run.events.filter((e): e is Extract<DiagnosticEvent, { type: 'memory_injected' }> => e.type === 'memory_injected');

  if (toolErrors.length > 0 && evidenceEvents.some(e => e.seq > toolErrors[0].seq)) {
    signals.push(`error_recovery(${toolErrors.length})`);
    reasons.push(`出现 ${toolErrors.length} 次采集报错并成功恢复，适合沉淀避坑经验`);
  }
  if (injectedMemories.length > 0 && toolErrors.length > 0) {
    signals.push('injected_memory_friction');
    reasons.push('已参考历史记忆但仍发生采集报错，建议核验并刷新过时记忆');
  }
  if (turnCount >= 2) {
    signals.push(`multi_turn(${turnCount})`);
    reasons.push(`包含 ${turnCount} 轮追问交互，可能存在口径或路径纠偏`);
  }
  const groundedFindings = report.findings.filter(f => f.confidence !== 'low' && f.evidenceIds.some(id => evidenceIds.has(id)));
  const nonInventoryCalls = toolStarts.filter(e => !['inventory', 'skill_read', 'memory_read', 'evidence_read'].includes(e.operation));
  if (groundedFindings.length >= 1 && nonInventoryCalls.length >= 2) {
    signals.push(`grounded_path(${nonInventoryCalls.length}calls/${groundedFindings.length}findings)`);
    reasons.push(`多步采集得出 ${groundedFindings.length} 条带证据结论`);
  }

  return { recommended: signals.length > 0, signals, reasons };
}

/** 构造面向提炼模型的紧凑轨迹摘要，重点突出本轮注入的旧记忆、报错→恢复对与多轮用户纠偏。 */
export function buildExtractionDigest(run: Run, project: Pick<Project, 'name' | 'resources' | 'repositories' | 'memories'>): string {
  const resourceLabel = (resourceId?: string) => {
    if (!resourceId) return '';
    const found = project.resources.find(item => item.id === resourceId);
    return found ? `${found.kind}/${found.name}` : 'unknown-resource';
  };

  const userMessages = (run.turns ?? [])
    .filter(turn => turn.role === 'user' && (turn.status ?? 'completed') === 'completed')
    .map((turn, idx) => `${idx + 1}. ${excerpt(turn.content, 500)}`);

  const startsByCall = new Map<string, Extract<DiagnosticEvent, { type: 'tool_start' }>>();
  for (const event of run.events) {
    if (event.type === 'tool_start') startsByCall.set(event.callId, event);
  }

  const pitfallPairs: string[] = [];
  for (let i = 0; i < run.events.length && pitfallPairs.length < MAX_PITFALL_PAIRS; i++) {
    const event = run.events[i];
    if (event.type !== 'tool_error') continue;
    const start = event.callId ? startsByCall.get(event.callId) : undefined;
    const where = resourceLabel(event.resourceId ?? start?.resourceId);
    const failedArg = start?.argument ? ` arg=${excerpt(start.argument, 160)}` : '';
    const recovery = run.events.slice(i + 1).find(next => {
      if (next.type !== 'evidence') return false;
      const sameRes = event.resourceId && next.evidence.resourceId === event.resourceId;
      const sameOp = next.evidence.operation === event.operation;
      return sameRes || sameOp;
    });
    const recStart = recovery?.type === 'evidence' && recovery.callId ? startsByCall.get(recovery.callId) : undefined;
    const recText = recovery?.type === 'evidence'
      ? ` -> RECOVERED via ${recovery.evidence.operation}${recStart?.argument ? ` arg=${excerpt(recStart.argument, 160)}` : ''}`
      : ' -> (no direct recovery)';
    pitfallPairs.push(`- FAILED ${event.operation}${where ? ` @ ${where}` : ''}${failedArg}: ${excerpt(event.message, 220)}${recText}`);
  }

  const toolCalls = run.events
    .filter((e): e is Extract<DiagnosticEvent, { type: 'tool_start' }> => e.type === 'tool_start')
    .slice(-MAX_TOOL_CALLS_IN_DIGEST)
    .map((e, idx) => {
      const where = resourceLabel(e.resourceId);
      const arg = e.argument ? ` — ${excerpt(e.argument, 160)}` : '';
      return `${idx + 1}. ${e.operation}${where ? ` @ ${where}` : ''}${arg}`;
    });

  const report = lastReport(run);
  const compactReport = report ? {
    summary: excerpt(report.summary ?? '', 600),
    findings: report.findings.slice(0, 6).map(f => ({ title: f.title, confidence: f.confidence, cause: excerpt(f.cause, 350) })),
    gaps: report.gaps.slice(0, 5).map(g => excerpt(g, 200)),
  } : null;

  const env = normalizeEnvironmentName(run.environment ?? DEFAULT_ENVIRONMENT);
  const activeMemories = (project.memories ?? []).filter(item => item.status === 'active');
  const activeById = new Map(activeMemories.map(item => [item.id, item]));

  const injectedIds = new Set<string>();
  for (const event of run.events) {
    if (event.type === 'memory_injected') {
      for (const ref of event.memories) injectedIds.add(ref.id);
    }
  }
  const injectedMemories = [...injectedIds]
    .map(id => activeById.get(id))
    .filter((item): item is ProjectMemory => Boolean(item))
    .map(item => {
      const freshness = assessMemoryFreshness(item, project);
      return {
        id: item.id,
        category: item.category,
        title: item.title,
        content: item.content,
        freshness: freshness.level,
        verified: freshness.verifiedDate,
      };
    });

  const existingMemories = activeMemories
    .filter(item => !injectedIds.has(item.id) && (!item.environment || item.environment === '*' || normalizeEnvironmentName(item.environment) === env))
    .slice(0, MAX_EXISTING_IN_PROMPT)
    .map(item => ({
      id: item.id,
      category: item.category,
      title: item.title,
      content: item.content,
      ...(item.environment ? { env: item.environment } : {}),
      ...(item.modes?.length ? { modes: item.modes } : {}),
    }));

  const sortedResources = [...project.resources].sort((a, b) => {
    const aMatch = normalizeEnvironmentName(a.environment ?? DEFAULT_ENVIRONMENT) === env ? 0 : 1;
    const bMatch = normalizeEnvironmentName(b.environment ?? DEFAULT_ENVIRONMENT) === env ? 0 : 1;
    return aMatch - bMatch;
  });
  const resources = sortedResources
    .slice(0, MAX_RESOURCES_IN_DIGEST)
    .map(r => `${r.kind}/${r.name} (env=${r.environment ?? DEFAULT_ENVIRONMENT})`);
  const repos = project.repositories.map(r => r.name);

  return [
    `Project: ${JSON.stringify(project.name)}`,
    `Mode: ${run.mode ?? 'incident'}`,
    `Environment: ${env}`,
    `Configured repositories: ${JSON.stringify(repos)}`,
    `Configured resources: ${JSON.stringify(resources)}`,
    `Memories injected into THIS run (check if live evidence confirms an aging/stale item -> action="confirm", or contradicts/refines it -> action="update"|"supersede"):\n${JSON.stringify(injectedMemories)}`,
    `Existing active project memories (avoid duplicates; use action="update" or "supersede" with exact targetMemoryId when refining or correcting an existing item):\n${JSON.stringify(existingMemories)}`,
    `User messages across turns (initial question + any follow-up corrections/clarifications):\n${userMessages.join('\n') || `1. ${excerpt(run.symptom, 500)}`}`,
    `Tool error -> recovery pairs (highest signal for pitfall memories):\n${pitfallPairs.join('\n') || '(none)'}`,
    `Tool call trace (up to ${MAX_TOOL_CALLS_IN_DIGEST}):\n${toolCalls.join('\n') || '(none)'}`,
    `Final report summary & findings:\n${JSON.stringify(compactReport)}`,
  ].join('\n\n');
}

export function buildExtractionPrompt(run: Run, project: Pick<Project, 'name' | 'resources' | 'repositories' | 'memories'>): { system: string; user: string } {
  const system = [
    'You distill reusable, project-scoped long-term memory proposals from a completed read-only ops/analysis/data run for operator review so future sessions avoid the same pitfalls and stay up to date.',
    'Categories: "pitfall" (tool errors, wrong paths/SQL/flags and how to avoid/fix them), "shortcut" (fastest reliable way to inspect a target in this project), "fact" (stable project/schema/topology conventions discovered), "preference" (user-corrected metric definitions, filters, or reporting habits).',
    'Actions: "add" (brand-new reusable lesson), "update" (refine/correct an existing active memory by targetMemoryId), "supersede" (archive/replace an obsolete or contradicted memory by targetMemoryId; leave content empty to purely archive), "confirm" (re-verify an injected aging/stale memory proven still accurate by this run\'s live evidence, refreshing its verified timestamp).',
    'STRICT RULES:',
    `1. Return 0 to ${MAX_EXTRACTED_OPS} high-value atomic proposals only. Return {"operations":[]} if nothing is genuinely reusable or needs refreshing.`,
    '2. NEVER store one-off incident symptoms, specific timestamps, request/trace IDs, random pod suffixes, raw data rows, passwords, tokens, keys, or emails.',
    '3. Compare against injected & existing active memories: do NOT duplicate an existing memory. Prefer "update"/"supersede" when live evidence contradicts an existing memory, and use "confirm" only when an injected memory (especially aging/stale) was directly corroborated by this run.',
    '4. Use confidence="high" ONLY when directly proven by a tool error->recovery pair, explicit user correction, or strong corroborated evidence; otherwise use confidence="medium".',
    `5. Keep title <= ${MEMORY_TITLE_MAX} chars and content <= ${MEMORY_CONTENT_MAX} chars (1-3 concrete sentences, write in the same language as the user messages).`,
    '6. Set environment to "*" if project-wide, or the exact environment name if specific to one environment. Omit modes (or empty array) if applicable across all modes; otherwise pick from ["incident","general","data"]. Set resourceKinds to relevant kinds (e.g. ["mysql"], ["ssh","docker"], ["repo"]).',
    'Reply with one strictly valid raw JSON object only (no markdown code fences, no commentary outside JSON; properly escape all quotes and backslashes inside strings): {"operations":[{"action":"add|update|supersede|confirm","targetMemoryId":"optional-existing-id","confidence":"high|medium","category":"pitfall|shortcut|fact|preference","title":"...","content":"...","environment":"*|env","modes":["..."],"resourceKinds":["..."],"tags":["..."],"reason":"why this is reusable or why modifying/confirming existing memory"}]}.',
  ].join('\n');
  return { system, user: buildExtractionDigest(run, project) };
}

export function sanitizeMemoryText(value: string, maxLen: number): string {
  const cleaned = redact(value).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const head = cleaned.slice(0, maxLen);
  const boundary = Math.max(head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf('. '), head.lastIndexOf('; '));
  if (boundary >= Math.floor(maxLen * 0.65)) return head.slice(0, boundary + 1).trim();
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trim()}…`;
}

/** 解析、脱敏、校验 targetMemoryId 并去重，防止记忆污染与重复膨胀。 */
export function parseAndSanitizeExtractedOps(
  raw: string,
  existingMemories: readonly ProjectMemory[] = [],
  options: { maxOps?: number; allowedActions?: readonly MemoryProposalKind[] } = {},
): ExtractedMemoryOp[] {
  let parsedJson: unknown;
  try { parsedJson = parseReportJson(raw); }
  catch { throw new Error('模型未返回合法的 JSON 结构'); }
  const parsed = extractionOutputSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map(issue => `${issue.path.join('.') || 'operations'}: ${issue.message}`).join('; '));
  }

  const maxOps = options.maxOps ?? MAX_EXTRACTED_OPS;
  const allowedActions = options.allowedActions ? new Set(options.allowedActions) : undefined;
  const activeById = new Map(existingMemories.filter(item => item.status === 'active').map(item => [item.id, item]));
  const existingTexts = existingMemories
    .filter(item => item.status === 'active' || item.status === 'pending')
    .map(item => `${item.title} ${item.content}`);

  const results: ExtractedMemoryOp[] = [];
  const seenTargetIds = new Set<string>();
  const validModes = new Set<string>(RUN_MODES);

  for (const op of parsed.data.operations) {
    if (results.length >= maxOps) break;
    if (allowedActions && !allowedActions.has(op.action)) continue;

    const targetMemoryId = op.targetMemoryId?.trim() || undefined;
    const target = targetMemoryId ? activeById.get(targetMemoryId) : undefined;
    const needsTarget = op.action === 'update' || op.action === 'supersede' || op.action === 'confirm';
    if (needsTarget) {
      if (!targetMemoryId || !target) continue;
      if (seenTargetIds.has(targetMemoryId)) continue;
      seenTargetIds.add(targetMemoryId);
    }

    const title = sanitizeMemoryText(op.title ?? target?.title ?? '', MEMORY_TITLE_MAX);
    const content = sanitizeMemoryText(op.content ?? (op.action === 'confirm' ? target?.content ?? '' : ''), MEMORY_CONTENT_MAX);
    const reason = op.reason ? sanitizeMemoryText(op.reason, MEMORY_REASON_MAX) : undefined;
    const tags = [...new Set((op.tags ?? []).map(tag => sanitizeMemoryText(tag, MEMORY_TAG_MAX)).filter(Boolean))].slice(0, MEMORY_TAGS_MAX);
    const confidence: MemoryConfidence = op.confidence?.trim().toLowerCase() === 'high' ? 'high' : 'medium';

    if (!title) continue;
    if ((op.action === 'add' || op.action === 'update') && !content) continue;

    if (op.action === 'add') {
      const candidateText = `${title} ${content}`;
      const duplicated = existingTexts.some(text => lexicalJaccard(candidateText, text) >= DEDUP_JACCARD_THRESHOLD)
        || results.some(prev => prev.action === 'add' && lexicalJaccard(candidateText, `${prev.title} ${prev.content}`) >= DEDUP_JACCARD_THRESHOLD);
      if (duplicated) continue;
    }

    const env = op.environment?.trim();
    const environment = !env || env === '*' ? undefined : normalizeEnvironmentName(env.slice(0, 40));
    const rawModes = (op.modes ?? []).map(m => m.trim().toLowerCase());
    const modes = rawModes.includes('all') || rawModes.includes('*')
      ? undefined
      : [...new Set(rawModes.filter((m): m is RunMode => validModes.has(m)))];
    const resourceKinds = [...new Set((op.resourceKinds ?? []).map(k => k.trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 12);

    results.push({
      action: op.action,
      ...(needsTarget && targetMemoryId ? { targetMemoryId } : {}),
      confidence,
      category: op.category,
      title,
      content,
      ...(environment ? { environment } : {}),
      ...(modes?.length ? { modes } : {}),
      ...(resourceKinds.length ? { resourceKinds } : {}),
      tags,
      ...(reason ? { reason } : {}),
    });
  }
  return results;
}

/** 调用模型补全并解析经验操作列表；仅在首次解析/结构校验失败时做 1 次轻量 JSON 修复重试（网络/超时错误不重试）。 */
export async function completeAndParseMemoryOps(input: {
  complete: MemoryComplete;
  system: string;
  user: string;
  existingMemories: readonly ProjectMemory[];
  maxOps?: number;
  allowedActions?: readonly MemoryProposalKind[];
  logContext?: Record<string, unknown>;
}): Promise<ExtractedMemoryOp[]> {
  const raw = await input.complete(input.system, input.user);
  const parseOptions = {
    ...(input.maxOps !== undefined ? { maxOps: input.maxOps } : {}),
    ...(input.allowedActions ? { allowedActions: input.allowedActions } : {}),
  };
  try {
    return parseAndSanitizeExtractedOps(raw, input.existingMemories, parseOptions);
  } catch (firstError) {
    const firstReason = firstError instanceof Error ? firstError.message : String(firstError);
    log('warn', 'memory.llm.parse_failed', {
      ...input.logContext,
      reason: firstReason,
      rawLength: raw.length,
      rawPreview: excerpt(raw, 400),
    });
    const allowedList = (input.allowedActions ?? MEMORY_PROPOSAL_KINDS).join('|');
    const repairSystem = [
      'You are a strict JSON formatter. Convert or fix the provided draft into a SINGLE strictly valid JSON object matching:',
      `{"operations":[{"action":"${allowedList}","targetMemoryId":"optional-existing-id","confidence":"high|medium","category":"pitfall|shortcut|fact|preference","title":"...","content":"...","environment":"*|env","modes":["..."],"resourceKinds":["..."],"tags":["..."],"reason":"..."}]}`,
      'Rules: Output raw valid JSON ONLY (no markdown fences, no commentary). Properly escape all double quotes and backslashes inside string values. If the draft was truncated mid-item, keep only complete operations and close the JSON cleanly. If there are no valid operations, return {"operations":[]}.',
    ].join('\n');
    const repairUser = `Parse error: ${firstReason}\n\nRaw output to fix:\n${excerpt(raw, REPAIR_INPUT_MAX_CHARS)}`;
    try {
      const repaired = await input.complete(repairSystem, repairUser);
      return parseAndSanitizeExtractedOps(repaired, input.existingMemories, parseOptions);
    } catch (repairError) {
      const repairReason = repairError instanceof Error ? repairError.message : String(repairError);
      log('warn', 'memory.llm.repair_failed', {
        ...input.logContext,
        firstReason,
        repairReason,
        rawLength: raw.length,
      });
      throw new Error(`${firstReason}（自动修复重试后仍失败：${repairReason}）`);
    }
  }
}

export async function extractRunMemories(input: {
  complete: MemoryComplete;
  run: Run;
  project: Pick<Project, 'name' | 'resources' | 'repositories' | 'memories'>;
}): Promise<ExtractedMemoryOp[]> {
  const { system, user } = buildExtractionPrompt(input.run, input.project);
  return completeAndParseMemoryOps({
    complete: input.complete,
    system,
    user,
    existingMemories: input.project.memories ?? [],
    logContext: { kind: 'extract', runId: input.run.id },
  });
}
