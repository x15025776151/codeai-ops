import { randomUUID } from 'node:crypto';
import {
  MEMORY_CONTENT_MAX,
  MEMORY_TAG_MAX,
  MEMORY_TAGS_MAX,
  MEMORY_TITLE_MAX,
  PENDING_MEMORIES_MAX,
  PROJECT_MEMORIES_MAX,
  captureRepoCommitSnapshot,
  normalizeEnvironmentName,
  type ApprovedMemoryRecord,
  type DiagnosticEvent,
  type MemoryApproveInput,
  type Project,
  type ProjectMemory,
  type ProjectMemoryInput,
  type ProjectMemoryPatchInput,
  type Run,
  type RunMemoryExtractionView,
} from '../shared/contracts.js';
import { auditProjectMemories } from './memoryAudit.js';
import {
  completedUserTurnCount,
  extractRunMemories,
  recommendMemoryExtraction,
  type ExtractedMemoryOp,
  type MemoryComplete,
} from './memoryExtractor.js';
import type { createProjectLock } from './projectLock.js';
import { DomainError } from './projectService.js';
import { redact } from './redaction.js';
import { lastReport } from './skillDraft.js';

export interface MemoryServiceDeps {
  projectLock: ReturnType<typeof createProjectLock>;
  persist: () => Promise<void>;
  runs?: Map<string, Run>;
}

export interface MemoryLlmDeps extends MemoryServiceDeps {
  complete: MemoryComplete;
  isTestProject: (projectId: string) => boolean;
}

function cleanText(value: string, max: number): string {
  const cleaned = redact(value).trim();
  return cleaned.length > max ? cleaned.slice(0, max).trim() : cleaned;
}

function cleanTags(tags?: readonly string[]): string[] {
  if (!tags?.length) return [];
  return [...new Set(tags.map(tag => cleanText(tag, MEMORY_TAG_MAX)).filter(Boolean))].slice(0, MEMORY_TAGS_MAX);
}

function normalizeScopeEnv(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '*') return undefined;
  return normalizeEnvironmentName(trimmed);
}

function validResourceIds(project: Pick<Project, 'resources'>, ids?: readonly string[]): string[] | undefined {
  if (!ids?.length) return undefined;
  const existing = new Set(project.resources.map(r => r.id));
  const kept = [...new Set(ids.filter(id => existing.has(id)))].slice(0, 20);
  return kept.length ? kept : undefined;
}

function inferRunResourceIds(run: Run, project: Pick<Project, 'resources'>, resourceKinds?: readonly string[]): string[] | undefined {
  const usedIds = new Set<string>();
  for (const event of run.events) {
    if ((event.type === 'tool_start' || event.type === 'tool_error') && event.resourceId) usedIds.add(event.resourceId);
    if (event.type === 'evidence' && event.evidence.resourceId) usedIds.add(event.evidence.resourceId);
  }
  const kindFilter = resourceKinds?.length ? new Set(resourceKinds.map(k => k.toLowerCase())) : undefined;
  const matched = project.resources
    .filter(r => usedIds.has(r.id) && (!kindFilter || kindFilter.has(r.kind.toLowerCase())))
    .map(r => r.id);
  return matched.length ? matched.slice(0, 20) : undefined;
}

/** 容量治理：active+archived 不超过 PROJECT_MEMORIES_MAX，pending 不超过 PENDING_MEMORIES_MAX。 */
export function enforceMemoryCapacity(list: ProjectMemory[]): ProjectMemory[] {
  const pending = list.filter(item => item.status === 'pending');
  const stored = list.filter(item => item.status !== 'pending');

  const trimmedPending = pending.length > PENDING_MEMORIES_MAX
    ? [...pending].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, PENDING_MEMORIES_MAX)
    : pending;

  let trimmedStored = stored;
  if (stored.length > PROJECT_MEMORIES_MAX) {
    const rankKeep = (item: ProjectMemory) => {
      if (item.status === 'archived') return -1_000_000 + Date.parse(item.updatedAt) / 1e8;
      const pinBonus = item.pinned ? 1_000_000 : 0;
      const hitBonus = (item.hitCount ?? 0) * 100;
      const refTime = Date.parse(item.verifiedAt ?? item.lastUsedAt ?? item.updatedAt) / 1e8;
      return pinBonus + hitBonus + refTime;
    };
    trimmedStored = [...stored].sort((a, b) => rankKeep(b) - rankKeep(a)).slice(0, PROJECT_MEMORIES_MAX);
  }
  return [...trimmedStored, ...trimmedPending];
}

function assignMemories(project: Project, list: ProjectMemory[]) {
  if (list.length) project.memories = enforceMemoryCapacity(list);
  else delete project.memories;
}

export async function createProjectMemory(deps: MemoryServiceDeps, project: Project, input: ProjectMemoryInput): Promise<ProjectMemory> {
  return deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : undefined;
    const now = new Date().toISOString();
    const env = normalizeScopeEnv(input.environment);
    const title = cleanText(input.title, MEMORY_TITLE_MAX);
    const content = cleanText(input.content, MEMORY_CONTENT_MAX);
    if (!title || !content) throw new DomainError(400, '记忆标题和内容不能为空');
    const sourceResourceIds = validResourceIds(project, input.sourceResourceIds);
    const sourceRepoCommits = captureRepoCommitSnapshot(project, env);
    const memory: ProjectMemory = {
      id: randomUUID(),
      category: input.category,
      title,
      content,
      status: 'active',
      source: 'manual',
      reviewed: true,
      pinned: input.pinned ?? false,
      ...(env ? { environment: env } : {}),
      ...(input.modes?.length ? { modes: [...new Set(input.modes)] } : {}),
      ...(input.resourceKinds?.length ? { resourceKinds: [...new Set(input.resourceKinds)] } : {}),
      ...(sourceResourceIds ? { sourceResourceIds } : {}),
      ...(sourceRepoCommits ? { sourceRepoCommits } : {}),
      tags: cleanTags(input.tags),
      hitCount: 0,
      createdAt: now,
      updatedAt: now,
      verifiedAt: now,
    };
    assignMemories(project, [...(previous ?? []), memory]);
    try { await deps.persist(); } catch (error) {
      if (previous) project.memories = previous; else delete project.memories;
      throw error;
    }
    return memory;
  });
}

export async function updateProjectMemory(deps: MemoryServiceDeps, project: Project, memoryId: string, patch: ProjectMemoryPatchInput): Promise<ProjectMemory> {
  return deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : [];
    const current = previous.find(item => item.id === memoryId);
    if (!current) throw new DomainError(404, 'Memory not found');
    const now = new Date().toISOString();
    const next: ProjectMemory = { ...current, updatedAt: now };
    if (patch.category !== undefined) next.category = patch.category;
    if (patch.title !== undefined) {
      const title = cleanText(patch.title, MEMORY_TITLE_MAX);
      if (!title) throw new DomainError(400, '记忆标题不能为空');
      next.title = title;
    }
    if (patch.content !== undefined) {
      const content = cleanText(patch.content, MEMORY_CONTENT_MAX);
      if (!content) throw new DomainError(400, '记忆内容不能为空');
      next.content = content;
    }
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.pinned !== undefined) next.pinned = patch.pinned;
    if (patch.environment !== undefined) {
      const env = normalizeScopeEnv(patch.environment);
      if (env) next.environment = env; else delete next.environment;
    }
    if (patch.modes !== undefined) {
      if (patch.modes.length) next.modes = [...new Set(patch.modes)]; else delete next.modes;
    }
    if (patch.resourceKinds !== undefined) {
      if (patch.resourceKinds.length) next.resourceKinds = [...new Set(patch.resourceKinds)]; else delete next.resourceKinds;
    }
    if (patch.tags !== undefined) next.tags = cleanTags(patch.tags);

    const editedContent = patch.title !== undefined || patch.content !== undefined || patch.category !== undefined;
    if (patch.reviewed !== undefined) next.reviewed = patch.reviewed;
    else if (editedContent) next.reviewed = true;
    if (editedContent) {
      next.verifiedAt = now;
      const commits = captureRepoCommitSnapshot(project, next.environment);
      if (commits) next.sourceRepoCommits = commits; else delete next.sourceRepoCommits;
    }

    assignMemories(project, previous.map(item => item.id === next.id ? next : item));
    try { await deps.persist(); } catch (error) { project.memories = previous; throw error; }
    return next;
  });
}

/** 人工一键「确认仍有效」：刷新 verifiedAt、同步最新生产 commit 快照并清理已删除资源引用。 */
export async function verifyProjectMemory(deps: MemoryServiceDeps, project: Project, memoryId: string): Promise<ProjectMemory> {
  return deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : [];
    const current = previous.find(item => item.id === memoryId && item.status === 'active');
    if (!current) throw new DomainError(404, 'Active memory not found');
    const now = new Date().toISOString();
    const keptResources = validResourceIds(project, current.sourceResourceIds);
    const commits = captureRepoCommitSnapshot(project, current.environment);
    const next: ProjectMemory = {
      ...current,
      reviewed: true,
      verifiedAt: now,
      updatedAt: now,
    };
    if (keptResources) next.sourceResourceIds = keptResources; else delete next.sourceResourceIds;
    if (commits) next.sourceRepoCommits = commits; else delete next.sourceRepoCommits;

    assignMemories(project, previous.map(item => item.id === next.id ? next : item));
    try { await deps.persist(); } catch (error) { project.memories = previous; throw error; }
    return next;
  });
}

export async function deleteProjectMemory(deps: MemoryServiceDeps, project: Project, memoryId: string): Promise<void> {
  await deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : [];
    if (!previous.some(item => item.id === memoryId)) throw new DomainError(404, 'Memory not found');
    assignMemories(project, previous.filter(item => item.id !== memoryId));
    try { await deps.persist(); } catch (error) { project.memories = previous; throw error; }
  });
}

function applySingleProposal(
  list: ProjectMemory[],
  project: Pick<Project, 'resources' | 'repositories'>,
  proposal: ProjectMemory,
  overrides: MemoryApproveInput,
  now: string,
): { nextList: ProjectMemory[]; applied?: ProjectMemory; archivedId?: string } {
  const kind = proposal.proposalKind ?? 'add';
  const mergedTitle = overrides.title !== undefined ? cleanText(overrides.title, MEMORY_TITLE_MAX) : proposal.title;
  const mergedContent = overrides.content !== undefined ? cleanText(overrides.content, MEMORY_CONTENT_MAX) : proposal.content;
  const mergedCategory = overrides.category ?? proposal.category;
  const mergedPinned = overrides.pinned ?? proposal.pinned;
  const mergedEnv = overrides.environment !== undefined ? normalizeScopeEnv(overrides.environment) : proposal.environment;
  const mergedModes = overrides.modes !== undefined ? (overrides.modes.length ? [...new Set(overrides.modes)] : undefined) : proposal.modes;
  const mergedKinds = overrides.resourceKinds !== undefined ? (overrides.resourceKinds.length ? [...new Set(overrides.resourceKinds)] : undefined) : proposal.resourceKinds;
  const mergedTags = overrides.tags !== undefined ? cleanTags(overrides.tags) : proposal.tags;

  let nextList = list.filter(item => item.id !== proposal.id);
  let applied: ProjectMemory | undefined;
  let archivedId: string | undefined;

  const attachSnapshot = (mem: ProjectMemory) => {
    mem.verifiedAt = now;
    const commits = captureRepoCommitSnapshot(project, mem.environment);
    if (commits) mem.sourceRepoCommits = commits; else delete mem.sourceRepoCommits;
    const keptRes = validResourceIds(project, mem.sourceResourceIds);
    if (keptRes) mem.sourceResourceIds = keptRes; else delete mem.sourceResourceIds;
  };

  if (kind === 'confirm' && proposal.targetMemoryId) {
    const target = nextList.find(item => item.id === proposal.targetMemoryId);
    if (target) {
      const refreshed: ProjectMemory = { ...target, status: 'active', reviewed: true, updatedAt: now };
      attachSnapshot(refreshed);
      nextList = nextList.map(item => item.id === target.id ? refreshed : item);
      applied = refreshed;
    }
    return { nextList, ...(applied ? { applied } : {}) };
  }

  if (kind === 'update' && proposal.targetMemoryId) {
    const target = nextList.find(item => item.id === proposal.targetMemoryId);
    if (!mergedTitle || !mergedContent) throw new DomainError(400, '更新后的记忆标题和内容不能为空');
    if (target) {
      const updated: ProjectMemory = {
        ...target,
        category: mergedCategory,
        title: mergedTitle,
        content: mergedContent,
        status: 'active',
        reviewed: true,
        pinned: mergedPinned,
        tags: mergedTags,
        updatedAt: now,
        ...(proposal.sourceRunId ? { sourceRunId: proposal.sourceRunId } : {}),
        ...(proposal.sourceResourceIds?.length ? { sourceResourceIds: proposal.sourceResourceIds } : {}),
      };
      if (mergedEnv) updated.environment = mergedEnv; else delete updated.environment;
      if (mergedModes) updated.modes = mergedModes; else delete updated.modes;
      if (mergedKinds) updated.resourceKinds = mergedKinds; else delete updated.resourceKinds;
      attachSnapshot(updated);
      nextList = nextList.map(item => item.id === target.id ? updated : item);
      applied = updated;
      return { nextList, applied };
    }
  }

  if (kind === 'supersede' && proposal.targetMemoryId) {
    const target = nextList.find(item => item.id === proposal.targetMemoryId);
    if (target) {
      archivedId = target.id;
      nextList = nextList.map(item => item.id === target.id ? { ...item, status: 'archived', updatedAt: now } : item);
    }
    if (mergedContent) {
      applied = {
        ...proposal,
        category: mergedCategory, title: mergedTitle || proposal.title, content: mergedContent,
        status: 'active', reviewed: true, pinned: mergedPinned, tags: mergedTags, updatedAt: now,
      };
      delete applied.proposalKind;
      delete applied.targetMemoryId;
      if (mergedEnv) applied.environment = mergedEnv; else delete applied.environment;
      if (mergedModes) applied.modes = mergedModes; else delete applied.modes;
      if (mergedKinds) applied.resourceKinds = mergedKinds; else delete applied.resourceKinds;
      attachSnapshot(applied);
      nextList = [...nextList, applied];
    }
    return { nextList, ...(applied ? { applied } : {}), ...(archivedId ? { archivedId } : {}) };
  }

  if (!mergedTitle || !mergedContent) throw new DomainError(400, '记忆标题和内容不能为空');
  applied = {
    ...proposal,
    category: mergedCategory, title: mergedTitle, content: mergedContent,
    status: 'active', reviewed: true, pinned: mergedPinned, tags: mergedTags, updatedAt: now,
  };
  delete applied.proposalKind;
  delete applied.targetMemoryId;
  if (mergedEnv) applied.environment = mergedEnv; else delete applied.environment;
  if (mergedModes) applied.modes = mergedModes; else delete applied.modes;
  if (mergedKinds) applied.resourceKinds = mergedKinds; else delete applied.resourceKinds;
  attachSnapshot(applied);
  nextList = [...nextList, applied];
  return { nextList, applied };
}

function recordApprovedOnRun(
  runs: Map<string, Run> | undefined,
  proposal: ProjectMemory,
  outcome: { applied?: ProjectMemory; archivedId?: string },
  now: string,
  snapshots: Map<string, Run['memoryExtraction']>,
) {
  if (!runs || !proposal.sourceRunId) return;
  const run = runs.get(proposal.sourceRunId);
  if (!run) return;
  if (!snapshots.has(run.id)) snapshots.set(run.id, run.memoryExtraction ? { ...run.memoryExtraction, approved: run.memoryExtraction.approved?.slice() } : undefined);

  const memoryId = outcome.applied?.id ?? outcome.archivedId ?? proposal.targetMemoryId ?? proposal.id;
  const record: ApprovedMemoryRecord = {
    memoryId,
    proposalKind: proposal.proposalKind ?? 'add',
    category: outcome.applied?.category ?? proposal.category,
    title: outcome.applied?.title ?? proposal.title,
    content: outcome.applied?.content ?? proposal.content,
    approvedAt: now,
    ...(outcome.archivedId ? { archivedId: outcome.archivedId } : {}),
  };
  const current = run.memoryExtraction ?? {
    status: 'completed' as const,
    turnCount: completedUserTurnCount(run),
    at: now,
    pendingIds: [],
  };
  const existingApproved = (current.approved ?? []).filter(item => !(item.memoryId === record.memoryId && item.proposalKind === record.proposalKind));
  run.memoryExtraction = {
    ...current,
    pendingIds: current.pendingIds.filter(id => id !== proposal.id),
    approved: [...existingApproved, record],
  };
}

function rollbackRunSnapshots(runs: Map<string, Run> | undefined, snapshots: Map<string, Run['memoryExtraction']>) {
  if (!runs) return;
  for (const [runId, prior] of snapshots) {
    const run = runs.get(runId);
    if (!run) continue;
    if (prior) run.memoryExtraction = prior; else delete run.memoryExtraction;
  }
}

export async function approvePendingMemory(
  deps: MemoryServiceDeps,
  project: Project,
  memoryId: string,
  overrides: MemoryApproveInput = {},
): Promise<{ applied?: ProjectMemory; archivedId?: string }> {
  return deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : [];
    const proposal = previous.find(item => item.id === memoryId && item.status === 'pending');
    if (!proposal) throw new DomainError(404, 'Pending memory proposal not found');

    const now = new Date().toISOString();
    const runSnapshots = new Map<string, Run['memoryExtraction']>();
    const outcome = applySingleProposal(previous, project, proposal, overrides, now);
    assignMemories(project, outcome.nextList);
    recordApprovedOnRun(deps.runs, proposal, outcome, now, runSnapshots);
    try { await deps.persist(); } catch (error) {
      project.memories = previous;
      rollbackRunSnapshots(deps.runs, runSnapshots);
      throw error;
    }
    return { ...(outcome.applied ? { applied: outcome.applied } : {}), ...(outcome.archivedId ? { archivedId: outcome.archivedId } : {}) };
  });
}

/** 一键批量采纳当前项目（或指定 IDs）的所有待确认提议。 */
export async function approveAllPendingMemories(
  deps: MemoryServiceDeps,
  project: Project,
  ids?: readonly string[],
): Promise<{ approvedCount: number }> {
  return deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : [];
    const idSet = ids?.length ? new Set(ids) : undefined;
    const pending = previous.filter(item => item.status === 'pending' && (!idSet || idSet.has(item.id)));
    if (!pending.length) return { approvedCount: 0 };

    const now = new Date().toISOString();
    const runSnapshots = new Map<string, Run['memoryExtraction']>();
    let list = [...previous];
    let approvedCount = 0;
    for (const proposal of pending) {
      const current = list.find(item => item.id === proposal.id && item.status === 'pending');
      if (!current) continue;
      const outcome = applySingleProposal(list, project, current, {}, now);
      list = outcome.nextList;
      recordApprovedOnRun(deps.runs, current, outcome, now, runSnapshots);
      approvedCount++;
    }
    assignMemories(project, list);
    try { await deps.persist(); } catch (error) {
      project.memories = previous;
      rollbackRunSnapshots(deps.runs, runSnapshots);
      throw error;
    }
    return { approvedCount };
  });
}

export async function rejectPendingMemory(deps: MemoryServiceDeps, project: Project, memoryId: string): Promise<void> {
  await deps.projectLock.run(project.id, async () => {
    const previous = project.memories ? [...project.memories] : [];
    const proposal = previous.find(item => item.id === memoryId && item.status === 'pending');
    if (!proposal) throw new DomainError(404, 'Pending memory proposal not found');
    assignMemories(project, previous.filter(item => item.id !== memoryId));
    try { await deps.persist(); } catch (error) { project.memories = previous; throw error; }
  });
}

/** 所有提炼/体检产出统一落入 pending 队列，零自动生效；同 targetMemoryId 的未审旧提议会被最新提议覆盖去重。 */
export async function queuePendingProposals(
  deps: MemoryServiceDeps,
  project: Project,
  ops: readonly ExtractedMemoryOp[],
  options: { run?: Run } = {},
): Promise<ProjectMemory[]> {
  return deps.projectLock.run(project.id, async () => {
    const previousMemories = project.memories ? [...project.memories] : undefined;
    const previousSummary = options.run?.memoryExtraction;
    const now = new Date().toISOString();

    const replacedTargets = new Set(ops.map(op => op.targetMemoryId).filter((id): id is string => Boolean(id)));
    const keptExisting = (previousMemories ?? []).filter(item => !(item.status === 'pending' && item.targetMemoryId && replacedTargets.has(item.targetMemoryId)));

    const additions: ProjectMemory[] = ops.map(op => {
      const sourceResourceIds = options.run ? inferRunResourceIds(options.run, project, op.resourceKinds) : undefined;
      return {
        id: randomUUID(),
        category: op.category,
        title: op.title,
        content: op.content,
        status: 'pending',
        source: 'auto',
        reviewed: false,
        pinned: false,
        ...(op.environment ? { environment: op.environment } : {}),
        ...(op.modes?.length ? { modes: op.modes } : {}),
        ...(op.resourceKinds?.length ? { resourceKinds: op.resourceKinds } : {}),
        ...(sourceResourceIds ? { sourceResourceIds } : {}),
        tags: op.tags,
        confidence: op.confidence,
        ...(op.reason ? { reason: op.reason } : {}),
        proposalKind: op.action,
        ...(op.targetMemoryId ? { targetMemoryId: op.targetMemoryId } : {}),
        ...(options.run ? { sourceRunId: options.run.id } : {}),
        hitCount: 0,
        createdAt: now,
        updatedAt: now,
      };
    });

    if (additions.length || keptExisting.length !== (previousMemories?.length ?? 0)) {
      assignMemories(project, [...keptExisting, ...additions]);
    }
    if (options.run) {
      const priorApproved = previousSummary?.approved;
      options.run.memoryExtraction = {
        status: 'completed',
        turnCount: completedUserTurnCount(options.run),
        at: now,
        pendingIds: additions.map(item => item.id),
        ...(priorApproved?.length ? { approved: priorApproved } : {}),
      };
    }

    try { await deps.persist(); } catch (error) {
      if (previousMemories) project.memories = previousMemories; else delete project.memories;
      if (options.run) {
        if (previousSummary) options.run.memoryExtraction = previousSummary; else delete options.run.memoryExtraction;
      }
      throw error;
    }
    return additions;
  });
}

export function buildRunMemoryView(
  run: Run,
  project: Pick<Project, 'memories'>,
  options: { isTestProject?: boolean } = {},
): RunMemoryExtractionView {
  const byId = new Map((project.memories ?? []).map(item => [item.id, item]));
  const extraction = run.memoryExtraction;
  const pending = (project.memories ?? []).filter(item => item.status === 'pending' && (item.sourceRunId === run.id || extraction?.pendingIds.includes(item.id)));
  const targets: Record<string, ProjectMemory> = {};
  for (const item of pending) {
    if (item.targetMemoryId) {
      const target = byId.get(item.targetMemoryId);
      if (target) targets[target.id] = target;
    }
  }
  const approved: ApprovedMemoryRecord[] = [...(extraction?.approved ?? [])];
  const approvedIds = new Set(approved.map(item => item.memoryId));
  // 兼容旧数据：此前在加入 approved 记录前已从本次会话采纳的记忆也能回显
  for (const item of project.memories ?? []) {
    if (item.status !== 'pending' && item.sourceRunId === run.id && !approvedIds.has(item.id)) {
      approved.push({
        memoryId: item.id,
        proposalKind: 'add',
        category: item.category,
        title: item.title,
        content: item.content,
        approvedAt: item.verifiedAt ?? item.updatedAt,
      });
    }
  }
  return {
    recommendation: recommendMemoryExtraction(run, options),
    ...(extraction ? { extraction } : {}),
    pending,
    approved,
    targets,
  };
}

export async function runManualMemoryExtraction(deps: MemoryLlmDeps, run: Run, project: Project): Promise<RunMemoryExtractionView> {
  if (run.status !== 'completed') throw new DomainError(409, '仅已完成的会话可以提炼经验');
  if (run.scenarioId || deps.isTestProject(project.id)) throw new DomainError(409, '评测/测试项目不参与经验记忆沉淀');
  if (!lastReport(run)) throw new DomainError(409, '该会话没有完整报告，无法提炼经验');
  const ops = await extractRunMemories({ complete: deps.complete, run, project });
  await queuePendingProposals(deps, project, ops, { run });
  return buildRunMemoryView(run, project);
}

export async function runProjectMemoryAudit(deps: MemoryLlmDeps, project: Project): Promise<ProjectMemory[]> {
  if (deps.isTestProject(project.id)) throw new DomainError(409, '测试项目不支持记忆体检');
  const activeCount = (project.memories ?? []).filter(item => item.status === 'active').length;
  if (activeCount < 1) throw new DomainError(409, '项目尚无生效中的记忆，无需体检');
  const ops = await auditProjectMemories({ complete: deps.complete, project });
  if (!ops.length) return [];
  return queuePendingProposals(deps, project, ops);
}

/** 辅助统计：确保类型导入干净，可供诊断事件复用。 */
export function countInjectedMemories(events: readonly DiagnosticEvent[]): number {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type === 'memory_injected') for (const m of event.memories) ids.add(m.id);
  }
  return ids.size;
}
