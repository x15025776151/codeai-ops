import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { RuntimeContext } from './runtimeProviders.js';
import { fetchCapped, getRuntimeProvider, parseGoHeapProfile } from './runtimeProviders.js';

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
  await withServer((req, res) => {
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
