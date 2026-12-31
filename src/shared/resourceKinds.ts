import { DOCKER_DEFAULT_SOCKET_PATH, type Resource } from './contracts.js';
import type { K8sApiType } from './kubernetes.js';
import type { RuntimeProviderId } from './runtime.js';

export { DOCKER_DEFAULT_SOCKET_PATH };

/** 环境管理表单支持的资源类型顺序。 */
export const RESOURCE_KINDS = ['ssh', 'mysql', 'postgresql', 'redis', 'runtime', 'kubernetes', 'docker', 'http', 'nginx', 'grafana', 'skywalking', 'prometheus', 'kafka'] as const satisfies readonly Resource['kind'][];
export const SQL_RESOURCE_KINDS: readonly Resource['kind'][] = ['mysql', 'postgresql'];
export const isSqlResource = (resource: Pick<Resource, 'kind'>) => SQL_RESOURCE_KINDS.includes(resource.kind);

/** 各资源类型在环境管理表单中的默认端口。 */
export const RESOURCE_DEFAULT_PORTS: Record<Resource['kind'], number> = {
  ssh: 22,
  mysql: 3306,
  postgresql: 5432,
  redis: 6379,
  runtime: 6060,
  kubernetes: 443,
  docker: 2375,
  http: 443,
  nginx: 22,
  /** grafana 用 baseUrl 连接，表单不显示端口输入；此值只为满足类型完整性。 */
  grafana: 3000,
  /** skywalking 用 baseUrl 连接 OAP，表单不显示端口输入；此值只为满足类型完整性。 */
  skywalking: 12800,
  /** prometheus 用 baseUrl 连接，表单不显示端口输入；此值只为满足类型完整性。 */
  prometheus: 9090,
  kafka: 9092,
};

/** 资源表单的初始默认值（重置表单与首次渲染共用）。 */
export const RESOURCE_FORM_DEFAULTS = {
  kind: 'ssh' as Resource['kind'],
  provider: 'go-pprof' as RuntimeProviderId,
  scheme: 'http' as 'http' | 'https',
  auth: 'none' as 'none' | 'basic' | 'bearer',
  api: 'dashboard' as K8sApiType,
  namespace: 'default',
  dockerTransport: 'socket' as 'socket' | 'tcp',
};
