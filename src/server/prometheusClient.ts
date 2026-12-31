import {
  PROMETHEUS_MAX_POINTS,
  PROMETHEUS_MAX_SERIES,
  type Resource,
  type ResultTable,
} from '../shared/contracts.js';
import { httpAuthHeaders, httpRequest } from './httpClient.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const ALLOWED_PATH = /^\/api\/v1\/(status\/buildinfo|alerts|targets|labels|label\/[a-zA-Z_][a-zA-Z0-9_]*\/values|series|query|query_range)$/;

export type PrometheusResource = Extract<Resource, { kind: 'prometheus' }>;

export type PrometheusApiResponse = {
  status: 'success' | 'error';
  data?: unknown;
  errorType?: string;
  error?: string;
  warnings?: string[];
};

export function prometheusUrl(baseUrl: string, apiPath: string, query?: URLSearchParams): URL {
  if (!ALLOWED_PATH.test(apiPath)) {
    throw new Error(`Prometheus 只读护栏拒绝访问路径：${apiPath}`);
  }
  const base = new URL(baseUrl);
  const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${apiPath}`);
  if (url.origin !== base.origin) throw new Error('Prometheus 请求地址超出了配置的基础地址范围');
  if (query) {
    for (const [key, value] of query.entries()) url.searchParams.append(key, value);
  }
  return url;
}

export async function callPrometheus(
  resource: PrometheusResource,
  secret: string | undefined,
  signal: AbortSignal,
  options: {
    method: 'GET' | 'POST';
    path: string;
    query?: URLSearchParams;
    formBody?: URLSearchParams;
    timeoutMs?: number;
    maxBytes?: number;
  },
): Promise<{ status: number; body: PrometheusApiResponse }> {
  const headers: Record<string, string> = {
    ...(resource.headers ?? {}),
    ...httpAuthHeaders(resource.auth, secret),
  };
  let body: string | undefined;
  if (options.formBody) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = options.formBody.toString();
  }
  let response;
  try {
    response = await httpRequest({
      url: prometheusUrl(resource.baseUrl, options.path, options.query),
      method: options.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
      timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
      maxBytes: options.maxBytes ?? MAX_RESPONSE_BYTES,
      ...(resource.insecureTls ? { insecureTls: true } : {}),
      ...(resource.caCert ? { caCert: resource.caCert } : {}),
    });
  } catch (error) {
    throw new Error(`Prometheus 请求失败：${error instanceof Error ? error.message : '未知错误'}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error('Prometheus 返回重定向，已拒绝跟随');
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Prometheus 鉴权失败（HTTP ${response.status}）：请检查凭据或请求头配置`);
  }
  let parsed: PrometheusApiResponse;
  try {
    parsed = JSON.parse(response.text) as PrometheusApiResponse;
  } catch {
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Prometheus 返回 HTTP ${response.status}：${response.text.slice(0, 600)}`);
    }
    throw new Error('Prometheus 返回的不是合法的 JSON');
  }
  if (response.status < 200 || response.status >= 300 || parsed.status !== 'success') {
    const detail = parsed.error ? `${parsed.errorType ? `${parsed.errorType}: ` : ''}${parsed.error}` : response.text.slice(0, 600);
    throw new Error(`Prometheus 查询失败（HTTP ${response.status}）：${detail}`);
  }
  return { status: response.status, body: parsed };
}

/** 探活：优先 /api/v1/status/buildinfo；Thanos/VictoriaMetrics 等无此接口时回退只读 /api/v1/query?query=1。 */
export async function probePrometheus(resource: PrometheusResource, secret: string | undefined, signal: AbortSignal): Promise<{ detail: string }> {
  try {
    const { body } = await callPrometheus(resource, secret, signal, {
      method: 'GET',
      path: '/api/v1/status/buildinfo',
      timeoutMs: 12_000,
      maxBytes: 64 * 1024,
    });
    const info = (body.data ?? {}) as { version?: unknown };
    const version = typeof info.version === 'string' && info.version ? info.version : 'unknown';
    return { detail: `Prometheus 可达（版本 ${version}）` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('鉴权失败') || message.includes('重定向')) throw error;
    await callPrometheus(resource, secret, signal, {
      method: 'GET',
      path: '/api/v1/query',
      query: new URLSearchParams({ query: '1' }),
      timeoutMs: 12_000,
      maxBytes: 64 * 1024,
    });
    return { detail: 'Prometheus 兼容接口可达（PromQL 探活通过）' };
  }
}

export function clampStepSeconds(spanMs: number, requested?: number): number {
  const minStep = Math.max(1, Math.ceil(spanMs / 1000 / PROMETHEUS_MAX_POINTS));
  const defaultStep = Math.max(15, minStep);
  if (requested === undefined) return defaultStep;
  return Math.max(minStep, Math.min(86_400, Math.floor(requested)));
}

export function formatMetricSignature(metric: Record<string, string> | undefined, fallback: string): string {
  if (!metric || !Object.keys(metric).length) return fallback;
  const name = metric.__name__ ?? '';
  const labels = Object.entries(metric)
    .filter(([key]) => key !== '__name__')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`);
  if (!labels.length) return name || fallback;
  const formatted = `${name}{${labels.join(',')}}`;
  return formatted.length <= 180 ? formatted : `${formatted.slice(0, 177)}...`;
}

function parsePromNumber(raw: unknown): number | null {
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

/** 把 Prometheus query_range（matrix）或 instant query（vector / scalar）归一化为结构化 ResultTable。 */
export function prometheusDataToTable(data: unknown, note?: string): ResultTable {
  const payload = (data ?? {}) as { resultType?: string; result?: unknown };
  const resultType = payload.resultType;

  if (resultType === 'matrix') {
    const rawSeries = Array.isArray(payload.result) ? payload.result as Array<{ metric?: Record<string, string>; values?: Array<[number, string]> }> : [];
    let truncated = rawSeries.length > PROMETHEUS_MAX_SERIES;
    const selected = rawSeries.slice(0, PROMETHEUS_MAX_SERIES);
    const seenNames = new Map<string, number>();
    const series = selected.map((item, idx) => {
      const baseName = formatMetricSignature(item.metric, `series_${idx + 1}`);
      const count = (seenNames.get(baseName) ?? 0) + 1;
      seenNames.set(baseName, count);
      const colName = count === 1 ? baseName : `${baseName} #${count}`;
      const rawPoints = Array.isArray(item.values) ? item.values : [];
      if (rawPoints.length > PROMETHEUS_MAX_POINTS) truncated = true;
      const tail = rawPoints.slice(-PROMETHEUS_MAX_POINTS);
      const byTime = new Map<number, number | null>();
      for (const pair of tail) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        byTime.set(Math.round(Number(pair[0]) * 1000), parsePromNumber(pair[1]));
      }
      return { name: colName, byTime };
    });
    const times = [...new Set(series.flatMap(entry => [...entry.byTime.keys()]))].sort((a, b) => a - b);
    return {
      columns: [
        { name: 'time', type: 'time' },
        ...(series.length ? series.map(entry => ({ name: entry.name, type: 'number' as const })) : [{ name: 'value', type: 'number' as const }]),
      ],
      rows: series.length
        ? times.map(at => [at, ...series.map(entry => entry.byTime.get(at) ?? null)])
        : [],
      truncated,
      ...(note ? { note: note.slice(0, 1000) } : {}),
    };
  }

  if (resultType === 'vector') {
    const rawItems = Array.isArray(payload.result) ? payload.result as Array<{ metric?: Record<string, string>; value?: [number, string] }> : [];
    const truncated = rawItems.length > PROMETHEUS_MAX_POINTS;
    const selected = rawItems.slice(0, PROMETHEUS_MAX_POINTS);
    return {
      columns: [
        { name: 'series', type: 'string' },
        { name: 'value', type: 'number' },
        { name: 'time', type: 'time' },
      ],
      rows: selected.map((item, idx) => [
        formatMetricSignature(item.metric, `series_${idx + 1}`),
        Array.isArray(item.value) ? parsePromNumber(item.value[1]) : null,
        Array.isArray(item.value) ? Math.round(Number(item.value[0]) * 1000) : null,
      ]),
      truncated,
      ...(note ? { note: note.slice(0, 1000) } : {}),
    };
  }

  if (resultType === 'scalar' && Array.isArray(payload.result)) {
    const pair = payload.result as [number, string];
    return {
      columns: [{ name: 'time', type: 'time' }, { name: 'value', type: 'number' }],
      rows: [[Math.round(Number(pair[0]) * 1000), parsePromNumber(pair[1])]],
      truncated: false,
      ...(note ? { note: note.slice(0, 1000) } : {}),
    };
  }

  return {
    columns: [{ name: 'result', type: 'string' }],
    rows: [[JSON.stringify(payload.result ?? null).slice(0, 2000)]],
    truncated: false,
    ...(note ? { note: note.slice(0, 1000) } : {}),
  };
}
