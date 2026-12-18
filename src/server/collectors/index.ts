import type { Project, Resource, ToolInput } from '../../shared/contracts.js';
import { redisCollector } from './redis.js';
import { repoCollector } from './repo.js';
import { runtimeCollector } from './runtime.js';
import { sqlCollector } from './sql.js';
import { sshCollector } from './ssh.js';
import { kubernetesCollector } from './kubernetes.js';
import { dockerCollector } from './docker.js';
import type { Collector } from './types.js';

/** 已注册的只读采集器：新增诊断源只需实现 Collector 并加入此表。 */
export const COLLECTORS: readonly Collector[] = [repoCollector, sshCollector, sqlCollector, redisCollector, runtimeCollector, kubernetesCollector, dockerCollector];
const REMOTE_COLLECTORS = COLLECTORS.filter(collector => collector.id !== 'repo');

export function findRemoteCollector(resource: Resource, operation: ToolInput['operation']): Collector | undefined {
  return REMOTE_COLLECTORS.find(collector => collector.supports(resource) && collector.operations.includes(operation));
}

export type ResourceResolution =
  | { ok: true; id: string }
  | { ok: false; message: string };

/** 按 id 精确匹配优先；否则按资源名唯一匹配；失败时返回含可用资源清单的可读错误。 */
export function resolveResourceId(project: Project, raw: string): ResourceResolution {
  const byId = project.resources.find(resource => resource.id === raw);
  if (byId) return { ok: true, id: byId.id };
  const byName = project.resources.filter(resource => resource.name === raw);
  if (byName.length === 1) return { ok: true, id: byName[0].id };
  const available = project.resources.map(resource => `${resource.id} (${resource.kind}, ${resource.name})`).join('; ') || 'none';
  const reason = byName.length > 1 ? `is ambiguous (${byName.length} resources share this name)` : 'was not found';
  return { ok: false, message: `Unknown resourceId "${raw.slice(0, 120)}" ${reason}. Pass the resource id from inventory. Available resources: ${available}` };
}

/** 工具说明按采集器聚合：每个采集器只描述自己的操作与边界。 */
export function toolDescription(): string {
  return `Collect bounded read-only evidence. Start with inventory. ${COLLECTORS.map(collector => collector.describeTool()).join(' ')}`;
}

/** 各模式共用的只读工具策略：直接取自采集器声明的 prompt 指南。 */
export function toolPolicyGuide(): string {
  return COLLECTORS.map(collector => collector.describe()).filter(Boolean).join(' ');
}
