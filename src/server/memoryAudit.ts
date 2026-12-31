import {
  DEFAULT_ENVIRONMENT,
  MEMORY_CONTENT_MAX,
  MEMORY_TITLE_MAX,
  assessMemoryFreshness,
  type Project,
} from '../shared/contracts.js';
import { completeAndParseMemoryOps, type ExtractedMemoryOp, type MemoryComplete } from './memoryExtractor.js';
import { excerpt } from './redaction.js';

const MAX_AUDIT_OPS = 5;
const MAX_ACTIVE_IN_AUDIT = 60;

/** 组装项目级记忆整理与过时体检 Prompt：聚焦去重合并、冲突消解与失效清理，禁止捏造新事实。 */
export function buildMemoryAuditPrompt(
  project: Pick<Project, 'name' | 'resources' | 'repositories' | 'knowledge' | 'memories'>,
  nowMs = Date.now(),
): { system: string; user: string } {
  const active = (project.memories ?? [])
    .filter(item => item.status === 'active')
    .slice(0, MAX_ACTIVE_IN_AUDIT)
    .map(item => {
      const freshness = assessMemoryFreshness(item, project, nowMs);
      return {
        id: item.id,
        category: item.category,
        title: item.title,
        content: item.content,
        pinned: item.pinned,
        ...(item.environment ? { env: item.environment } : {}),
        ...(item.modes?.length ? { modes: item.modes } : {}),
        ...(item.resourceKinds?.length ? { resourceKinds: item.resourceKinds } : {}),
        tags: item.tags,
        hitCount: item.hitCount ?? 0,
        verified: freshness.verifiedDate,
        freshness: freshness.level,
        ...(freshness.reasons.length ? { staleReasons: freshness.reasons } : {}),
      };
    });

  const resources = project.resources.map(r => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    env: r.environment ?? DEFAULT_ENVIRONMENT,
    enabled: r.enabled !== false,
  }));
  const repositories = project.repositories.map(r => ({
    id: r.id,
    name: r.name,
    enabled: r.enabled !== false,
    ...(r.productionCommits ? { productionCommits: r.productionCommits } : {}),
  }));

  const system = [
    'You audit a project\'s existing active long-term memories for staleness, redundancy, and contradictions, and propose concrete cleanup actions for human review.',
    'ALLOWED ACTIONS ONLY: "update" (merge overlapping memories into one clearer entry, or refine an entry to match current resources) and "supersede" (archive a duplicate, contradicted, or obsolete memory; leave content empty to purely archive, or include replacement content).',
    'STRICT RULES:',
    `1. Return 0 to ${MAX_AUDIT_OPS} concrete proposals. Return {"operations":[]} if the memory library is already clean and consistent.`,
    '2. NEVER use action="add" and NEVER invent new unverified technical facts.',
    '3. Every operation MUST reference an exact existing active memory id in targetMemoryId.',
    '4. When merging two overlapping memories A and B, emit "update" on the better/higher-hit memory A with the consolidated content and "supersede" (content="") on B to archive the duplicate.',
    '5. Flag memories marked stale/resource_removed, referencing resources/environments no longer configured, or completely duplicated by project knowledge.',
    `6. Keep title <= ${MEMORY_TITLE_MAX} chars and content <= ${MEMORY_CONTENT_MAX} chars. Write in the same language as the existing memories.`,
    'Reply with one strictly valid raw JSON object only (no markdown code fences, no commentary outside JSON; properly escape all quotes and backslashes inside strings): {"operations":[{"action":"update|supersede","targetMemoryId":"existing-id","confidence":"high|medium","category":"pitfall|shortcut|fact|preference","title":"...","content":"...","environment":"*|env","modes":["..."],"resourceKinds":["..."],"tags":["..."],"reason":"why merging/updating/archiving"}]}.',
  ].join('\n');

  const user = [
    `Project: ${JSON.stringify(project.name)}`,
    `Current repositories: ${JSON.stringify(repositories)}`,
    `Current resources: ${JSON.stringify(resources)}`,
    `Project knowledge excerpt: ${project.knowledge ? JSON.stringify(excerpt(project.knowledge, 2000)) : '""'}`,
    `Active memories to audit (${active.length}):\n${JSON.stringify(active, null, 2)}`,
  ].join('\n\n');

  return { system, user };
}

export async function auditProjectMemories(input: {
  complete: MemoryComplete;
  project: Pick<Project, 'name' | 'resources' | 'repositories' | 'knowledge' | 'memories'>;
  nowMs?: number;
}): Promise<ExtractedMemoryOp[]> {
  const activeCount = (input.project.memories ?? []).filter(item => item.status === 'active').length;
  if (!activeCount) return [];
  const { system, user } = buildMemoryAuditPrompt(input.project, input.nowMs);
  return completeAndParseMemoryOps({
    complete: input.complete,
    system,
    user,
    existingMemories: input.project.memories ?? [],
    maxOps: MAX_AUDIT_OPS,
    allowedActions: ['update', 'supersede'],
    logContext: { kind: 'audit', projectName: input.project.name },
  });
}
