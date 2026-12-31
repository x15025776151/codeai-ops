import type { EvidenceOperation, Project, Resource, ToolInput } from '../../shared/contracts.js';
import type { SecretStore } from './connection.js';
import { redisCollector } from './redis.js';
import { repoCollector } from './repo.js';
import { runtimeCollector } from './runtime.js';
import { sqlCollector } from './sql.js';
import { sshCollector, hostCommand } from './ssh.js';
export { hostCommand };
import { kubernetesCollector } from './kubernetes.js';
import { dockerCollector } from './docker.js';
import { grafanaCollector } from './grafana.js';
import { nginxCollector } from './nginx.js';
import { skywalkingCollector } from './skywalking.js';
import { prometheusCollector } from './prometheus.js';
import { kafkaCollector } from './kafka.js';
import { httpCollector } from './http.js';
import { resolveByIdOrName } from './resolve.js';
import type { Collector } from './types.js';

/** 已注册的只读采集器：新增诊断源只需实现 Collector 并加入此表。 */
export const COLLECTORS: readonly Collector[] = [repoCollector, sshCollector, sqlCollector, redisCollector, runtimeCollector, kubernetesCollector, dockerCollector, httpCollector, grafanaCollector, nginxCollector, skywalkingCollector, prometheusCollector, kafkaCollector];
const REMOTE_COLLECTORS = COLLECTORS.filter(collector => collector.id !== 'repo');

export function isRepoOperation(operation: ToolInput['operation']): boolean {
  return repoCollector.operations.includes(operation);
}

export function collectRepo(project: Project, input: ToolInput, secrets: SecretStore, signal: AbortSignal, environment?: string) {
  return repoCollector.collect(project, input, secrets, signal, environment);
}

export function findRemoteCollector(resource: Resource, operation: ToolInput['operation']): Collector | undefined {
  return REMOTE_COLLECTORS.find(collector => collector.supports(resource) && collector.operations.includes(operation));
}

/** 采集器声明的证据字节预算；未声明返回 undefined（含 analyze 等非采集器操作），由调用方按默认值裁剪。 */
export function evidenceLimitFor(operation: EvidenceOperation): number | undefined {
  const collector = COLLECTORS.find(entry => entry.operations.includes(operation as ToolInput['operation']));
  return collector?.evidenceMaxBytes;
}

export type ResourceResolution =
  | { ok: true; id: string }
  | { ok: false; message: string };

/** 按 id 精确匹配优先；否则按资源名唯一匹配；失败时返回含可用资源清单的可读错误。 */
export function resolveResourceId(project: Project, raw: string): ResourceResolution {
  const resolution = resolveByIdOrName(project.resources, raw, {
    label: 'resourceId', noun: 'resources', instruction: 'Pass the resource id from inventory.',
    describe: resource => `${resource.id} (${resource.kind}, ${resource.name})`,
  });
  return resolution.ok ? { ok: true, id: resolution.item.id } : resolution;
}

/** 按当前资源组启用的资源及场景声明的 collectorIds 筛选采集器；未传 resources 时返回全部（保持兼容与契约测试）。 */
function activeCollectors(resources?: readonly Resource[], allowedIds?: readonly string[]): readonly Collector[] {
  const allowed = allowedIds ? new Set(allowedIds) : undefined;
  if (!resources) return allowed ? COLLECTORS.filter(collector => allowed.has(collector.id)) : COLLECTORS;
  return [
    ...(!allowed || allowed.has(repoCollector.id) ? [repoCollector] : []),
    ...REMOTE_COLLECTORS.filter(collector => (!allowed || allowed.has(collector.id)) && resources.some(resource => collector.supports(resource))),
  ];
}

/** 按场景声明的 collectorIds 过滤面向模型展示的资源清单（底层 scopedProject 仍保留跳板机供隧道复用）。 */
export function visibleResourcesForCollectors(resources: readonly Resource[], allowedIds?: readonly string[]): Resource[] {
  if (!allowedIds) return [...resources];
  const allowed = new Set(allowedIds);
  const remoteAllowed = REMOTE_COLLECTORS.filter(collector => allowed.has(collector.id));
  return resources.filter(resource => remoteAllowed.some(collector => collector.supports(resource)));
}

/** 工具说明按采集器聚合：每个采集器只描述自己的操作与边界；传入 resources / allowedIds 时仅保留当前场景与环境需要的采集器。 */
export function toolDescription(resources?: readonly Resource[], allowedIds?: readonly string[]): string {
  const list = activeCollectors(resources, allowedIds);
  return `Collect bounded read-only evidence (all read-only calls in the same turn run concurrently). Inventory is pre-loaded in the first turn; call inventory only if you need to refresh. ${list.map(collector => collector.describeTool()).join(' ')}`;
}

/** 各模式共用的只读工具策略：直接取自采集器声明的 prompt 指南；传入 resources / allowedIds 时按当前场景与环境裁剪。 */
export function toolPolicyGuide(resources?: readonly Resource[], allowedIds?: readonly string[]): string {
  return activeCollectors(resources, allowedIds).map(collector => collector.describe()).filter(Boolean).join(' ');
}
