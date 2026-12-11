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
};

export function getRuntimeProvider(id: RuntimeProviderId): RuntimeProvider {
  const provider = providers[id];
  if (!provider) throw new Error(`Unsupported runtime provider: ${id}`);
  return provider;
}
