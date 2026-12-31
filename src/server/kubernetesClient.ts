import http from 'node:http';
import https from 'node:https';
import type { Resource } from '../shared/contracts.js';
import type { K8sApiType } from '../shared/kubernetes.js';
import { describeK8sReadActions, k8sReadActionNames } from '../shared/kubernetes.js';
import { validateGrepPattern } from './containerLogScript.js';
import { readContainerLogFile, type K8sConnection } from './kubernetesExec.js';

export type { K8sConnection } from './kubernetesExec.js';

export type KubernetesResource = Extract<Resource, { kind: 'kubernetes' }>;

export type K8sResponse = { status: number; contentType: string; text: string };

export class K8sHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const JSON_LIMIT = 512 * 1024;
const LOG_LIMIT = 256 * 1024;
const LOG_OUTPUT_LIMIT = 32 * 1024;
const LIST_LIMIT = 100;
const NODE_LIMIT = 200;
const REQUEST_TIMEOUT_MS = 8000;
const K8S_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const CONTAINER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

const apiOf = (conn: K8sConnection): K8sApiType => conn.api ?? 'dashboard';
const backendName = (conn: K8sConnection) => apiOf(conn) === 'apiserver' ? 'kube-apiserver' : 'Dashboard';

/** Pod 属于某工作负载：名称相同，或为 `<workload>-...`（Deployment 的 `<name>-<rsHash>-<suffix>`、StatefulSet 的 `<name>-0` 等）。 */
function matchesWorkload(name: string, workloads: readonly string[]) {
  return workloads.some(workload => name === workload || name.startsWith(`${workload}-`));
}

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const asString = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const asNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
/** 列表响应：Dashboard 用 { pods/deployments/... }，kube-apiserver 用 Kubernetes List 的 { items }。 */
const listOf = (json: Json, key: string): unknown[] => Array.isArray(json[key]) ? json[key] as unknown[] : asArray(json.items);

function buildPath(basePath: string, pathSuffix: string, query?: Record<string, string>) {
  const base = basePath.replace(/\/+$/, '');
  const search = query && Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : '';
  return `${base}${pathSuffix}${search}`;
}

/** Bounded read-only GET against the Kubernetes backend API. Redirects are refused so the token never follows a Location. */
export function k8sGet(conn: K8sConnection, pathSuffix: string, query: Record<string, string> | undefined, maxBytes: number): Promise<K8sResponse> {
  conn.signal.throwIfAborted();
  const backend = backendName(conn);
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.any([conn.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const options: https.RequestOptions = {
      host: conn.host,
      port: conn.port,
      path: buildPath(conn.basePath, pathSuffix, query),
      method: 'GET',
      headers: { Authorization: `Bearer ${conn.token}`, Accept: 'application/json, text/plain;q=0.9' },
      signal,
    };
    if (conn.scheme === 'https') {
      options.ca = conn.caCert ? [conn.caCert] : undefined;
      options.servername = conn.tlsServerName;
    }
    const request = (conn.scheme === 'https' ? https : http).request(options, response => {
      const status = response.statusCode ?? 0;
      const contentType = String(response.headers['content-type'] ?? '');
      const rejectStatus = (error: Error) => { response.resume(); reject(error); };
      if (status >= 300 && status < 400) { rejectStatus(new Error(`${backend} 返回重定向（HTTP 3xx），已拒绝以防止 Token 外带`)); return; }
      if (status === 401) { rejectStatus(new K8sHttpError(status, `${backend} 返回 401：Token 无效或已过期，请重新获取 Token`)); return; }
      if (status === 403) { rejectStatus(new K8sHttpError(status, `Token 无权访问该资源（RBAC 权限不足）`)); return; }
      if (status === 404) { rejectStatus(new K8sHttpError(status, `资源不存在或 ${backend} 不支持该路径（HTTP 404）`)); return; }
      if (status < 200 || status >= 300) { rejectStatus(new K8sHttpError(status, `${backend} 返回 HTTP ${status}`)); return; }
      if (contentType.includes('text/html')) { rejectStatus(new Error(`${backend} 返回登录页 HTML，Token 未被接受或 URL/basePath 指向登录页`)); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = (truncated: boolean) => resolve({
        status,
        contentType,
        text: `${Buffer.concat(chunks).toString('utf8')}${truncated ? '\n[OUTPUT TRUNCATED]' : ''}`,
      });
      response.on('data', (data: Buffer) => {
        const room = maxBytes - size;
        if (room <= 0) { response.destroy(); finish(true); return; }
        const slice = data.length > room ? data.subarray(0, room) : data;
        chunks.push(slice);
        size += slice.length;
        if (data.length > room) { response.destroy(); finish(true); }
      });
      response.on('end', () => finish(false));
      response.on('error', reject);
    });
    request.on('error', error => {
      const name = (error as NodeJS.ErrnoException).name;
      if (name === 'TimeoutError' || name === 'AbortError') reject(new Error(`请求 ${backend} 超时或已取消`));
      else reject(error);
    });
    request.end();
  });
}

function parseJson(text: string, conn?: K8sConnection): Json {
  try {
    const parsed: unknown = JSON.parse(text.replace(/\n\[OUTPUT TRUNCATED\]$/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Json;
  } catch { /* fall through */ }
  throw new Error(`${conn ? backendName(conn) : 'Kubernetes'} 响应不是有效 JSON（可能被截断或接口版本不兼容）`);
}

function podPhase(pod: Json) {
  if (typeof pod.status === 'string') return pod.status;
  const status = asObject(pod.status);
  return asString(status.phase) ?? asString(asObject(pod.podStatus).status) ?? asString(pod.phase);
}

function podNode(pod: Json) {
  return asString(pod.nodeName) ?? asString(asObject(pod.spec).nodeName);
}

function podImages(pod: Json) {
  const images = asArray(pod.containerImages).filter((image): image is string => typeof image === 'string');
  if (images.length) return images;
  return asArray(asObject(pod.spec).containers).map(container => asString(asObject(container).image)).filter((image): image is string => !!image);
}

function podContainers(pod: Json) {
  return asArray(asObject(pod.status).containerStatuses ?? pod.containerStatuses).map(asObject);
}

function podRestarts(pod: Json) {
  const direct = asNumber(pod.restarts);
  if (direct !== undefined) return direct;
  return podContainers(pod).reduce((sum, container) => sum + (asNumber(container.restartCount) ?? 0), 0);
}

function describePod(raw: unknown) {
  const pod = asObject(raw);
  const meta = asObject(pod.objectMeta ?? pod.metadata);
  const status = asObject(pod.status);
  const phase = podPhase(pod) ?? 'Unknown';
  const reason = asString(asObject(pod.podStatus).reason) ?? asString(status.reason);
  const containers = podContainers(pod);
  const ready = containers.length ? `${containers.filter(container => container.ready === true).length}/${containers.length}` : undefined;
  const waiting = containers.map(container => asString(asObject(asObject(container.state).waiting).reason)).find(Boolean);
  const lastTerminated = containers.map(container => asObject(asObject(container.lastState).terminated)).find(entry => asString(entry.reason));
  const restarts = podRestarts(pod);
  const abnormal = (phase !== 'Running' && phase !== 'Succeeded') || restarts > 0 || !!waiting || !!lastTerminated;
  return {
    name: asString(meta.name) ?? asString(pod.name) ?? '(unknown)',
    phase,
    ...(reason ? { reason } : {}),
    ...(ready ? { ready } : {}),
    restarts,
    ...(waiting ? { waiting } : {}),
    ...(lastTerminated ? { lastTerminated: asString(lastTerminated.reason), lastExitCode: asNumber(lastTerminated.exitCode) } : {}),
    ...(podNode(pod) ? { node: podNode(pod) } : {}),
    images: podImages(pod),
    abnormal,
  };
}

export function summarizePods(text: string, workloads: readonly string[] = []): string {
  const json = parseJson(text);
  const all = listOf(json, 'pods').map(describePod);
  const list = workloads.length ? all.filter(pod => matchesWorkload(pod.name, workloads)) : all;
  const sorted = [...list].sort((a, b) => Number(b.abnormal) - Number(a.abnormal));
  return JSON.stringify({
    ...(workloads.length ? { workloads, namespaceTotal: all.length } : {}),
    total: list.length,
    abnormal: list.filter(pod => pod.abnormal).length,
    pods: sorted.slice(0, LIST_LIMIT).map(pod => { const { abnormal: _abnormal, ...view } = pod; return view; }),
    ...(list.length > LIST_LIMIT ? { note: `showing ${LIST_LIMIT} of ${list.length} pods, abnormal first` } : {}),
    ...(workloads.length && !list.length && all.length
      ? { note: `no pods matched workloads filter; pods present in namespace: ${all.slice(0, 20).map(pod => pod.name).join(', ')}` }
      : {}),
  });
}

function summarizeContainer(entry: unknown, specContainers: unknown[]) {
  const container = asObject(entry);
  const spec = specContainers.map(asObject).find(item => asString(item.name) === asString(container.name)) ?? {};
  const state = asObject(container.state);
  const lastState = asObject(container.lastState);
  const waiting = asObject(state.waiting ?? container.waiting);
  const terminated = asObject(state.terminated ?? container.terminated);
  const lastTerminatedRaw = Object.keys(asObject(lastState.terminated)).length ? asObject(lastState.terminated) : asObject(container.lastTerminated);
  const resources = asObject(container.resources ?? spec.resources);
  const limits = asObject(resources.limits);
  const requests = asObject(resources.requests);
  const stateLabel = asString(waiting.reason) ?? asString(terminated.reason) ?? Object.keys(state)[0] ?? asString(container.status);
  const restarts = asNumber(container.restartCount ?? container.restarts);
  return {
    name: asString(container.name),
    image: asString(container.image) ?? asString(spec.image),
    ...(typeof container.ready === 'boolean' ? { ready: container.ready } : {}),
    ...(restarts !== undefined ? { restarts } : {}),
    ...(stateLabel ? { state: stateLabel } : {}),
    ...(asString(waiting.reason) ? { waiting: asString(waiting.reason) } : {}),
    ...(asString(terminated.reason) ? { terminated: { reason: asString(terminated.reason), exitCode: asNumber(terminated.exitCode) } } : {}),
    ...(asString(lastTerminatedRaw.reason) ? { lastTerminated: { reason: asString(lastTerminatedRaw.reason), exitCode: asNumber(lastTerminatedRaw.exitCode) } } : {}),
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(Object.keys(requests).length ? { requests } : {}),
  };
}

export function summarizePodDetail(text: string): string {
  const pod = parseJson(text);
  const meta = asObject(pod.objectMeta ?? pod.metadata);
  const status = asObject(pod.status);
  const spec = asObject(pod.spec);
  const conditions = asArray(pod.conditions ?? status.conditions).map(entry => {
    const condition = asObject(entry);
    return {
      type: asString(condition.type),
      status: asString(condition.status),
      ...(asString(condition.reason) ? { reason: asString(condition.reason) } : {}),
      ...(asString(condition.message) ? { message: asString(condition.message) } : {}),
    };
  });
  const specContainers = asArray(spec.containers ?? pod.containers);
  const statusContainers = asArray(status.containerStatuses ?? pod.containerStatuses);
  const podIP = asString(pod.podIP) ?? asString(status.podIP);
  return JSON.stringify({
    name: asString(meta.name) ?? asString(pod.name),
    namespace: asString(meta.namespace) ?? asString(pod.namespace),
    phase: podPhase(pod),
    ...(podNode(pod) ? { node: podNode(pod) } : {}),
    ...(podIP ? { podIP } : {}),
    labels: asObject(meta.labels),
    conditions,
    containers: (statusContainers.length ? statusContainers : specContainers).map(entry => summarizeContainer(entry, specContainers)),
  });
}

function eventPod(event: Json) {
  return asString(asObject(event.involvedObject).name) ?? asString(event.involvedObjectName);
}

export function summarizeEvents(text: string, accept?: (involvedName: string | undefined) => boolean, scope: Record<string, unknown> = {}): string {
  const json = parseJson(text);
  const entries = listOf(json, 'events').map(entry => {
    const event = asObject(entry);
    const meta = asObject(event.objectMeta ?? event.metadata);
    const lastSeen = asString(event.lastSeen) ?? asString(event.lastTimestamp) ?? asString(event.eventTime) ?? asString(meta.creationTimestamp);
    const involvedName = eventPod(event);
    return {
      involvedName,
      item: {
        type: asString(event.type) ?? 'Normal',
        reason: asString(event.reason) ?? '',
        message: asString(event.message) ?? '',
        ...(asNumber(event.count) !== undefined ? { count: asNumber(event.count) } : {}),
        ...(lastSeen ? { lastSeen } : {}),
        ...(involvedName ? { pod: involvedName } : {}),
      },
    };
  }).filter(entry => !accept || accept(entry.involvedName));
  const ordered = [...entries].sort((a, b) => {
    if ((a.item.type === 'Warning') !== (b.item.type === 'Warning')) return a.item.type === 'Warning' ? -1 : 1;
    return (b.item.lastSeen ?? '').localeCompare(a.item.lastSeen ?? '');
  });
  return JSON.stringify({
    ...scope,
    total: entries.length,
    warnings: entries.filter(entry => entry.item.type === 'Warning').length,
    events: ordered.slice(0, LIST_LIMIT).map(entry => entry.item),
    ...(entries.length > LIST_LIMIT ? { note: `showing ${LIST_LIMIT} of ${entries.length} events, warnings first` } : {}),
  });
}

export function summarizeLogs(text: string, meta: { pod: string; container?: string; previous?: boolean; path?: string; kind?: 'log' }, truncatedBefore = text.length > LOG_OUTPUT_LIMIT): string {
  return JSON.stringify({ ...meta, truncatedBefore, log: truncatedBefore && text.length > LOG_OUTPUT_LIMIT ? text.slice(-LOG_OUTPUT_LIMIT) : text });
}

const GREP_MATCH_LIMIT = 50;

/** 对已抓取的日志文本按字面量（不区分大小写）过滤，保留最后 50 条命中，拼接结果限制在 LOG_OUTPUT_LIMIT 以内。 */
export function summarizeGreplogs(text: string, pattern: string, meta: { pod: string; container: string; previous: boolean }, truncatedBefore: boolean): string {
  const lines = text.replace(/\n\[OUTPUT TRUNCATED\]$/, '').split('\n').filter(Boolean);
  const needle = pattern.toLowerCase();
  const matches = lines.filter(line => line.toLowerCase().includes(needle));
  const shown = matches.slice(-GREP_MATCH_LIMIT);
  let log = shown.join('\n');
  let truncated = truncatedBefore;
  if (log.length > LOG_OUTPUT_LIMIT) { log = log.slice(-LOG_OUTPUT_LIMIT); truncated = true; }
  return JSON.stringify({ ...meta, pattern, scannedLines: lines.length, totalMatches: matches.length, shown: shown.length, truncated, log });
}

export function summarizeDeployments(text: string, workloads: readonly string[] = []): string {
  const json = parseJson(text);
  const all = listOf(json, 'deployments').map(entry => {
    const deployment = asObject(entry);
    const meta = asObject(deployment.objectMeta ?? deployment.metadata);
    const spec = asObject(deployment.spec);
    const status = asObject(deployment.status);
    const conditions = asArray(deployment.conditions ?? status.conditions).map(item => {
      const condition = asObject(item);
      return {
        type: asString(condition.type),
        status: asString(condition.status),
        ...(asString(condition.reason) ? { reason: asString(condition.reason) } : {}),
        ...(asString(condition.message) ? { message: asString(condition.message) } : {}),
      };
    });
    const images = asArray(deployment.containerImages).filter((image): image is string => typeof image === 'string');
    const replicas = asNumber(deployment.replicas) ?? asNumber(spec.replicas) ?? asNumber(status.replicas);
    const ready = asNumber(deployment.ready) ?? asNumber(status.readyReplicas);
    const available = asNumber(deployment.available) ?? asNumber(status.availableReplicas);
    const updated = asNumber(deployment.updated) ?? asNumber(status.updatedReplicas);
    return {
      name: asString(meta.name) ?? asString(deployment.name),
      ...(replicas !== undefined ? { desired: replicas } : {}),
      ...(ready !== undefined ? { ready } : {}),
      ...(available !== undefined ? { available } : {}),
      ...(updated !== undefined ? { updated } : {}),
      ...(typeof spec.paused === 'boolean' ? { paused: spec.paused } : {}),
      images: images.length ? images : asArray(asObject(asObject(spec.template).spec).containers).map(container => asString(asObject(container).image)).filter((image): image is string => !!image),
      ...(conditions.length ? { conditions } : {}),
    };
  });
  const list = workloads.length ? all.filter(deployment => workloads.includes(deployment.name ?? '')) : all;
  return JSON.stringify({
    ...(workloads.length ? { workloads, namespaceTotal: all.length } : {}),
    total: list.length,
    deployments: list.slice(0, LIST_LIMIT),
    ...(list.length > LIST_LIMIT ? { note: `showing ${LIST_LIMIT} of ${list.length} deployments` } : {}),
    ...(workloads.length && !list.length && all.length
      ? { note: `no deployments matched workloads filter; deployments present in namespace: ${all.slice(0, 20).map(deployment => deployment.name).join(', ')}` }
      : {}),
  });
}

export function summarizeNodes(text: string): string {
  const json = parseJson(text);
  const list = listOf(json, 'nodes').map(entry => {
    const node = asObject(entry);
    const meta = asObject(node.objectMeta ?? node.metadata);
    const spec = asObject(node.spec);
    const status = asObject(node.status);
    const conditions = asArray(status.conditions ?? node.conditions).map(asObject);
    const conditionStatus = (type: string) => asString(conditions.find(condition => asString(condition.type) === type)?.status);
    const ready = typeof node.ready === 'boolean' ? node.ready : conditionStatus('Ready') === 'True';
    const pressure = conditions
      .filter(condition => ['MemoryPressure', 'DiskPressure', 'PIDPressure'].includes(asString(condition.type) ?? '') && asString(condition.status) === 'True')
      .map(condition => asString(condition.type));
    const capacity = asObject(status.capacity);
    const nodeInfo = asObject(status.nodeInfo);
    const taints = asArray(spec.taints).map(taint => {
      const item = asObject(taint);
      return `${asString(item.key) ?? ''}${asString(item.effect) ? `:${asString(item.effect)}` : ''}`;
    }).filter(Boolean);
    return {
      name: asString(meta.name) ?? asString(node.name),
      ready,
      ...(spec.unschedulable === true ? { unschedulable: true } : {}),
      ...(pressure.length ? { pressure } : {}),
      ...(taints.length ? { taints } : {}),
      ...(asString(capacity.cpu) ? { capacityCpu: asString(capacity.cpu) } : {}),
      ...(asString(capacity.memory) ? { capacityMemory: asString(capacity.memory) } : {}),
      ...(asString(nodeInfo.kubeletVersion) ? { kubeletVersion: asString(nodeInfo.kubeletVersion) } : {}),
    };
  });
  return JSON.stringify({
    total: list.length,
    nodes: list.slice(0, NODE_LIMIT),
    ...(list.length > NODE_LIMIT ? { note: `showing ${NODE_LIMIT} of ${list.length} nodes` } : {}),
  });
}

function namespaceNames(text: string): string[] {
  return listOf(parseJson(text), 'namespaces').map(entry => {
    const item = asObject(entry);
    return asString(asObject(item.objectMeta ?? item.metadata).name) ?? asString(item.name);
  }).filter((name): name is string => !!name);
}

export function summarizeNamespaces(text: string): string {
  const names = namespaceNames(text);
  return JSON.stringify({ total: names.length, namespaces: names.slice(0, 200) });
}

const SUFFIX_MULTIPLIERS: Record<string, number> = {
  n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
};

/** 解析 Kubernetes quantity（如 100m / 250Mi / 1.5Gi / 1e9 / 128974848）。 */
export function parseQuantity(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)([a-zA-Z]*)$/.exec(value.trim());
  if (!match) return undefined;
  const multiplier = SUFFIX_MULTIPLIERS[match[2]];
  if (multiplier === undefined) return undefined;
  return Number(match[1]) * multiplier;
}

function formatCpu(milli: number) {
  return milli < 1000 ? `${Math.round(milli)}m` : `${Number((milli / 1000).toFixed(3))}`;
}

function formatMemory(bytes: number) {
  if (bytes >= 1024 ** 3) return `${Number((bytes / 1024 ** 3).toFixed(2))}Gi`;
  if (bytes >= 1024 ** 2) return `${Number((bytes / 1024 ** 2).toFixed(2))}Mi`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}Ki`;
  return `${Math.round(bytes)}`;
}

/** 汇总 apiserver PodMetrics 容器的 usage：返回规范化后的 { cpu, memory } 字符串。 */
export function aggregateMetricsUsage(usages: Array<{ cpu?: string; memory?: string }>) {
  let cpuMilli = 0;
  let memoryBytes = 0;
  let cpuOk = false;
  let memoryOk = false;
  for (const usage of usages) {
    const cpu = parseQuantity(usage.cpu);
    if (cpu !== undefined) { cpuMilli += cpu * 1000; cpuOk = true; }
    const memory = parseQuantity(usage.memory);
    if (memory !== undefined) { memoryBytes += memory; memoryOk = true; }
  }
  return {
    ...(cpuOk ? { cpu: formatCpu(cpuMilli) } : {}),
    ...(memoryOk ? { memory: formatMemory(memoryBytes) } : {}),
  };
}

function podMetricsName(raw: unknown) {
  const pod = asObject(raw);
  const meta = asObject(pod.objectMeta ?? pod.metadata);
  return asString(meta.name) ?? asString(pod.name);
}

/** Dashboard 与 kube-apiserver 的 metrics 响应归一化为 { pods: [{ name, cpu, memory }] } 或单个 { cpu, memory }。 */
export function summarizeMetrics(text: string, workloads: readonly string[] = []): string {
  const json = parseJson(text);
  const list = Array.isArray(json.items) ? json.items : Array.isArray(json.pods) ? json.pods : [];
  if (list.length) {
    const rows = list.map(entry => {
      const row = asObject(entry);
      const containers = asArray(row.containers).map(asObject);
      const aggregated = containers.length
        ? aggregateMetricsUsage(containers.map(container => ({ cpu: asString(asObject(container.usage).cpu), memory: asString(asObject(container.usage).memory) })))
        : { cpu: asString(asObject(row.metrics ?? row.usage).cpu), memory: asString(asObject(row.metrics ?? row.usage).memory) };
      return { name: podMetricsName(row), ...aggregated };
    });
    const matched = workloads.length ? rows.filter(row => row.name && matchesWorkload(row.name, workloads)) : rows;
    return JSON.stringify({
      ...(workloads.length ? { workloads, namespaceTotal: rows.length } : {}),
      pods: matched.slice(0, LIST_LIMIT),
      ...(workloads.length && !matched.length && rows.length
        ? { note: `no pods matched workloads filter; pods present in namespace: ${rows.slice(0, 20).map(row => row.name).join(', ')}` }
        : {}),
    });
  }
  const containers = asArray(json.containers).map(asObject);
  if (containers.length) {
    return JSON.stringify({
      ...(podMetricsName(json) ? { pod: podMetricsName(json) } : {}),
      ...aggregateMetricsUsage(containers.map(container => ({ cpu: asString(asObject(container.usage).cpu), memory: asString(asObject(container.usage).memory) }))),
    });
  }
  const usage = asObject(json.usage ?? json);
  if (usage.cpu !== undefined || usage.memory !== undefined) return JSON.stringify({ cpu: usage.cpu, memory: usage.memory });
  return JSON.stringify({ preview: text.slice(0, 4000) });
}

/** 后端路径模板：同一动作按 api 类型映射到固定路径，模型无法拼接任意 URL。 */
function apiPaths(api: K8sApiType, namespace: string) {
  const ns = encodeURIComponent(namespace);
  if (api === 'apiserver') {
    return {
      namespaces: '/api/v1/namespaces',
      pods: `/api/v1/namespaces/${ns}/pods`,
      pod: (pod: string) => `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(pod)}`,
      podLog: (pod: string) => `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(pod)}/log`,
      events: `/api/v1/namespaces/${ns}/events`,
      deployments: `/apis/apps/v1/namespaces/${ns}/deployments`,
      nodes: '/api/v1/nodes',
      metricsPod: (pod: string) => `/apis/metrics.k8s.io/v1beta1/namespaces/${ns}/pods/${encodeURIComponent(pod)}`,
      metricsList: `/apis/metrics.k8s.io/v1beta1/namespaces/${ns}/pods`,
    };
  }
  return {
    namespaces: '/api/v1/namespace',
    pods: `/api/v1/namespace/${ns}/pod`,
    pod: (pod: string) => `/api/v1/namespace/${ns}/pod/${encodeURIComponent(pod)}`,
    podLog: (pod: string) => `/api/v1/namespace/${ns}/pod/${encodeURIComponent(pod)}/log`,
    events: `/api/v1/namespace/${ns}/event`,
    deployments: `/api/v1/namespace/${ns}/deployment`,
    nodes: '/api/v1/node',
    metricsPod: (pod: string) => `/api/v1/metrics/namespace/${ns}/${encodeURIComponent(pod)}`,
    metricsList: `/api/v1/metrics/namespace/${ns}/pod`,
  };
}

export async function validateKubernetesEndpoint(conn: K8sConnection): Promise<void> {
  const api = apiOf(conn);
  if (api === 'apiserver') {
    const path = apiPaths(api, conn.namespace).pods;
    const response = await k8sGet(conn, path, { limit: '1' }, JSON_LIMIT);
    const json = parseJson(response.text, conn);
    if (!Array.isArray(json.items) && json.kind !== 'PodList') {
      throw new Error('kube-apiserver Pod 列表响应缺少 items，请确认 URL 指向 kube-apiserver（默认端口 6443）');
    }
    return;
  }
  const response = await k8sGet(conn, '/api/v1/namespace', undefined, JSON_LIMIT);
  const json = parseJson(response.text, conn);
  if (!Array.isArray(json.namespaces)) throw new Error('Dashboard /api/v1/namespace 响应缺少 namespaces 列表，请确认 URL 指向官方 Kubernetes Dashboard');
}

export async function collectKubernetesStatus(conn: K8sConnection, namespace: string, workloads: readonly string[] = []): Promise<string> {
  const api = apiOf(conn);
  const paths = apiPaths(api, namespace);
  const namespaces = namespaceNames((await k8sGet(conn, paths.namespaces, undefined, JSON_LIMIT)).text);
  const all = listOf(parseJson((await k8sGet(conn, paths.pods, undefined, JSON_LIMIT)).text), 'pods').map(describePod);
  const pods = workloads.length ? all.filter(pod => matchesWorkload(pod.name, workloads)) : all;
  return JSON.stringify({
    reachable: true,
    api,
    namespace,
    ...(workloads.length ? { workloads, namespacePodsTotal: all.length } : {}),
    namespacesCount: namespaces.length,
    namespaces: namespaces.slice(0, 50),
    pods: { total: pods.length, abnormal: pods.filter(pod => pod.abnormal).length },
  });
}

function requirePodName(value: string | undefined, workloads: readonly string[]) {
  if (!value || !K8S_NAME.test(value)) throw new Error(`Invalid pod name "${value ?? ''}". Provide a valid Kubernetes pod name`);
  if (workloads.length && !matchesWorkload(value, workloads)) {
    throw new Error(`Pod "${value}" is outside the configured workloads filter (${workloads.join(', ')}); pods of those workloads are named "<workload>-..."`);
  }
  return value;
}

/** Dispatches one whitelisted k8s_read action. Paths and query parameters are built server-side only. */
export async function readKubernetes(conn: K8sConnection, argument: string | undefined, namespace: string, workloads: readonly string[] = [], logFiles: readonly string[] = []): Promise<string> {
  const tokens = (argument ?? '').trim().split(/\s+/).filter(Boolean);
  const action = tokens[0] ?? '';
  if (!k8sReadActionNames().includes(action)) {
    throw new Error(`Unknown k8s action "${action}". Valid k8s_read actions: ${describeK8sReadActions()}`);
  }
  const args = tokens.slice(1);
  const api = apiOf(conn);
  const paths = apiPaths(api, namespace);
  const noArgs = () => { if (args.length) throw new Error(`k8s_read ${action} takes no argument`); };
  switch (action) {
    case 'namespaces': {
      noArgs();
      return summarizeNamespaces((await k8sGet(conn, paths.namespaces, undefined, JSON_LIMIT)).text);
    }
    case 'pods': {
      noArgs();
      return summarizePods((await k8sGet(conn, paths.pods, undefined, JSON_LIMIT)).text, workloads);
    }
    case 'pod': {
      if (args.length !== 1) throw new Error('k8s_read pod expects exactly one argument: <pod>');
      const pod = requirePodName(args[0], workloads);
      return summarizePodDetail((await k8sGet(conn, paths.pod(pod), undefined, JSON_LIMIT)).text);
    }
    case 'events': {
      if (args.length > 1) throw new Error('k8s_read events accepts at most one argument: [pod]');
      const pod = args[0] ? requirePodName(args[0], workloads) : undefined;
      const accept = pod
        ? (name: string | undefined) => name === pod
        : workloads.length ? (name: string | undefined) => !!name && matchesWorkload(name, workloads) : undefined;
      const scope = { ...(pod ? { pod } : {}), ...(workloads.length ? { workloads } : {}) };
      return summarizeEvents((await k8sGet(conn, paths.events, undefined, JSON_LIMIT)).text, accept, scope);
    }
    case 'logs': {
      if (args.length < 1 || args.length > 3) throw new Error('k8s_read logs expects: <pod> [container] [previous]');
      const pod = requirePodName(args[0], workloads);
      const container = args[1];
      if (container !== undefined && !CONTAINER_NAME.test(container)) throw new Error('Invalid container name; expected: logs <pod> [container] [previous]');
      if (args[2] !== undefined && args[2] !== 'previous') throw new Error('The third logs argument must be the literal "previous"');
      const previous = args[2] === 'previous';
      const query: Record<string, string> = { tailLines: '200' };
      if (container) query.container = container;
      if (previous) query.previous = 'true';
      const text = (await k8sGet(conn, paths.podLog(pod), query, LOG_LIMIT)).text;
      return summarizeLogs(text, { pod, ...(container ? { container } : {}), ...(previous ? { previous } : {}) });
    }
    case 'filelogs': {
      if (args.length !== 3) throw new Error('k8s_read filelogs expects: <pod> <container> <path>');
      const pod = requirePodName(args[0], workloads);
      const container = args[1];
      if (!CONTAINER_NAME.test(container)) throw new Error('Invalid container name; expected: filelogs <pod> <container> <path>');
      const logPath = args[2];
      const result = await readContainerLogFile(conn, { pod, container, path: logPath }, logFiles, conn.signal);
      if (result.kind === 'files') {
        const isArchive = result.source === 'archive';
        return JSON.stringify({
          kind: isArchive ? 'archive' : 'directory',
          pod,
          container,
          path: logPath,
          files: result.files,
          note: result.files.length
            ? (isArchive
              ? `"${logPath}" is an archive containing multiple files; call filelogs again with one of the archive::member paths in files`
              : `"${logPath}" is a directory; call filelogs again with one of the concrete file paths in files`)
            : (isArchive
              ? 'archive contains no regular files'
              : 'no regular files matched in this directory; check the logFiles allowlist of the kubernetes resource'),
        });
      }
      return summarizeLogs(result.text, { kind: 'log', pod, container, path: logPath }, result.truncated || result.text.length > LOG_OUTPUT_LIMIT);
    }
    case 'grepfilelogs': {
      if (args.length < 4) throw new Error('k8s_read grepfilelogs expects: <pod> <container> <path> <pattern...>');
      const pod = requirePodName(args[0], workloads);
      const container = args[1];
      if (!CONTAINER_NAME.test(container)) throw new Error('Invalid container name; expected: grepfilelogs <pod> <container> <path> <pattern...>');
      const logPath = args[2];
      const pattern = validateGrepPattern(args.slice(3).join(' '));
      const result = await readContainerLogFile(conn, { pod, container, path: logPath }, logFiles, conn.signal, { mode: 'grep', pattern });
      if (result.kind === 'files') {
        const isArchive = result.source === 'archive';
        return JSON.stringify({
          kind: isArchive ? 'archive' : 'directory',
          pod,
          container,
          path: logPath,
          files: result.files,
          note: result.files.length
            ? (isArchive
              ? `"${logPath}" is an archive containing multiple files; call grepfilelogs again with one of the archive::member paths in files`
              : `"${logPath}" is a directory; call grepfilelogs again with one of the concrete file paths in files`)
            : (isArchive
              ? 'archive contains no regular files'
              : 'no regular files matched in this directory; check the logFiles allowlist of the kubernetes resource'),
        });
      }
      const matchedLines = result.text ? result.text.split('\n').filter(Boolean).length : 0;
      return JSON.stringify({
        kind: 'grep', pod, container, path: logPath, pattern, matchedLines,
        truncated: result.truncated || result.text.length > LOG_OUTPUT_LIMIT,
        log: result.text,
        ...(matchedLines ? {} : { note: 'no matching lines' }),
      });
    }
    case 'greplogs': {
      if (args.length < 4) throw new Error('k8s_read greplogs expects: <pod> <container> <current|previous> <pattern...>');
      const pod = requirePodName(args[0], workloads);
      const container = args[1];
      if (!CONTAINER_NAME.test(container)) throw new Error('Invalid container name; expected: greplogs <pod> <container> <current|previous> <pattern...>');
      const which = args[2];
      if (which !== 'current' && which !== 'previous') throw new Error('greplogs log selection must be "current" or "previous"');
      const previous = which === 'previous';
      const pattern = validateGrepPattern(args.slice(3).join(' '));
      const query: Record<string, string> = { tailLines: '5000', container };
      if (previous) query.previous = 'true';
      const text = (await k8sGet(conn, paths.podLog(pod), query, LOG_LIMIT)).text;
      return summarizeGreplogs(text, pattern, { pod, container, previous }, text.endsWith('\n[OUTPUT TRUNCATED]'));
    }
    case 'deployments': {
      noArgs();
      return summarizeDeployments((await k8sGet(conn, paths.deployments, undefined, JSON_LIMIT)).text, workloads);
    }
    case 'nodes': {
      noArgs();
      return summarizeNodes((await k8sGet(conn, paths.nodes, undefined, JSON_LIMIT)).text);
    }
    case 'metrics': {
      if (args.length > 1) throw new Error('k8s_read metrics accepts at most one argument: [pod]');
      const pod = args[0] ? requirePodName(args[0], workloads) : undefined;
      const path = pod ? paths.metricsPod(pod) : paths.metricsList;
      try {
        return summarizeMetrics((await k8sGet(conn, path, undefined, JSON_LIMIT)).text, pod ? [] : workloads);
      } catch (error) {
        if (error instanceof K8sHttpError && (error.status === 404 || error.status === 503)) {
          throw new Error(`metrics 不可用（HTTP ${error.status}）：可能未安装 metrics-server 或 Dashboard 未启用 metrics 支持`);
        }
        throw error;
      }
    }
    default:
      throw new Error(`Unknown k8s action "${action}"`);
  }
}
