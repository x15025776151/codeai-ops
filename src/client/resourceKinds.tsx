import type { ReactNode } from 'react';
import { Activity, BarChart3, Box, CircleDot, Database, Flame, Globe, Layers, Network, Server, Share2, TerminalSquare } from 'lucide-react';
import type { Resource } from '../shared/contracts.js';

type ResourceOf<K extends Resource['kind']> = Extract<Resource, { kind: K }>;
type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface ResourceKindUiSpec<K extends Resource['kind'] = Resource['kind']> {
  readonly labelKey: string;
  readonly badgeLabel: string;
  readonly badgeClass: string;
  icon(): ReactNode;
  formatEndpoint(resource: ResourceOf<K>, t: Translate, options?: { includeDockerSsh?: boolean }): string;
}

const hostPort = (resource: { host: string; port: number }) => `${resource.host}:${resource.port}`;

/**
 * 客户端资源类型 UI 注册表（编译期强制覆盖所有 Resource['kind']）：
 * 统一承载选项文案键、徽标样式、图标与端点展示，消除 EnvironmentsPage / ContextSidebar 重复分支。
 */
export const RESOURCE_KIND_UI: { [K in Resource['kind']]: ResourceKindUiSpec<K> } = {
  ssh: {
    labelKey: 'ops.environments.kindSsh',
    badgeLabel: 'SSH',
    badgeClass: 'bg-sky-50 text-sky-600 dark:bg-sky-500/10 dark:text-sky-400',
    icon: () => <TerminalSquare size={13} />,
    formatEndpoint: hostPort,
  },
  mysql: {
    labelKey: 'ops.environments.kindMysql',
    badgeLabel: 'MYSQL',
    badgeClass: 'bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400',
    icon: () => <Database size={13} />,
    formatEndpoint: hostPort,
  },
  postgresql: {
    labelKey: 'ops.environments.kindPostgresql',
    badgeLabel: 'POSTGRESQL',
    badgeClass: 'bg-violet-50 text-violet-600 dark:bg-violet-500/10 dark:text-violet-400',
    icon: () => <Database size={13} />,
    formatEndpoint: hostPort,
  },
  redis: {
    labelKey: 'ops.environments.kindRedis',
    badgeLabel: 'REDIS',
    badgeClass: 'bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400',
    icon: () => <CircleDot size={13} />,
    formatEndpoint: (resource, t) => resource.mode === 'cluster'
      ? `${t('ops.environments.redisClusterTag')} · ${resource.seeds[0].host}:${resource.seeds[0].port}${resource.seeds.length > 1 ? ` +${resource.seeds.length - 1}` : ''}`
      : hostPort(resource),
  },
  runtime: {
    labelKey: 'ops.environments.kindRuntime',
    badgeLabel: 'RUNTIME',
    badgeClass: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400',
    icon: () => <Activity size={13} />,
    formatEndpoint: hostPort,
  },
  kubernetes: {
    labelKey: 'ops.environments.kindKubernetes',
    badgeLabel: 'KUBERNETES',
    badgeClass: 'bg-blue-50 text-blue-600 dark:bg-blue-500/10 dark:text-blue-400',
    icon: () => <Server size={13} />,
    formatEndpoint: hostPort,
  },
  docker: {
    labelKey: 'ops.environments.kindDocker',
    badgeLabel: 'DOCKER',
    badgeClass: 'bg-cyan-50 text-cyan-600 dark:bg-cyan-500/10 dark:text-cyan-400',
    icon: () => <Box size={13} />,
    formatEndpoint: (resource, _t, options) => resource.transport === 'socket'
      ? `${resource.socketPath}${options?.includeDockerSsh && resource.ssh ? ` · ${resource.ssh.host}` : ''}`
      : hostPort(resource),
  },
  http: {
    labelKey: 'ops.environments.kindHttp',
    badgeLabel: 'HTTP',
    badgeClass: 'bg-teal-50 text-teal-600 dark:bg-teal-500/10 dark:text-teal-400',
    icon: () => <Globe size={13} />,
    formatEndpoint: resource => resource.baseUrl,
  },
  nginx: {
    labelKey: 'ops.environments.kindNginx',
    badgeLabel: 'NGINX',
    badgeClass: 'bg-lime-50 text-lime-600 dark:bg-lime-500/10 dark:text-lime-400',
    icon: () => <Network size={13} />,
    formatEndpoint: hostPort,
  },
  grafana: {
    labelKey: 'ops.environments.kindGrafana',
    badgeLabel: 'GRAFANA',
    badgeClass: 'bg-orange-50 text-orange-600 dark:bg-orange-500/10 dark:text-orange-400',
    icon: () => <BarChart3 size={13} />,
    formatEndpoint: resource => resource.baseUrl,
  },
  skywalking: {
    labelKey: 'ops.environments.kindSkywalking',
    badgeLabel: 'SKYWALKING',
    badgeClass: 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400',
    icon: () => <Share2 size={13} />,
    formatEndpoint: resource => resource.baseUrl,
  },
  prometheus: {
    labelKey: 'ops.environments.kindPrometheus',
    badgeLabel: 'PROMETHEUS',
    badgeClass: 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400',
    icon: () => <Flame size={13} />,
    formatEndpoint: resource => resource.baseUrl,
  },
  kafka: {
    labelKey: 'ops.environments.kindKafka',
    badgeLabel: 'KAFKA',
    badgeClass: 'bg-fuchsia-50 text-fuchsia-600 dark:bg-fuchsia-500/10 dark:text-fuchsia-400',
    icon: () => <Layers size={13} />,
    formatEndpoint: resource => `${resource.brokers[0].host}:${resource.brokers[0].port}${resource.brokers.length > 1 ? ` +${resource.brokers.length - 1}` : ''}`,
  },
};

export function formatResourceEndpoint(resource: Resource, t: Translate, options?: { includeDockerSsh?: boolean }): string {
  const formatter = RESOURCE_KIND_UI[resource.kind].formatEndpoint as ResourceKindUiSpec['formatEndpoint'];
  return formatter(resource as ResourceOf<Resource['kind']>, t, options);
}

export function renderResourceIcon(kind: Resource['kind']): ReactNode {
  return RESOURCE_KIND_UI[kind].icon();
}
