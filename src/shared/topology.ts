import { z } from 'zod';
import { environmentName } from './schemaPrimitives.js';

export const TOPOLOGY_MAX_NODES = 150;
export const TOPOLOGY_MAX_EDGES = 300;
export const TOPOLOGY_TIME_PRESETS = [15, 60, 360, 1440] as const;

export const topologyQueryInput = z.object({
  environment: environmentName.optional(),
  resourceId: z.uuid().optional(),
  layer: z.string().trim().min(1).max(60).default('GENERAL'),
  serviceIds: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  timeRangeMinutes: z.number().int().min(1).max(10_080).default(60),
  includeMetrics: z.boolean().default(true),
}).strict();

export type TopologyQueryInput = z.input<typeof topologyQueryInput>;

export type TopologyMetrics = {
  /** 每分钟调用次数（Calls Per Minute）。 */
  cpm?: number;
  /** 平均响应时间（毫秒）。 */
  respTimeMs?: number;
  /** 成功率百分比（0–100，已由 OAP 万分比归一化）。 */
  sla?: number;
};

export type TopologyNode = {
  id: string;
  name: string;
  type: string;
  isReal: boolean;
  metrics?: TopologyMetrics;
};

export type TopologyEdge = {
  id: string;
  source: string;
  target: string;
  components: string[];
  detectPoints: string[];
  metrics?: TopologyMetrics;
};

export type TopologyGraph = {
  projectId: string;
  environment: string;
  resourceId: string;
  resourceName: string;
  layer: string;
  range: { from: string; to: string };
  fetchedAt: string;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  metricsAvailable: boolean;
  warnings?: string[];
};
