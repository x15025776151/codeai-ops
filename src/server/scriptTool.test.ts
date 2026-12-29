import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentRunScope, withRunScope } from './runScope.js';
import { describeScriptTool, runReadOnlyScript, SCRIPT_MAX_CALLS } from './scriptTool.js';

test('runReadOnlyScript runs parallel collect and analyze calls, propagates RunScope, and returns aggregated evidenceIds', async () => {
  const seenScope: boolean[] = [];
  const collect = async (raw: unknown) => {
    seenScope.push(currentRunScope() !== undefined);
    const input = raw as { operation?: string; argument?: string };
    if (input.operation === 'repo_files') {
      return JSON.stringify({ id: 'ev-files', operation: 'repo_files', excerpt: JSON.stringify({ files: ['src/a.ts', 'src/b.ts'] }) });
    }
    return JSON.stringify({ id: `ev-${input.argument}`, operation: 'repo_read', excerpt: `content:${input.argument}` });
  };
  const analyze = async () => JSON.stringify({ id: 'ev-agg', operation: 'analyze', excerpt: 'total=2' });

  const signal = new AbortController().signal;
  const outcome = await withRunScope(signal, () => runReadOnlyScript({
    purpose: 'find and read files',
    code: `
      const list = await collect({ operation: 'repo_files', argument: '*.ts' });
      const files = JSON.parse(list.excerpt).files;
      const docs = await Promise.all(files.map(f => collect({ operation: 'repo_read', argument: f })));
      const agg = await analyze({ evidenceId: '00000000-0000-0000-0000-000000000001', action: 'aggregate' });
      console.log('read count:', docs.length);
      return { files: docs.map(d => d.excerpt), agg: agg.excerpt };
    `,
  }, { collect, analyze, signal }));

  assert.equal(outcome.ok, true);
  assert.equal(outcome.calls, 4);
  assert.deepEqual(outcome.evidenceIds, ['ev-files', 'ev-src/a.ts', 'ev-src/b.ts', 'ev-agg']);
  assert.ok(seenScope.every(Boolean), 'worker bridge must preserve RunScope for every collect call');
  assert.match(outcome.output, /console:\nread count: 2/);
  assert.match(outcome.output, /content:src\/a\.ts/);
  assert.match(outcome.output, /"ev-src\/b\.ts"/);
});

test('runReadOnlyScript blocks require, process, fetch, eval, and new Function inside sandbox', async () => {
  const signal = new AbortController().signal;
  const outcome = await runReadOnlyScript({
    code: `
      const probes = {
        hasRequire: typeof require !== 'undefined',
        hasProcess: typeof process !== 'undefined',
        hasFetch: typeof fetch !== 'undefined',
      };
      let evalBlocked = false;
      try { eval('1+1'); } catch { evalBlocked = true; }
      let fnBlocked = false;
      try { new Function('return 1')(); } catch { fnBlocked = true; }
      return { ...probes, evalBlocked, fnBlocked };
    `,
  }, { collect: async () => '', analyze: async () => '', signal });

  assert.equal(outcome.ok, true);
  assert.match(outcome.output, /"hasRequire":false/);
  assert.match(outcome.output, /"hasProcess":false/);
  assert.match(outcome.output, /"hasFetch":false/);
  assert.match(outcome.output, /"evalBlocked":true/);
  assert.match(outcome.output, /"fnBlocked":true/);
});

test('runReadOnlyScript terminates synchronous infinite loops on timeout without hanging the host', async () => {
  const started = Date.now();
  const outcome = await runReadOnlyScript({
    code: 'while (true) {}',
    timeoutMs: 1000,
  }, { collect: async () => '', analyze: async () => '', signal: new AbortController().signal });
  const elapsed = Date.now() - started;

  assert.equal(outcome.ok, false);
  assert.match(outcome.output, /Script timed out after 1000ms/);
  assert.ok(elapsed < 4000, `expected worker termination well under 4s, got ${elapsed}ms`);
});

test('runReadOnlyScript enforces SCRIPT_MAX_CALLS and surfaces collect failures via ToolError and collect.raw', async () => {
  let hostCalls = 0;
  const collect = async (raw: unknown) => {
    hostCalls += 1;
    const input = raw as { argument?: string };
    if (input.argument === 'bad') return 'Collection failed for repo_read: file not found';
    return JSON.stringify({ id: `ev-${hostCalls}`, excerpt: 'ok' });
  };

  const errOutcome = await runReadOnlyScript({
    code: `
      const raw = await collect.raw({ operation: 'repo_read', argument: 'bad' });
      let threw = '';
      try { await collect({ operation: 'repo_read', argument: 'bad' }); } catch (e) { threw = e.name + ':' + e.message; }
      return { rawOk: raw.ok, threw };
    `,
  }, { collect, analyze: async () => '', signal: new AbortController().signal });
  assert.equal(errOutcome.ok, true);
  assert.match(errOutcome.output, /"rawOk":false/);
  assert.match(errOutcome.output, /ToolError:Collection failed/);

  hostCalls = 0;
  const capOutcome = await runReadOnlyScript({
    code: `
      let hitCap = false;
      for (let i = 0; i < ${SCRIPT_MAX_CALLS + 5}; i++) {
        const r = await collect.raw({ operation: 'repo_read', argument: String(i) });
        if (!r.ok && /call limit/.test(r.error)) { hitCap = true; break; }
      }
      return { hitCap };
    `,
  }, { collect, analyze: async () => '', signal: new AbortController().signal });
  assert.equal(capOutcome.ok, true);
  assert.match(capOutcome.output, /"hitCap":true/);
  assert.equal(hostCalls, SCRIPT_MAX_CALLS);
  assert.match(describeScriptTool(), /collect\(input\)/);
});
