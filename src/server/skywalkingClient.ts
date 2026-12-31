import {
  TOPOLOGY_MAX_EDGES,
  TOPOLOGY_MAX_NODES,
  type Resource,
  type TopologyEdge,
  type TopologyGraph,
  type TopologyMetrics,
  type TopologyNode,
} from '../shared/contracts.js';
import { httpAuthHeaders, httpRequest } from './httpClient.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

export type SkywalkingResource = Extract<Resource, { kind: 'skywalking' }>;

export const STEP_MS = { MINUTE: 60_000, HOUR: 3_600_000, DAY: 86_400_000 } as const;

const GLOBAL_TOPOLOGY_WITH_LAYER_QUERY = `query skywalkingGlobalTopology($duration: Duration!, $layer: String!) {
  getGlobalTopology(duration: $duration, layer: $layer) {
    nodes { id name type isReal }
    calls { id source sourceComponents target targetComponents detectPoints }
  }
}`;

const GLOBAL_TOPOLOGY_LEGACY_QUERY = `query skywalkingGlobalTopologyLegacy($duration: Duration!) {
  getGlobalTopology(duration: $duration) {
    nodes { id name type isReal }
    calls { id source sourceComponents target targetComponents detectPoints }
  }
}`;

const SERVICES_TOPOLOGY_QUERY = `query skywalkingServicesTopology($serviceIds: [ID!]!, $duration: Duration!) {
  getServicesTopology(serviceIds: $serviceIds, duration: $duration) {
    nodes { id name type isReal }
    calls { id source sourceComponents target targetComponents detectPoints }
  }
}`;

const BATCH_METRICS_QUERY = `query skywalkingBatchMetrics($metric: BatchMetricConditions!, $duration: Duration!) {
  getValues(metric: $metric, duration: $duration) {
    values { id value }
  }
}`;

export function skywalkingGraphqlUrl(baseUrl: string): URL {
  const base = new URL(baseUrl);
  const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/graphql`);
  if (url.origin !== base.origin) throw new Error('SkyWalking 请求地址超出了配置的基础地址范围');
  return url;
}

/** GraphQL 响应解包：有 errors 抛出首个错误消息，缺 data 视为异常响应。 */
export function skywalkingData(payload: unknown): Record<string, unknown> {
  const body = (payload ?? {}) as { data?: unknown; errors?: unknown };
  if (Array.isArray(body.errors) && body.errors.length) {
    const first = body.errors[0] as { message?: unknown } | undefined;
    throw new Error(`SkyWalking GraphQL 查询失败：${typeof first?.message === 'string' ? first.message : '未知错误'}`);
  }
  if (!body.data || typeof body.data !== 'object') throw new Error('SkyWalking 返回缺少 data 字段');
  return body.data as Record<string, unknown>;
}

export async function callSkywalking(
  resource: SkywalkingResource,
  secret: string | undefined,
  signal: AbortSignal,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let response;
  try {
    response = await httpRequest({
      url: skywalkingGraphqlUrl(resource.baseUrl),
      method: 'POST',
      headers: httpAuthHeaders(resource.auth, secret),
      body: JSON.stringify({ query, variables }),
      signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      ...(resource.insecureTls ? { insecureTls: true } : {}),
      ...(resource.caCert ? { caCert: resource.caCert } : {}),
    });
  } catch (error) {
    throw new Error(`SkyWalking 请求失败：${error instanceof Error ? error.message : '未知错误'}`);
  }
  if (response.status >= 300 && response.status < 400) throw new Error('SkyWalking 返回重定向，已拒绝跟随');
  if (response.status === 401 || response.status === 403) {
    throw new Error(`SkyWalking 鉴权失败（HTTP ${response.status}）：请到环境配置中更新该 SkyWalking 资源的凭据`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`SkyWalking 返回 HTTP ${response.status}：${response.text.slice(0, 1000)}`);
  }
  let payload: unknown;
  try { payload = JSON.parse(response.text); }
  catch { throw new Error('SkyWalking 返回的不是合法的 JSON'); }
  return skywalkingData(payload);
}

/** OAP Duration 的 start/end 为 `yyyy-MM-dd HHmm` 墙钟字符串，按 OAP 服务端时区解析（默认 UTC）。 */
export function formatDuration(ms: number): string {
  const at = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}`;
}

export function stepForSpan(spanMs: number): 'MINUTE' | 'HOUR' | 'DAY' {
  if (spanMs <= 2 * 3_600_000) return 'MINUTE';
  if (spanMs <= 2 * 86_400_000) return 'HOUR';
  return 'DAY';
}

type RawTopology = {
  nodes?: Array<{ id?: unknown; name?: unknown; type?: unknown; isReal?: unknown }>;
  calls?: Array<{
    id?: unknown;
    source?: unknown;
    target?: unknown;
    sourceComponents?: unknown;
    targetComponents?: unknown;
    detectPoints?: unknown;
  }>;
};

async function fetchBatchMetricMap(
  resource: SkywalkingResource,
  secret: string | undefined,
  signal: AbortSignal,
  metricName: string,
  ids: string[],
  duration: { start: string; end: string; step: 'MINUTE' | 'HOUR' | 'DAY' },
): Promise<Map<string, number> | null> {
  if (!ids.length) return new Map();
  try {
    const data = await callSkywalking(resource, secret, signal, BATCH_METRICS_QUERY, {
      metric: { name: metricName, ids },
      duration,
    });
    const list = ((data.getValues as { values?: Array<{ id?: unknown; value?: unknown }> } | null)?.values ?? []);
    const map = new Map<string, number>();
    for (const item of list) {
      if (typeof item.id !== 'string') continue;
      const numeric = Number(item.value);
      if (Number.isFinite(numeric)) map.set(item.id, numeric);
    }
    return map;
  } catch {
    return null;
  }
}

function normalizeSla(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) return undefined;
  return raw > 100 ? Math.round((raw / 100) * 100) / 100 : Math.round(raw * 100) / 100;
}

export async function fetchSkywalkingTopology(
  resource: SkywalkingResource,
  secret: string | undefined,
  options: {
    projectId: string;
    environment: string;
    layer: string;
    serviceIds?: string[];
    fromMs: number;
    toMs: number;
    includeMetrics: boolean;
  },
  signal: AbortSignal,
): Promise<TopologyGraph> {
  const step = stepForSpan(options.toMs - options.fromMs);
  const duration = { start: formatDuration(options.fromMs), end: formatDuration(options.toMs), step };
  const warnings: string[] = [];

  let raw: RawTopology | undefined;
  if (options.serviceIds?.length) {
    const data = await callSkywalking(resource, secret, signal, SERVICES_TOPOLOGY_QUERY, {
      serviceIds: options.serviceIds,
      duration,
    });
    raw = data.getServicesTopology as RawTopology | undefined;
  } else {
    try {
      const data = await callSkywalking(resource, secret, signal, GLOBAL_TOPOLOGY_WITH_LAYER_QUERY, {
        duration,
        layer: options.layer,
      });
      raw = data.getGlobalTopology as RawTopology | undefined;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/unknown argument|layer|validation/i.test(msg)) {
        const data = await callSkywalking(resource, secret, signal, GLOBAL_TOPOLOGY_LEGACY_QUERY, { duration });
        raw = data.getGlobalTopology as RawTopology | undefined;
        warnings.push('当前 SkyWalking OAP 版本不支持按 layer 过滤全局拓扑，已回退查询默认全局拓扑');
      } else {
        throw error;
      }
    }
  }

  const rawNodes = Array.isArray(raw?.nodes) ? raw.nodes : [];
  const rawCalls = Array.isArray(raw?.calls) ? raw.calls : [];
  if (rawNodes.length > TOPOLOGY_MAX_NODES) {
    warnings.push(`节点总数 ${rawNodes.length} 超过展示上限 ${TOPOLOGY_MAX_NODES}，已裁剪`);
  }
  const nodes: TopologyNode[] = rawNodes.slice(0, TOPOLOGY_MAX_NODES).map(entry => ({
    id: String(entry.id ?? ''),
    name: String(entry.name ?? entry.id ?? 'unknown'),
    type: String(entry.type ?? 'Unknown'),
    isReal: entry.isReal === true,
  })).filter(entry => entry.id.length > 0);

  const allowedNodeIds = new Set(nodes.map(node => node.id));
  const filteredCalls = rawCalls.filter(call => allowedNodeIds.has(String(call.source ?? '')) && allowedNodeIds.has(String(call.target ?? '')));
  if (filteredCalls.length > TOPOLOGY_MAX_EDGES) {
    warnings.push(`调用边总数 ${filteredCalls.length} 超过展示上限 ${TOPOLOGY_MAX_EDGES}，已裁剪`);
  }
  const edges: TopologyEdge[] = filteredCalls.slice(0, TOPOLOGY_MAX_EDGES).map((call, idx) => {
    const source = String(call.source ?? '');
    const target = String(call.target ?? '');
    const sourceComps = Array.isArray(call.sourceComponents) ? call.sourceComponents.map(String) : [];
    const targetComps = Array.isArray(call.targetComponents) ? call.targetComponents.map(String) : [];
    const components = [...new Set([...sourceComps, ...targetComps].filter(Boolean))];
    const detectPoints = Array.isArray(call.detectPoints) ? call.detectPoints.map(String).filter(Boolean) : [];
    return {
      id: typeof call.id === 'string' && call.id ? call.id : `${source}->${target}#${idx}`,
      source,
      target,
      components,
      detectPoints,
    };
  });

  let metricsAvailable = false;
  if (options.includeMetrics && (nodes.length || edges.length)) {
    const realNodeIds = nodes.filter(node => node.isReal).map(node => node.id);
    const edgeIds = edges.map(edge => edge.id);
    const [nodeCpm, nodeResp, nodeSla, edgeCpm, edgeResp, edgeSla] = await Promise.all([
      fetchBatchMetricMap(resource, secret, signal, 'service_cpm', realNodeIds, duration),
      fetchBatchMetricMap(resource, secret, signal, 'service_resp_time', realNodeIds, duration),
      fetchBatchMetricMap(resource, secret, signal, 'service_sla', realNodeIds, duration),
      fetchBatchMetricMap(resource, secret, signal, 'service_relation_client_cpm', edgeIds, duration),
      fetchBatchMetricMap(resource, secret, signal, 'service_relation_client_resp_time', edgeIds, duration),
      fetchBatchMetricMap(resource, secret, signal, 'service_relation_client_call_sla', edgeIds, duration),
    ]);
    const anyMetric = [nodeCpm, nodeResp, nodeSla, edgeCpm, edgeResp, edgeSla].some(map => map && map.size > 0);
    metricsAvailable = anyMetric;
    if (!anyMetric && (realNodeIds.length > 0 || edgeIds.length > 0)) {
      warnings.push('未能从 OAP 获取批量节点/边指标，已仅展示拓扑结构');
    }
    for (const node of nodes) {
      const cpm = nodeCpm?.get(node.id);
      const respTimeMs = nodeResp?.get(node.id);
      const sla = normalizeSla(nodeSla?.get(node.id));
      const metrics: TopologyMetrics = {
        ...(cpm !== undefined ? { cpm } : {}),
        ...(respTimeMs !== undefined ? { respTimeMs } : {}),
        ...(sla !== undefined ? { sla } : {}),
      };
      if (Object.keys(metrics).length) node.metrics = metrics;
    }
    for (const edge of edges) {
      const cpm = edgeCpm?.get(edge.id);
      const respTimeMs = edgeResp?.get(edge.id);
      const sla = normalizeSla(edgeSla?.get(edge.id));
      const metrics: TopologyMetrics = {
        ...(cpm !== undefined ? { cpm } : {}),
        ...(respTimeMs !== undefined ? { respTimeMs } : {}),
        ...(sla !== undefined ? { sla } : {}),
      };
      if (Object.keys(metrics).length) edge.metrics = metrics;
    }
  }

  return {
    projectId: options.projectId,
    environment: options.environment,
    resourceId: resource.id,
    resourceName: resource.name,
    layer: options.layer,
    range: { from: new Date(options.fromMs).toISOString(), to: new Date(options.toMs).toISOString() },
    fetchedAt: new Date().toISOString(),
    nodes,
    edges,
    metricsAvailable,
    ...(warnings.length ? { warnings } : {}),
  };
}
