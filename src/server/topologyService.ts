import {
  DEFAULT_ENVIRONMENT,
  isResourceEnabled,
  normalizeEnvironmentName,
  type Project,
  type TopologyGraph,
} from '../shared/contracts.js';
import type { SecretStore } from './collectors/connection.js';
import { DomainError } from './projectService.js';
import { fetchSkywalkingTopology, type SkywalkingResource } from './skywalkingClient.js';

export type ProjectTopologyOptions = {
  environment?: string;
  resourceId?: string;
  layer: string;
  serviceIds?: string[];
  timeRangeMinutes: number;
  includeMetrics: boolean;
};

/** 定位项目环境内已启用的 SkyWalking 资源并拉取实时服务拓扑与批量指标。 */
export async function queryProjectTopology(
  project: Project,
  options: ProjectTopologyOptions,
  secrets: SecretStore,
  signal: AbortSignal,
): Promise<TopologyGraph> {
  const environment = options.environment ? normalizeEnvironmentName(options.environment) : undefined;
  const candidates = project.resources.filter((resource): resource is SkywalkingResource =>
    resource.kind === 'skywalking'
    && isResourceEnabled(resource)
    && (!environment || normalizeEnvironmentName(resource.environment ?? DEFAULT_ENVIRONMENT) === environment),
  );
  const target = options.resourceId
    ? candidates.find(resource => resource.id === options.resourceId)
    : candidates[0];
  if (!target) {
    throw new DomainError(404, options.resourceId
      ? '指定的 SkyWalking 资源不存在、未启用或不在当前资源组内'
      : '当前项目与资源组下尚未配置已启用的 SkyWalking 资源，请先在环境管理中添加');
  }
  const secret = target.auth === 'none' ? undefined : await secrets.get(target.id).catch(() => undefined);
  const toMs = Date.now();
  const fromMs = toMs - options.timeRangeMinutes * 60_000;
  return fetchSkywalkingTopology(target, secret, {
    projectId: project.id,
    environment: normalizeEnvironmentName(target.environment ?? DEFAULT_ENVIRONMENT),
    layer: options.layer,
    ...(options.serviceIds?.length ? { serviceIds: options.serviceIds } : {}),
    fromMs,
    toMs,
    includeMetrics: options.includeMetrics,
  }, signal);
}
