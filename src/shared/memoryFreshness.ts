import type { ProjectMemory } from './memory.js';

export const MEMORY_AGING_DAYS = 30;
export const MEMORY_STALE_DAYS = 60;

export type MemoryFreshnessLevel = 'fresh' | 'aging' | 'stale';
export type MemoryStaleCode = 'resource_removed' | 'resource_disabled' | 'commit_changed' | 'expired';

export type MemoryFreshnessReason = {
  code: MemoryStaleCode;
  detail?: string;
};

export type MemoryFreshness = {
  level: MemoryFreshnessLevel;
  reasons: MemoryFreshnessReason[];
  daysSinceVerified: number;
  verifiedDate: string;
};

export type FreshnessProjectContext = {
  resources: ReadonlyArray<{ id: string; enabled?: boolean }>;
  repositories: ReadonlyArray<{ id: string; name: string; enabled?: boolean; productionCommits?: Record<string, string> }>;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeEnv(env?: string): string {
  const trimmed = (env ?? '').trim().toLowerCase();
  return !trimmed || trimmed === '*' ? 'default' : trimmed;
}

function toIsoDate(iso?: string): string {
  if (!iso) return 'unknown';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso.slice(0, 10);
  return new Date(parsed).toISOString().slice(0, 10);
}

/** 采集当前项目指定资源组下各已启用代码仓的生产 commit 快照。 */
export function captureRepoCommitSnapshot(
  project: Pick<FreshnessProjectContext, 'repositories'>,
  environment?: string,
): Record<string, string> | undefined {
  const env = normalizeEnv(environment);
  const snapshot: Record<string, string> = {};
  for (const repo of project.repositories) {
    if (repo.enabled === false) continue;
    const sha = repo.productionCommits?.[env];
    if (sha) snapshot[repo.id] = sha;
  }
  return Object.keys(snapshot).length ? snapshot : undefined;
}

/** 确定性新鲜度与漂移评估（前后端共用单一真源，零外部依赖）。 */
export function assessMemoryFreshness(
  memory: Pick<ProjectMemory, 'verifiedAt' | 'updatedAt' | 'createdAt' | 'lastUsedAt' | 'hitCount' | 'environment' | 'sourceResourceIds' | 'sourceRepoCommits'>,
  project: FreshnessProjectContext,
  nowMs = Date.now(),
): MemoryFreshness {
  const reasons: MemoryFreshnessReason[] = [];
  let level: MemoryFreshnessLevel = 'fresh';
  const raise = (next: MemoryFreshnessLevel) => {
    if (next === 'stale' || (next === 'aging' && level === 'fresh')) level = next;
  };

  // 1. 关联资源漂移检测
  if (memory.sourceResourceIds?.length) {
    const byId = new Map(project.resources.map(r => [r.id, r]));
    const missingCount = memory.sourceResourceIds.filter(id => !byId.has(id)).length;
    if (missingCount > 0) {
      raise('stale');
      reasons.push({ code: 'resource_removed' });
    } else if (memory.sourceResourceIds.every(id => byId.get(id)?.enabled === false)) {
      raise('aging');
      reasons.push({ code: 'resource_disabled' });
    }
  }

  // 2. 关联仓库生产 commit 漂移检测
  if (memory.sourceRepoCommits && Object.keys(memory.sourceRepoCommits).length) {
    const env = normalizeEnv(memory.environment);
    const repoById = new Map(project.repositories.map(r => [r.id, r]));
    for (const [repoId, savedSha] of Object.entries(memory.sourceRepoCommits)) {
      const repo = repoById.get(repoId);
      const currentSha = repo?.productionCommits?.[env];
      if (repo && currentSha && currentSha !== savedSha) {
        raise('aging');
        reasons.push({ code: 'commit_changed', detail: repo.name });
      }
    }
  }

  // 3. 时间衰减检测（基于最近人工确认/实证时间 verifiedAt）
  const refIso = memory.verifiedAt ?? memory.updatedAt ?? memory.createdAt;
  const refMs = Date.parse(refIso);
  const daysSinceVerified = Number.isNaN(refMs) ? 0 : Math.max(0, Math.floor((nowMs - refMs) / DAY_MS));
  const lastUsedMs = memory.lastUsedAt ? Date.parse(memory.lastUsedAt) : Number.NaN;
  const daysSinceLastUsed = Number.isNaN(lastUsedMs) ? daysSinceVerified : Math.max(0, Math.floor((nowMs - lastUsedMs) / DAY_MS));

  if (daysSinceVerified >= MEMORY_STALE_DAYS) {
    raise('stale');
    reasons.push({ code: 'expired', detail: `${daysSinceVerified}d` });
  } else if (daysSinceVerified >= MEMORY_AGING_DAYS && ((memory.hitCount ?? 0) === 0 || daysSinceLastUsed >= MEMORY_AGING_DAYS)) {
    raise('aging');
    reasons.push({ code: 'expired', detail: `${daysSinceVerified}d` });
  }

  return {
    level,
    reasons,
    daysSinceVerified,
    verifiedDate: toIsoDate(refIso),
  };
}

export function formatStaleWarning(freshness: MemoryFreshness): string | undefined {
  if (freshness.level === 'fresh') return undefined;
  const parts = freshness.reasons.map(r => r.detail ? `${r.code}(${r.detail})` : r.code);
  return `${freshness.level}: last verified ${freshness.verifiedDate} (${parts.join(', ')}) — verify against live telemetry before relying`;
}
