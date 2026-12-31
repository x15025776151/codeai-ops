import { randomUUID } from 'node:crypto';
import { isResourceEnabled, normalizeEnvironmentName, resourceInput, type Project, type Resource } from '../shared/contracts.js';
import type { ResourceHealthResult } from '../shared/resourceHealth.js';
import { validateResource, type SecretStore } from './connectors.js';
import { resourceRequiresSecret } from './resourceKinds/index.js';
import { readableError } from './validationError.js';

/** 返回通过 `via` 依赖指定资源的其他资源列表。 */
export function dependentResources(project: Project, resourceId: string): Resource[] {
  return project.resources.filter(item => 'via' in item && item.via === resourceId);
}

/** 返回启用中的依赖资源（用于禁止关闭仍被依赖的跳板机）。 */
export function enabledDependentResources(project: Project, resourceId: string): Resource[] {
  return dependentResources(project, resourceId).filter(isResourceEnabled);
}

/** 校验资源所引用的 SSH 跳板机属于该项目且位于同一资源组。 */
export function assertJumpHostInProject(project: Project, candidate: { kind: string; environment?: string; via?: string }) {
  if (!candidate.via) return;
  const jump = project.resources.find((resource): resource is Extract<Resource, { kind: 'ssh' }> => resource.kind === 'ssh' && resource.id === candidate.via);
  if (!jump) throw new Error('所选 SSH 跳板机不属于此项目');
  if (jump.environment !== candidate.environment) throw new Error('SSH 跳板机必须与资源属于同一资源组');
}

function endpointFingerprint(resource: Resource): string {
  const fields: Record<string, unknown> = { kind: resource.kind };
  if ('host' in resource) fields.host = resource.host;
  if ('port' in resource) fields.port = resource.port;
  if ('scheme' in resource) fields.scheme = resource.scheme;
  if ('baseUrl' in resource) fields.baseUrl = resource.baseUrl.replace(/\/+$/, '').toLowerCase();
  if ('via' in resource) fields.via = resource.via ?? null;
  if ('seeds' in resource) fields.seeds = resource.seeds.map(seed => `${seed.host}:${seed.port}`).sort();
  if ('brokers' in resource) fields.brokers = resource.brokers.map(broker => `${broker.host}:${broker.port}`).sort();
  if ('ssh' in resource && resource.ssh) fields.ssh = `${resource.ssh.host}:${resource.ssh.port}:${resource.ssh.username}`;
  return JSON.stringify(fields);
}

export async function saveResource(
  project: Project,
  candidate: Resource,
  submittedSecret: string | undefined,
  secrets: SecretStore,
  persist: () => Promise<void>,
  validate = validateResource,
) {
  const current = project.resources.find(resource => resource.id === candidate.id);
  if (current && current.kind !== candidate.kind) throw new Error('资源类型不能在编辑时修改');
  if ('via' in candidate) assertJumpHostInProject(project, candidate);
  const oldSecret = current ? await secrets.get(current.id).catch(() => undefined) : undefined;
  const endpointChanged = Boolean(current && endpointFingerprint(current) !== endpointFingerprint(candidate));
  const requiresSecret = resourceRequiresSecret(candidate);
  if (endpointChanged && !submittedSecret && oldSecret && requiresSecret) {
    throw new Error('修改连接地址或端口后请重新填写凭据，不能复用原目标的已存凭据');
  }
  const nextSecret = submittedSecret || (endpointChanged ? undefined : oldSecret);
  if (requiresSecret && !nextSecret) throw new Error('请填写连接凭据');
  const originalResources = project.resources;
  const candidateProject: Project = {
    ...project,
    resources: current ? originalResources.map(resource => resource.id === candidate.id ? candidate : resource) : [...originalResources, candidate],
  };
  const candidateSecrets: SecretStore = {
    get: async id => id === candidate.id ? nextSecret ?? '' : secrets.get(id),
    set: (id, value) => secrets.set(id, value),
    delete: id => secrets.delete(id),
  };
  await validate(candidateProject, candidate, nextSecret ?? '', candidateSecrets, AbortSignal.timeout(12_000));
  if (current) {
    const dependents = dependentResources(candidateProject, candidate.id);
    if (dependents.some(resource => resource.environment !== candidate.environment)) throw new Error('修改资源组前请先将依赖资源调整到同一资源组');
    for (const resource of dependents) {
      try {
        await validate(candidateProject, resource, await secrets.get(resource.id), candidateSecrets, AbortSignal.timeout(12_000));
      } catch {
        throw new Error(`依赖环境「${resource.name}」通过修改后的 SSH 连接验证失败，修改未保存`);
      }
    }
  }
  if (submittedSecret) await secrets.set(candidate.id, submittedSecret);
  project.resources = candidateProject.resources;
  try {
    await persist();
  } catch (error) {
    project.resources = originalResources;
    if (submittedSecret) {
      if (oldSecret !== undefined) await secrets.set(candidate.id, oldSecret);
      else await secrets.delete(candidate.id);
    }
    throw error;
  }
  return candidate;
}

/** 复制资源：剥离 id 与启用状态、改名改组并带上源凭据，复用 saveResource 的校验与回滚。 */
export async function duplicateResource(
  project: Project,
  source: Resource,
  environment: string,
  secrets: SecretStore,
  persist: () => Promise<void>,
  validate = validateResource,
) {
  const { id: _id, enabled: _enabled, ...config } = source;
  const parsed = resourceInput.safeParse({ ...config, name: `${source.name}-copy`, environment });
  if (!parsed.success) throw new Error('源资源配置无效，无法复制');
  const candidate = { ...parsed.data, id: randomUUID(), enabled: false } as Resource;
  const secret = await secrets.get(source.id).catch(() => undefined);
  return saveResource(project, candidate, secret, secrets, persist, validate);
}

type CandidateResourceConfig = Resource extends infer R ? (R extends Resource ? Omit<R, 'id'> : never) : never;

/** 仅测试候选资源连通性而不落盘；编辑态留空凭据时仅在连接端点未变的情况下复用原凭据。 */
export async function validateCandidateResource(
  project: Project,
  config: CandidateResourceConfig,
  submittedSecret: string | undefined,
  existingResourceId: string | undefined,
  secrets: SecretStore,
  signal: AbortSignal,
  validate = validateResource,
) {
  const current = existingResourceId ? project.resources.find(resource => resource.id === existingResourceId) : undefined;
  if (existingResourceId && !current) throw new Error('Resource not found');
  const candidate = { ...config, id: current?.id ?? randomUUID() } as Resource;
  if (current && current.kind !== candidate.kind) throw new Error('资源类型不能在编辑时修改');
  if ('via' in candidate) assertJumpHostInProject(project, candidate);
  const oldSecret = current ? await secrets.get(current.id).catch(() => undefined) : undefined;
  const endpointChanged = Boolean(current && endpointFingerprint(current) !== endpointFingerprint(candidate));
  const requiresSecret = resourceRequiresSecret(candidate);
  if (endpointChanged && !submittedSecret && oldSecret && requiresSecret) {
    throw new Error('修改连接地址或端口后请重新填写凭据，不能复用原目标的已存凭据');
  }
  const nextSecret = submittedSecret || (endpointChanged ? undefined : oldSecret);
  if (requiresSecret && !nextSecret) throw new Error('请填写连接凭据');
  const candidateProject: Project = current
    ? { ...project, resources: project.resources.map(resource => resource.id === candidate.id ? candidate : resource) }
    : { ...project, resources: [...project.resources, candidate] };
  const candidateSecrets: SecretStore = {
    get: async id => id === candidate.id ? nextSecret ?? '' : secrets.get(id),
    set: (id, value) => secrets.set(id, value),
    delete: id => secrets.delete(id),
  };
  return validate(candidateProject, candidate, nextSecret ?? '', candidateSecrets, signal);
}

/** 复测已保存资源的只读连通性，复用加密存储凭据并返回结构化状态与耗时。 */
export async function checkSavedResource(
  project: Project,
  resource: Resource,
  secrets: SecretStore,
  signal: AbortSignal,
  validate = validateResource,
): Promise<ResourceHealthResult> {
  const startedAt = Date.now();
  try {
    const secret = await secrets.get(resource.id).catch(() => undefined);
    if (resourceRequiresSecret(resource) && !secret) {
      throw new Error('缺少已保存的连接凭据，请编辑资源并重新填写凭据');
    }
    const result = await validate(project, resource, secret ?? '', secrets, signal);
    return {
      resourceId: resource.id,
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      ...(result.detail ? { detail: result.detail } : {}),
    };
  } catch (error) {
    return {
      resourceId: resource.id,
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      error: readableError(error, 'Resource connection check failed'),
    };
  }
}

/** 按项目或指定资源组批量复测已启用资源连通性，限制并发以兼顾速度与目标负载。 */
export async function checkProjectResources(
  project: Project,
  environment: string | undefined,
  secrets: SecretStore,
  validate = validateResource,
  concurrency = 4,
): Promise<ResourceHealthResult[]> {
  const normalized = environment ? normalizeEnvironmentName(environment) : undefined;
  const targets = project.resources.filter(resource =>
    isResourceEnabled(resource)
    && (!normalized || normalizeEnvironmentName(resource.environment ?? 'default') === normalized));
  if (!targets.length) return [];
  const results = new Array<ResourceHealthResult>(targets.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const index = cursor++;
      results[index] = await checkSavedResource(project, targets[index], secrets, AbortSignal.timeout(12_000), validate);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return results;
}
