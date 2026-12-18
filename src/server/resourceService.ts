import type { Project, Resource } from '../shared/contracts.js';
import { validateResource, type SecretStore } from './connectors.js';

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
  if (candidate.kind !== 'ssh' && 'via' in candidate && candidate.via) {
    const jump = project.resources.find((resource): resource is Extract<Resource, { kind: 'ssh' }> => resource.kind === 'ssh' && resource.id === candidate.via);
    if (!jump) throw new Error('所选 SSH 跳板机不属于此项目');
    if (jump.environment !== candidate.environment) throw new Error('SSH 跳板机必须与资源属于同一资源组');
  }
  const oldSecret = current ? await secrets.get(current.id).catch(() => undefined) : undefined;
  const nextSecret = submittedSecret || oldSecret;
  const requiresSecret = !(candidate.kind === 'runtime' && candidate.auth === 'none') && candidate.kind !== 'docker';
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
  if (candidate.kind === 'ssh' && current) {
    const dependents = candidateProject.resources.filter(resource => resource.kind !== 'ssh' && 'via' in resource && resource.via === candidate.id);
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
