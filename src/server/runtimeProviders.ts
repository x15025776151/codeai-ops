import type { Resource } from '../shared/contracts.js';
import { RUNTIME_PROVIDERS, runtimeActionNames, type RuntimeProviderId } from '../shared/runtime.js';

export type RuntimeResource = Extract<Resource, { kind: 'runtime' }>;

export type RuntimeContext = {
  resource: RuntimeResource;
  /** Direct host, or the local end of an SSH tunnel. */
  host: string;
  port: number;
  secret?: string;
  signal: AbortSignal;
};

export interface RuntimeProvider {
  readonly id: RuntimeProviderId;
  readonly label: string;
  validate(ctx: RuntimeContext): Promise<void>;
  status(ctx: RuntimeContext): Promise<string>;
  read(ctx: RuntimeContext, argument: string): Promise<string>;
}

const INDEX_LIMIT = 64 * 1024;
const PROFILE_LIMIT = 2 * 1024 * 1024;
const TEXT_LIMIT = 512 * 1024;
const TEXT_PREVIEW = 6000;

function authHeaders(ctx: RuntimeContext): Record<string, string> {
  if (ctx.resource.auth === 'none') return {};
  if (!ctx.secret) throw new Error(`${ctx.resource.auth === 'basic' ? 'Basic 认证' : 'Bearer 认证'}凭据缺失`);
  if (ctx.resource.auth === 'basic') {
    if (!ctx.resource.username) throw new Error('Basic 认证需要用户名');
    return { authorization: `Basic ${Buffer.from(`${ctx.resource.username}:${ctx.secret}`).toString('base64')}` };
  }
  return { authorization: `Bearer ${ctx.secret}` };
}

function profileUrl(ctx: RuntimeContext, profile: string, params: Record<string, string> = {}) {
  const host = ctx.host.includes(':') ? `[${ctx.host}]` : ctx.host;
  const base = ctx.resource.basePath.replace(/\/+$/, '');
  const url = new URL(`${ctx.resource.scheme}://${host}:${ctx.port}${base}/${profile}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

/** Fetches a bounded, read-only response. Redirects are refused so credentials never follow a Location. */
export async function fetchCapped(url: URL, headers: Record<string, string>, signal: AbortSignal, maxBytes: number) {
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
  if (!response.ok) throw new Error(`${url.pathname} returned HTTP ${response.status}`);
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.length) continue;
    const room = maxBytes - size;
    if (room <= 0) { truncated = true; break; }
    chunks.push(Buffer.from(value.subarray(0, room)));
    size += Math.min(value.length, room);
    if (value.length > room) { truncated = true; break; }
  }
  if (truncated) await reader.cancel().catch(() => undefined);
  const text = Buffer.concat(chunks).toString('utf8');
  return truncated ? `${text}\n[OUTPUT TRUNCATED]` : text;
}

export type GoHeapFunction = {
  function: string;
  inuseBytes: number; inuseObjects: number;
  allocBytes: number; allocObjects: number;
};

export type GoHeapSummary = {
  samples: number;
  inuseBytes: number; allocBytes: number;
  topInuse: GoHeapFunction[];
  topAlloc: GoHeapFunction[];
};

/**
 * Parses the legacy `?debug=1` heap/allocs text format. Records are aggregated by the first caller frame
 * that is not part of the Go runtime, which is where the allocation actually originated.
 */
export function parseGoHeapProfile(text: string, limit = 15): GoHeapSummary | null {
  const header = /^heap profile:\s*(\d+):\s*(\d+)\s*\[(\d+):\s*(\d+)\]/m.exec(text);
  const totals = new Map<string, GoHeapFunction>();
  const lines = text.split('\n');
  let samples = 0;
  for (let index = 0; index < lines.length; index++) {
    const record = /^(\d+):\s*(\d+)\s*\[(\d+):\s*(\d+)\]\s*@/.exec(lines[index]);
    if (!record) continue;
    samples++;
    let caller: string | undefined;
    let first: string | undefined;
    for (let next = index + 1; next < lines.length && lines[next].startsWith('#'); next++) {
      const frame = /^#\s+0x[0-9a-fA-F]+\s+(.+)$/.exec(lines[next]);
      const name = frame?.[1].replace(/\s*\+0x[0-9a-f]+.*$/, '').trim();
      if (!name) continue;
      first ??= name;
      if (!name.startsWith('runtime.')) { caller = name; break; }
    }
    const key = caller ?? first ?? '(unknown)';
    const entry = totals.get(key) ?? { function: key, inuseBytes: 0, inuseObjects: 0, allocBytes: 0, allocObjects: 0 };
    entry.inuseObjects += Number(record[1]);
    entry.inuseBytes += Number(record[2]);
    entry.allocObjects += Number(record[3]);
    entry.allocBytes += Number(record[4]);
    totals.set(key, entry);
  }
  if (!samples) return null;
  const all = [...totals.values()];
  return {
    samples,
    inuseBytes: header ? Number(header[2]) : all.reduce((sum, entry) => sum + entry.inuseBytes, 0),
    allocBytes: header ? Number(header[4]) : all.reduce((sum, entry) => sum + entry.allocBytes, 0),
    topInuse: [...all].sort((a, b) => b.inuseBytes - a.inuseBytes).slice(0, limit),
    topAlloc: [...all].sort((a, b) => b.allocBytes - a.allocBytes).slice(0, limit),
  };
}

function goroutineSummary(text: string) {
  const total = /goroutine profile: total (\d+)/.exec(text)?.[1];
  return { total: total ? Number(total) : undefined, preview: text.slice(0, TEXT_PREVIEW) };
}

export type PrometheusSample = { labels: Record<string, string>; value: number };
export type PrometheusFamily = { type?: string; samples: PrometheusSample[] };

/** 解析 Prometheus 文本格式：返回「指标名 → 样本列表」；忽略注释、时间戳与无法解析的行。 */
export function parsePrometheusText(text: string): Map<string, PrometheusFamily> {
  const families = new Map<string, PrometheusFamily>();
  const ensure = (name: string) => {
    let family = families.get(name);
    if (!family) { family = { samples: [] }; families.set(name, family); }
    return family;
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const typeMatch = /^#\s+TYPE\s+([a-zA-Z_:][a-zA-Z0-9_:]*)\s+(\S+)/.exec(line);
      if (typeMatch) ensure(typeMatch[1]).type = typeMatch[2];
      continue;
    }
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+([^\s]+)/.exec(line);
    if (!match) continue;
    const value = Number(match[3]);
    if (!Number.isFinite(value)) continue;
    const labels: Record<string, string> = {};
    if (match[2]) {
      const labelRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
      for (let found = labelRe.exec(match[2]); found; found = labelRe.exec(match[2])) {
        labels[found[1]] = found[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
      }
    }
    ensure(match[1]).samples.push({ labels, value });
  }
  return families;
}

export type HistogramStats = { p50?: number; p95?: number; p99?: number; count?: number; avg?: number };

export type VllmMetricsSummary = {
  models: string[];
  samples: {
    requestsRunning?: number;
    requestsWaiting?: number;
    requestsSwapped?: number;
    kvCacheUsagePerc?: number;
    preemptionsTotal?: number;
    requestSuccessTotal?: number;
    requestSuccessByReason?: Record<string, number>;
    promptTokensTotal?: number;
    generationTokensTotal?: number;
    ttftSeconds?: HistogramStats;
    tpotSeconds?: HistogramStats;
    e2eSeconds?: HistogramStats;
    processResidentMemoryBytes?: number;
    processCpuSecondsTotal?: number;
  };
  byModel: Array<{ model: string; requestsRunning?: number; requestsWaiting?: number; kvCacheUsagePerc?: number; preemptionsTotal?: number }>;
  absent: string[];
};

const VLLM_METRIC_ALIASES = {
  requestsRunning: ['vllm:num_requests_running'],
  requestsWaiting: ['vllm:num_requests_waiting'],
  requestsSwapped: ['vllm:num_requests_swapped'],
  // vLLM 新旧版本对 KV cache 使用率的命名不同
  kvCacheUsagePerc: ['vllm:gpu_cache_usage_perc', 'vllm:kv_cache_usage_perc'],
  preemptionsTotal: ['vllm:num_preemptions_total', 'vllm:num_preemptions'],
  requestSuccessTotal: ['vllm:request_success_total'],
  promptTokensTotal: ['vllm:prompt_tokens_total'],
  generationTokensTotal: ['vllm:generation_tokens_total'],
  processResidentMemoryBytes: ['process_resident_memory_bytes'],
  processCpuSecondsTotal: ['process_cpu_seconds_total'],
} as const;

const VLLM_HISTOGRAMS = {
  ttftSeconds: 'vllm:time_to_first_token_seconds',
  tpotSeconds: 'vllm:time_per_output_token_seconds',
  e2eSeconds: 'vllm:e2e_request_latency_seconds',
} as const;

const round4 = (value: number) => Math.round(value * 10000) / 10000;

function firstFamily(families: Map<string, PrometheusFamily>, names: readonly string[]): PrometheusFamily | undefined {
  for (const name of names) {
    const family = families.get(name);
    if (family?.samples.length) return family;
  }
  return undefined;
}

function familySum(family: PrometheusFamily) {
  return round4(family.samples.reduce((total, sample) => total + sample.value, 0));
}

function familyMax(family: PrometheusFamily) {
  return round4(Math.max(...family.samples.map(sample => sample.value)));
}

function valueForModel(family: PrometheusFamily | undefined, model: string, mode: 'sum' | 'max'): number | undefined {
  if (!family) return undefined;
  const matching = family.samples.filter(sample => sample.labels.model_name === model);
  if (!matching.length) return undefined;
  return mode === 'max'
    ? round4(Math.max(...matching.map(sample => sample.value)))
    : round4(matching.reduce((total, sample) => total + sample.value, 0));
}

function histogramStats(families: Map<string, PrometheusFamily>, base: string): HistogramStats | undefined {
  const bucketFamily = families.get(`${base}_bucket`);
  const countFamily = families.get(`${base}_count`);
  const sumFamily = families.get(`${base}_sum`);
  if (!bucketFamily?.samples.length && !countFamily?.samples.length) return undefined;
  const count = countFamily ? familySum(countFamily) : 0;
  const totalSum = sumFamily ? familySum(sumFamily) : undefined;
  const stats: HistogramStats = { count };
  if (totalSum !== undefined && count > 0) stats.avg = round4(totalSum / count);
  if (bucketFamily?.samples.length && count > 0) {
    const bucketTotals = new Map<number, number>();
    for (const sample of bucketFamily.samples) {
      const le = sample.labels.le === '+Inf' ? Infinity : Number(sample.labels.le);
      if (Number.isNaN(le)) continue;
      bucketTotals.set(le, (bucketTotals.get(le) ?? 0) + sample.value);
    }
    const buckets = [...bucketTotals.entries()].sort((a, b) => a[0] - b[0]);
    for (const [key, quantile] of [['p50', 0.5], ['p95', 0.95], ['p99', 0.99]] as const) {
      const target = quantile * count;
      const hit = buckets.find(([, cumulative]) => cumulative >= target);
      // 落进 +Inf 桶表示真实分位超过最大有限桶上界，不臆造数值
      if (hit && Number.isFinite(hit[0])) stats[key] = hit[0];
    }
  }
  return stats;
}

/** 把 vLLM /metrics 文本归纳为结构化摘要：排队、KV cache、抢占、吞吐、延迟分位与按模型分组。 */
export function summarizeVllmMetrics(text: string): VllmMetricsSummary {
  const families = parsePrometheusText(text);
  const models = new Set<string>();
  for (const names of Object.values(VLLM_METRIC_ALIASES)) {
    const family = firstFamily(families, names);
    for (const sample of family?.samples ?? []) {
      const model = sample.labels.model_name ?? sample.labels.model;
      if (model) models.add(model);
    }
  }
  for (const base of Object.values(VLLM_HISTOGRAMS)) {
    for (const sample of families.get(`${base}_bucket`)?.samples ?? []) {
      const model = sample.labels.model_name ?? sample.labels.model;
      if (model) models.add(model);
    }
  }
  const modelList = [...models].sort().slice(0, 20);
  const samples: VllmMetricsSummary['samples'] = {};
  const absent: string[] = [];
  for (const [field, names] of Object.entries(VLLM_METRIC_ALIASES)) {
    const family = firstFamily(families, names);
    if (!family) { absent.push(field); continue; }
    const value = field === 'kvCacheUsagePerc' ? familyMax(family) : familySum(family);
    (samples as Record<string, number>)[field] = value;
  }
  const successFamily = firstFamily(families, VLLM_METRIC_ALIASES.requestSuccessTotal);
  if (successFamily?.samples.some(sample => sample.labels.finished_reason)) {
    const byReason: Record<string, number> = {};
    for (const sample of successFamily.samples) {
      const reason = sample.labels.finished_reason ?? 'unknown';
      byReason[reason] = round4((byReason[reason] ?? 0) + sample.value);
    }
    samples.requestSuccessByReason = byReason;
  }
  for (const [field, base] of Object.entries(VLLM_HISTOGRAMS)) {
    const stats = histogramStats(families, base);
    if (stats) (samples as Record<string, unknown>)[field] = stats;
    else absent.push(field);
  }
  const byModel = modelList.map(model => {
    const entry: VllmMetricsSummary['byModel'][number] = { model };
    const running = valueForModel(firstFamily(families, VLLM_METRIC_ALIASES.requestsRunning), model, 'sum');
    if (running !== undefined) entry.requestsRunning = running;
    const waiting = valueForModel(firstFamily(families, VLLM_METRIC_ALIASES.requestsWaiting), model, 'sum');
    if (waiting !== undefined) entry.requestsWaiting = waiting;
    const kv = valueForModel(firstFamily(families, VLLM_METRIC_ALIASES.kvCacheUsagePerc), model, 'max');
    if (kv !== undefined) entry.kvCacheUsagePerc = kv;
    const preemptions = valueForModel(firstFamily(families, VLLM_METRIC_ALIASES.preemptionsTotal), model, 'sum');
    if (preemptions !== undefined) entry.preemptionsTotal = preemptions;
    return entry;
  }).filter(entry => Object.keys(entry).length > 1);
  return { models: modelList, samples, byModel, absent };
}

function metricsUrl(ctx: RuntimeContext) {
  const host = ctx.host.includes(':') ? `[${ctx.host}]` : ctx.host;
  const base = ctx.resource.basePath.replace(/\/+$/, '') || '/metrics';
  return new URL(`${ctx.resource.scheme}://${host}:${ctx.port}${base}`);
}

const VLLM_SUMMARY_LIMIT = 15 * 1024;
const VLLM_METRICS_FETCH_LIMIT = 2 * 1024 * 1024;

const vllmMetricsProvider: RuntimeProvider = {
  id: 'vllm-metrics',
  label: RUNTIME_PROVIDERS['vllm-metrics'].label,

  async validate(ctx) {
    const text = await fetchCapped(metricsUrl(ctx), authHeaders(ctx), ctx.signal, VLLM_METRICS_FETCH_LIMIT);
    if (/<html/i.test(text) || !(/^# HELP/m.test(text) || /^vllm[:_]/m.test(text))) {
      throw new Error('响应不是 Prometheus 指标文本（请确认 basePath 指向 vLLM 的 /metrics）');
    }
  },

  async status(ctx) {
    const url = metricsUrl(ctx);
    const text = await fetchCapped(url, authHeaders(ctx), ctx.signal, VLLM_METRICS_FETCH_LIMIT);
    const families = parsePrometheusText(text);
    const summary = summarizeVllmMetrics(text);
    const absent = new Set(summary.absent);
    return JSON.stringify({
      provider: 'vllm-metrics',
      endpoint: url.toString(),
      familyCount: families.size,
      keyMetricsPresent: Object.keys(summary.samples).filter(key => !absent.has(key)),
      bytes: text.length,
    });
  },

  async read(ctx, argument) {
    const tokens = argument.trim().split(/\s+/).filter(Boolean);
    const actions = runtimeActionNames('vllm-metrics');
    if (tokens.length !== 1) throw new Error(`runtime_read expects exactly one action. Actions: ${actions.join(', ')}`);
    const action = tokens[0];
    if (!actions.includes(action)) throw new Error(`Unknown runtime action "${action}". Actions: ${actions.join(', ')}`);
    const url = metricsUrl(ctx);
    const text = await fetchCapped(url, authHeaders(ctx), ctx.signal, VLLM_METRICS_FETCH_LIMIT);
    const payload: Record<string, unknown> = { provider: 'vllm-metrics', endpoint: url.toString(), ...summarizeVllmMetrics(text) };
    let json = JSON.stringify(payload);
    if (json.length > VLLM_SUMMARY_LIMIT) {
      payload.byModel = [];
      payload.note = 'byModel omitted due to size';
      json = JSON.stringify(payload);
    }
    return json;
  },
};

const goPprofProvider: RuntimeProvider = {
  id: 'go-pprof',
  label: RUNTIME_PROVIDERS['go-pprof'].label,

  async validate(ctx) {
    const text = await fetchCapped(profileUrl(ctx, ''), authHeaders(ctx), ctx.signal, INDEX_LIMIT);
    if (!/pprof/i.test(text)) throw new Error('端点响应不包含 pprof 索引内容，请确认 basePath 指向 Go 的 /debug/pprof/');
  },

  async status(ctx) {
    const text = await fetchCapped(profileUrl(ctx, ''), authHeaders(ctx), ctx.signal, INDEX_LIMIT);
    return JSON.stringify({
      provider: 'go-pprof',
      endpoint: profileUrl(ctx, '').toString().replace(/\/$/, ''),
      availableActions: runtimeActionNames('go-pprof').filter(action => text.includes(action)),
      indexPreview: text.slice(0, 1500),
    });
  },

  async read(ctx, argument) {
    const tokens = argument.trim().split(/\s+/).filter(Boolean);
    const actions = runtimeActionNames('go-pprof');
    if (tokens.length !== 1) throw new Error(`runtime_read expects exactly one action. Actions: ${actions.join(', ')}`);
    const action = tokens[0];
    if (!actions.includes(action)) throw new Error(`Unknown runtime action "${action}". Actions: ${actions.join(', ')}`);
    const headers = authHeaders(ctx);
    if (action === 'heap' || action === 'allocs') {
      const text = await fetchCapped(profileUrl(ctx, action, { debug: '1' }), headers, ctx.signal, PROFILE_LIMIT);
      const summary = parseGoHeapProfile(text);
      if (!summary) return JSON.stringify({ profile: action, note: 'Could not parse the sampled profile; raw preview follows.', preview: text.slice(0, TEXT_PREVIEW) });
      return JSON.stringify({
        profile: action, unit: 'bytes',
        samples: summary.samples, inuseBytes: summary.inuseBytes, allocBytes: summary.allocBytes,
        topInuse: summary.topInuse, topAlloc: summary.topAlloc,
        note: 'Sampled data: compare in-use against allocated before concluding a leak.',
      });
    }
    const text = await fetchCapped(profileUrl(ctx, action, { debug: '1' }), headers, ctx.signal, TEXT_LIMIT);
    return JSON.stringify(action === 'goroutine' ? goroutineSummary(text) : { preview: text.slice(0, TEXT_PREVIEW) });
  },
};

const providers: Record<RuntimeProviderId, RuntimeProvider> = {
  'go-pprof': goPprofProvider,
  'vllm-metrics': vllmMetricsProvider,
};

export function getRuntimeProvider(id: RuntimeProviderId): RuntimeProvider {
  const provider = providers[id];
  if (!provider) throw new Error(`Unsupported runtime provider: ${id}`);
  return provider;
}
