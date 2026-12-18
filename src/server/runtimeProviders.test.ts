import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { RuntimeContext } from './runtimeProviders.js';
import { fetchCapped, getRuntimeProvider, parseGoHeapProfile, summarizeVllmMetrics } from './runtimeProviders.js';

const HEAP = `heap profile: 3: 3000 [10: 9000] @ heap/1048576
2: 2048 [5: 5000] @ 0x1 0x2
#	0x1	runtime.mallocgc
#	0x2	main.(*Cache).Put+0x1f
1: 952 [5: 4000] @ 0x3
#	0x3	bytes.makeSlice+0x2a
`;

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void, run: (server: Server) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(server); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

function context(server: Server, overrides: Partial<RuntimeContext['resource']> = {}): RuntimeContext {
  const { port } = server.address() as AddressInfo;
  return {
    resource: { id: 'runtime', kind: 'runtime', name: 'go-api', host: '127.0.0.1', port, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'default', ...overrides },
    host: '127.0.0.1',
    port,
    signal: AbortSignal.timeout(5000),
  };
}

test('aggregates heap records by the first non-runtime caller frame', () => {
  const summary = parseGoHeapProfile(HEAP);
  assert.ok(summary);
  assert.equal(summary.samples, 2);
  assert.equal(summary.inuseBytes, 3000);
  assert.equal(summary.allocBytes, 9000);
  assert.equal(summary.topInuse[0].function, 'main.(*Cache).Put');
  assert.equal(summary.topInuse[0].inuseBytes, 2048);
  assert.equal(summary.topAlloc[0].allocBytes, 5000);
  assert.equal(summary.topInuse[1].function, 'bytes.makeSlice');
});

test('returns null when the text is not a heap profile', () => {
  assert.equal(parseGoHeapProfile('not a profile'), null);
  assert.equal(parseGoHeapProfile(''), null);
});

test('rejects unknown or multi-token actions before any request', async () => {
  const provider = getRuntimeProvider('go-pprof');
  const ctx = { resource: { id: 'x', kind: 'runtime', name: 'n', host: '127.0.0.1', port: 1, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'default' }, host: '127.0.0.1', port: 1, signal: AbortSignal.timeout(1000) } satisfies RuntimeContext;
  await assert.rejects(provider.read(ctx, 'cluster'), /Unknown runtime action/);
  await assert.rejects(provider.read(ctx, 'heap extra'), /exactly one action/);
  await assert.rejects(provider.read(ctx, ''), /exactly one action/);
});

test('validates the index, reads heap and goroutine, and sends credentials', async () => {
  const seen: string[] = [];
  await withServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization ?? '-'}`);
    if (req.url === '/debug/pprof/') res.end('<html><title>/debug/pprof/</title> heap allocs goroutine</html>');
    else if (req.url === '/debug/pprof/heap?debug=1') res.end(HEAP);
    else if (req.url === '/debug/pprof/goroutine?debug=1') res.end('goroutine profile: total 7\n\n1 @ 0x1\n#\t0x1\tmain.run\n');
    else { res.statusCode = 404; res.end('missing'); }
  }, async server => {
    const provider = getRuntimeProvider('go-pprof');
    const basic = context(server, { auth: 'basic', username: 'ops' });
    await provider.validate({ ...basic, secret: 'secret' });
    const heap = JSON.parse(await provider.read({ ...basic, secret: 'secret' }, 'heap'));
    assert.equal(heap.inuseBytes, 3000);
    assert.equal(heap.topInuse[0].function, 'main.(*Cache).Put');
    const goroutine = JSON.parse(await provider.read({ ...basic, secret: 'secret' }, 'goroutine'));
    assert.equal(goroutine.total, 7);
    assert.ok(seen.some(entry => entry.endsWith(`Basic ${Buffer.from('ops:secret').toString('base64')}`)));

    const bearer = context(server, { auth: 'bearer' });
    const status = JSON.parse(await provider.status({ ...bearer, secret: 'tok' }));
    assert.ok(status.availableActions.includes('heap'));
    assert.ok(seen.some(entry => entry.endsWith('Bearer tok')));
  });
});

test('rejects endpoints that are not a pprof index and reports HTTP status', async () => {
  await withServer((req, res) => {
    if (req.url === '/wrong/') res.end('<html>hello</html>');
    else { res.statusCode = 403; res.end('denied'); }
  }, async server => {
    const provider = getRuntimeProvider('go-pprof');
    await assert.rejects(provider.validate(context(server, { basePath: '/wrong' })), /pprof 索引/);
    await assert.rejects(provider.validate(context(server, { basePath: '/missing' })), /HTTP 403/);
  });
});

test('refuses redirects and caps oversized responses', async () => {
  await withServer((_req, res) => {
    res.statusCode = 302;
    res.setHeader('Location', 'http://example.com/steal');
    res.end();
  }, async server => {
    const { port } = server.address() as AddressInfo;
    await assert.rejects(fetchCapped(new URL(`http://127.0.0.1:${port}/debug/pprof/`), { authorization: 'Bearer x' }, AbortSignal.timeout(5000), 1024));
  });

  await withServer((_req, res) => { res.end('x'.repeat(20_000)); }, async server => {
    const { port } = server.address() as AddressInfo;
    const text = await fetchCapped(new URL(`http://127.0.0.1:${port}/big`), {}, AbortSignal.timeout(5000), 1024);
    assert.equal(text.length, 1024 + '\n[OUTPUT TRUNCATED]'.length);
    assert.ok(text.endsWith('[OUTPUT TRUNCATED]'));
  });
});

const VLLM_METRICS = `# HELP vllm:num_requests_running Number of requests currently running.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{model_name="qwen"} 2
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{model_name="qwen"} 5
# TYPE vllm:gpu_cache_usage_perc gauge
vllm:gpu_cache_usage_perc{model_name="qwen"} 0.82
# TYPE vllm:num_preemptions_total counter
vllm:num_preemptions_total{model_name="qwen"} 3
# TYPE vllm:request_success_total counter
vllm:request_success_total{finished_reason="stop",model_name="qwen"} 10
# TYPE vllm:prompt_tokens_total counter
vllm:prompt_tokens_total{model_name="qwen"} 1000
# TYPE process_resident_memory_bytes gauge
process_resident_memory_bytes 123456
# TYPE vllm:time_to_first_token_seconds histogram
vllm:time_to_first_token_seconds_bucket{le="0.1",model_name="qwen"} 4
vllm:time_to_first_token_seconds_bucket{le="0.5",model_name="qwen"} 9
vllm:time_to_first_token_seconds_bucket{le="1.0",model_name="qwen"} 10
vllm:time_to_first_token_seconds_bucket{le="+Inf",model_name="qwen"} 10
vllm:time_to_first_token_seconds_count{model_name="qwen"} 10
vllm:time_to_first_token_seconds_sum{model_name="qwen"} 2.0
`;

test('summarizeVllmMetrics aggregates queue, KV cache, latency percentiles and per-model values', () => {
  const summary = summarizeVllmMetrics(VLLM_METRICS);
  assert.deepEqual(summary.models, ['qwen']);
  assert.equal(summary.samples.requestsRunning, 2);
  assert.equal(summary.samples.requestsWaiting, 5);
  assert.equal(summary.samples.kvCacheUsagePerc, 0.82);
  assert.equal(summary.samples.preemptionsTotal, 3);
  assert.equal(summary.samples.requestSuccessTotal, 10);
  assert.deepEqual(summary.samples.requestSuccessByReason, { stop: 10 });
  assert.equal(summary.samples.promptTokensTotal, 1000);
  assert.equal(summary.samples.processResidentMemoryBytes, 123456);
  assert.equal(summary.samples.ttftSeconds?.p50, 0.5);
  assert.equal(summary.samples.ttftSeconds?.p95, 1);
  assert.equal(summary.samples.ttftSeconds?.p99, 1);
  assert.equal(summary.samples.ttftSeconds?.count, 10);
  assert.equal(summary.samples.ttftSeconds?.avg, 0.2);
  assert.equal(summary.byModel[0].model, 'qwen');
  assert.equal(summary.byModel[0].requestsWaiting, 5);
  assert.equal(summary.byModel[0].kvCacheUsagePerc, 0.82);
  for (const field of ['requestsSwapped', 'generationTokensTotal', 'tpotSeconds', 'e2eSeconds', 'processCpuSecondsTotal']) {
    assert.ok(summary.absent.includes(field), field);
  }
  assert.ok(!summary.absent.includes('ttftSeconds'));
});

test('summarizeVllmMetrics accepts the kv_cache_usage_perc alias and marks missing metrics absent', () => {
  const summary = summarizeVllmMetrics('# HELP vllm:kv_cache_usage_perc KV\n# TYPE vllm:kv_cache_usage_perc gauge\nvllm:kv_cache_usage_perc{model_name="qwen"} 0.4\nvllm:num_requests_waiting{model_name="qwen"} 1\n');
  assert.equal(summary.samples.kvCacheUsagePerc, 0.4);
  assert.ok(!summary.absent.includes('kvCacheUsagePerc'));
  assert.equal(summary.samples.requestsRunning, undefined);
  assert.ok(summary.absent.includes('requestsRunning'));
});

test('vllm-metrics provider validates Prometheus text, reads summary and rejects bad endpoints', async () => {
  await withServer((req, res) => {
    if (req.url === '/metrics') { res.setHeader('content-type', 'text/plain'); res.end(VLLM_METRICS); }
    else if (req.url === '/html') { res.end('<html>login</html>'); }
    else if (req.url === '/redirect') { res.statusCode = 302; res.setHeader('Location', 'http://example.com/steal'); res.end(); }
    else { res.statusCode = 404; res.end('missing'); }
  }, async server => {
    const provider = getRuntimeProvider('vllm-metrics');
    const ok = context(server, { provider: 'vllm-metrics', basePath: '/metrics' });
    await provider.validate(ok);
    const summary = JSON.parse(await provider.read(ok, 'summary')) as { provider: string; endpoint: string; samples: { requestsWaiting: number }; byModel: Array<{ model: string }> };
    assert.equal(summary.provider, 'vllm-metrics');
    assert.equal(summary.samples.requestsWaiting, 5);
    assert.equal(summary.byModel[0].model, 'qwen');
    assert.match(summary.endpoint, /\/metrics$/);
    const status = JSON.parse(await provider.status(ok)) as { provider: string; familyCount: number; keyMetricsPresent: string[] };
    assert.equal(status.provider, 'vllm-metrics');
    assert.ok(status.familyCount > 5);
    assert.ok(status.keyMetricsPresent.includes('requestsRunning'));
    assert.ok(!status.keyMetricsPresent.includes('requestsSwapped'));
    await assert.rejects(provider.validate(context(server, { provider: 'vllm-metrics', basePath: '/html' })), /不是 Prometheus 指标文本/);
    await assert.rejects(provider.validate(context(server, { provider: 'vllm-metrics', basePath: '/missing' })), /HTTP 404/);
    await assert.rejects(provider.validate(context(server, { provider: 'vllm-metrics', basePath: '/redirect' })));
    await assert.rejects(provider.read(ok, 'queue'), /Unknown runtime action/);
    await assert.rejects(provider.read(ok, 'summary extra'), /exactly one action/);
  });
});
