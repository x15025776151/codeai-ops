import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LlmError, type LlmRequest, type ModelProvider } from '@codeai/agent-core';
import { createScriptedProvider, type ScriptStep } from '@codeai/agent-core/testing';
import type { ModelProviderResolver } from '@codeai/agent-runtime';
import { CodeAIDiagnosticAgent, opsModelResolver, type OpsModelSettings } from './codeaiAgent.js';
import { parseReportJson } from './reportJson.js';
import type { ToolInput } from '../shared/contracts.js';

const report = { summary: '连接池耗尽', findings: [{ title: '连接池耗尽', cause: '连接池耗尽', confidence: 'high', evidenceIds: [] }], gaps: [], nextSteps: [], changeDrafts: [] };
/** 注入模型解析器的测试不读「模型设置」，读了就说明装配顺序错了。 */
const unusedSettings: OpsModelSettings = { resolveModel: async () => { throw new Error('model settings should not be read'); } };
const scriptedModel = (script: ScriptStep[]): ModelProviderResolver => {
  // 同一 agent 的多轮（含补交报告的续跑）共享同一份脚本进度。
  const provider = createScriptedProvider(script, { api: 'faux' });
  return {
    async resolve() {
      return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 };
    },
  };
};
async function withAgent(script: ScriptStep[], body: (agent: CodeAIDiagnosticAgent, home: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
  try { await body(new CodeAIDiagnosticAgent(home, unusedSettings, scriptedModel(script)), home); }
  finally { await rm(home, { recursive: true, force: true }); }
}
/** 把 provider 的一次请求抓下来（不联网）：只关心认证头与思考字段。 */
async function captureRequest(provider: ModelProvider) {
  const request: LlmRequest = { model: 'm', system: '', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 32_000, thinking: { type: 'adaptive' } };
  const original = globalThis.fetch;
  let captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | undefined;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    captured = { url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
    return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try { for await (const event of provider.stream(request)) void event; }
  finally { globalThis.fetch = original; }
  assert.ok(captured, 'provider did not send a request');
  return captured;
}

test('codeai engine collects evidence and returns the structured report', async () => {
  await withAgent([
    { toolCalls: [{ name: 'ops_collect', input: { operation: 'inventory' } }] },
    { toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async (agent, home) => {
    const collected: ToolInput[] = [];
    const result = await agent.run({ prompt: '订单接口超时', collect: async input => { collected.push(input); return JSON.stringify({ id: 'evidence-1' }); }, signal: new AbortController().signal, cwd: home });
    assert.deepEqual(collected, [{ operation: 'inventory' }]);
    assert.deepEqual(JSON.parse(result), report);
  });
});

test('codeai engine falls back to the report JSON in plain text', async () => {
  await withAgent([{ text: '```json\n' + JSON.stringify(report) + '\n```' }], async (agent, home) => {
    const result = await agent.run({ prompt: '订单接口超时', collect: async () => '', signal: new AbortController().signal, cwd: home });
    assert.deepEqual(JSON.parse(result), report);
  });
});

test('codeai engine reports per-request context usage including cache', async () => {
  await withAgent([
    { usage: { input: 1000, cacheRead: 2000, output: 50 }, toolCalls: [{ name: 'ops_collect', input: { operation: 'inventory' } }] },
    { usage: { input: 3000, cacheRead: 4000, output: 60 }, toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async (agent, home) => {
    const snapshots: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }[] = [];
    const result = await agent.run({ prompt: '订单接口超时', collect: async () => JSON.stringify({ id: 'evidence-1' }), signal: new AbortController().signal, cwd: home, callbacks: { onUsage: usage => snapshots.push(usage) } });
    assert.ok(snapshots.length >= 2, `expected >=2 snapshots, got ${snapshots.length}`);
    assert.deepEqual(snapshots.at(-1), { inputTokens: 3000, cacheReadTokens: 4000, outputTokens: 60, cacheWriteTokens: 0 });
    assert.deepEqual(JSON.parse(result), report);
  });
});

test('codeai engine asks the model to submit the structured report when the turn ends with plain text', async () => {
  await withAgent([
    { text: '无法直接给出结构化报告，先说明思路' },
    { toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async (agent, home) => {
    const result = await agent.run({ prompt: '订单接口超时', collect: async () => '', signal: new AbortController().signal, cwd: home });
    assert.deepEqual(JSON.parse(result), report);
  });
});

test('codeai engine reports early session close as an engine failure', async () => {
  await withAgent([], async (agent, home) => {
    (agent as unknown as { host: { headlessRun: () => Promise<{ sessionId: string; text: string; incomplete: boolean }> } }).host.headlessRun = async () => ({ sessionId: 's-early', text: '采集中断', incomplete: true });
    await assert.rejects(agent.run({ prompt: '订单接口超时', collect: async () => '', signal: new AbortController().signal, cwd: home }), /引擎在采集过程中提前退出/);
  });
});

test('codeai engine surfaces model request retries to the timeline', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
  try {
    let attempts = 0;
    const provider: ModelProvider = {
      api: 'faux',
      async *stream(req) {
        attempts++;
        if (attempts === 1) throw new LlmError('HTTP 429: Channel concurrency limit exceeded', 'rate_limit', 429);
        yield { type: 'message_start', id: 'm-2', model: req.model };
        yield { type: 'tool_use_start', index: 0, id: 'call-1', name: 'StructuredOutput' };
        yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(report) };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    };
    const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
      async resolve() { return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 }; },
    });
    const retries: unknown[] = [];
    const result = await agent.run({ prompt: '订单接口超时', collect: async () => '', signal: new AbortController().signal, cwd: home, callbacks: { onModelRetry: info => retries.push(info) } });
    assert.deepEqual(retries, [{ attempt: 1, maxRetries: 4, error: 'HTTP 429: Channel concurrency limit exceeded' }]);
    assert.deepEqual(JSON.parse(result), report);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('codeai engine aborts a stalled model request after the idle timeout', async () => {
  const previous = process.env.CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS;
  process.env.CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS = '50';
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
  try {
    const provider: ModelProvider = {
      api: 'faux',
      async *stream(req) {
        yield { type: 'message_start', id: 'm', model: req.model };
        yield { type: 'text_delta', index: 0, text: '正在分析' };
        await new Promise<void>(resolve => {
          const keep = setTimeout(resolve, 5_000);
          req.signal?.addEventListener('abort', () => { clearTimeout(keep); resolve(); }, { once: true });
        });
      },
    };
    const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
      async resolve() { return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 }; },
    });
    await assert.rejects(agent.run({ prompt: '订单接口超时', collect: async () => '', signal: new AbortController().signal, cwd: home }), /模型请求无响应超过/);
  } finally {
    if (previous === undefined) delete process.env.CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS;
    else process.env.CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('codeai engine keeps asking for the report until the run is aborted', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
  try {
    const controller = new AbortController();
    let requests = 0;
    const provider: ModelProvider = {
      api: 'faux',
      async *stream(req) {
        requests++;
        if (requests >= 3) controller.abort();
        yield { type: 'message_start', id: `m-${requests}`, model: req.model };
        yield { type: 'text_delta', index: 0, text: '只是一段说明文字' };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'end_turn', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    };
    const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
      async resolve() { return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 }; },
    });
    await assert.rejects(agent.run({ prompt: '订单接口超时', collect: async () => '', signal: controller.signal, cwd: home }), /Aborted|abort/i);
    assert.equal(requests, 3);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('concurrent runs keep their own collector mapped by session', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
  const calls: string[] = [];
  const seenCount = new Map<string, number>();
  let releaseA: (() => void) | undefined;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });
  let aStreamReady: (() => void) | undefined;
  const aReady = new Promise<void>(resolve => { aStreamReady = resolve; });
  let bCollected: (() => void) | undefined;
  const bCollectDone = new Promise<void>(resolve => { bCollected = resolve; });
  const provider: ModelProvider = {
    api: 'faux',
    async *stream(req) {
      const prompt = JSON.stringify(req.messages);
      const tag = prompt.includes('RUN-A') ? 'A' : 'B';
      const call = seenCount.get(tag) ?? 0;
      seenCount.set(tag, call + 1);
      yield { type: 'message_start', id: `m-${tag}-${call}`, model: req.model };
      if (tag === 'A' && call === 0) { aStreamReady?.(); await gateA; }
      if (call === 0) {
        yield { type: 'tool_use_start', index: 0, id: `tu-${tag}`, name: 'ops_collect' };
        yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify({ operation: 'inventory' }) };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      } else {
        yield { type: 'tool_use_start', index: 0, id: `so-${tag}`, name: 'StructuredOutput' };
        yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(report) };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      }
    },
  };
  try {
    const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
      async resolve() {
        return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 };
      },
    });
    const collect = (tag: string) => async (input: ToolInput) => {
      calls.push(`${tag}:${input.operation}`);
      if (tag === 'B') bCollected?.();
      return `evidence-${tag}`;
    };
    const runA = agent.run({ prompt: 'RUN-A first session', collect: collect('A'), signal: new AbortController().signal, cwd: home });
    await aReady;
    const runB = agent.run({ prompt: 'RUN-B second session', collect: collect('B'), signal: new AbortController().signal, cwd: home });
    await bCollectDone;
    releaseA?.();
    const [resultA, resultB] = await Promise.all([runA, runB]);
    assert.deepEqual(JSON.parse(resultA), report);
    assert.deepEqual(JSON.parse(resultB), report);
    assert.deepEqual(calls.sort(), ['A:inventory', 'B:inventory']);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('codeai engine reports denied tool calls with the requested operation', async () => {
  await withAgent([
    { toolCalls: [{ name: 'Bash', input: { command: 'ls /etc' } }] },
    { toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async (agent, home) => {
    const denials: Array<{ toolName: string; toolInput?: unknown; reason: string }> = [];
    const result = await agent.run({ prompt: '订单接口超时', collect: async () => JSON.stringify({ id: 'evidence-1' }), signal: new AbortController().signal, cwd: home, callbacks: { onDenied: denial => denials.push(denial) } });
    assert.equal(denials.length, 1);
    assert.equal(denials[0].toolName, 'Bash');
    assert.match(denials[0].reason, /No such tool available/);
    assert.deepEqual(JSON.parse(result), report);
  });
});

test('model resolver uses x-api-key and adaptive thinking for the official endpoint', async () => {
  const resolved = await opsModelResolver({ resolveModel: async () => ({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKey: 'secret' }) }).resolve({});
  assert.equal(resolved.ref.model, 'claude-x');
  assert.equal(resolved.ref.contextWindow, 200_000);
  assert.equal(resolved.ref.maxOutputTokens, 32_000);
  const request = await captureRequest(resolved.ref.provider);
  assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(request.headers['x-api-key'], 'secret');
  assert.equal(request.headers.authorization, undefined);
  assert.deepEqual(request.body.thinking, { type: 'adaptive' });
});

test('model resolver uses bearer auth and no adaptive thinking for third-party gateways', async () => {
  const resolved = await opsModelResolver({ resolveModel: async () => ({ protocol: 'anthropic-messages', baseUrl: 'https://gateway.example.com/', model: 'gateway-model', apiKey: 'secret' }) }).resolve({});
  const request = await captureRequest(resolved.ref.provider);
  assert.equal(request.url, 'https://gateway.example.com/v1/messages');
  assert.equal(request.headers.authorization, 'Bearer secret');
  assert.equal(request.headers['x-api-key'], undefined);
  assert.equal((request.body.thinking as { type: string }).type, 'enabled');
});

test('model resolver picks the OpenAI Chat provider for openai-chat protocol', async () => {
  const resolved = await opsModelResolver({ resolveModel: async () => ({ protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'secret' }) }).resolve({});
  assert.equal(resolved.ref.provider.api, 'openai-completions');
});

test('model resolver uses the configured context window when provided', async () => {
  const resolved = await opsModelResolver({ resolveModel: async () => ({ protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'secret', contextWindow: 500_000 }) }).resolve({});
  assert.equal(resolved.ref.contextWindow, 500_000);
});

test('model resolver surfaces a missing API key', async () => {
  await assert.rejects(opsModelResolver({ resolveModel: async () => { throw new Error('模型 API Key 尚未配置'); } }).resolve({}), /API Key/);
});

test('codeai engine injects the caller system prompt and exposes only the ops_collect tool to the model', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
  let system = '';
  let toolNames: string[] = [];
  const provider: ModelProvider = {
    api: 'faux',
    async *stream(req) {
      system = req.system;
      toolNames = req.tools.map(t => t.name);
      yield { type: 'message_start', id: 'm-1', model: req.model };
      yield { type: 'tool_use_start', index: 0, id: 'so', name: 'StructuredOutput' };
      yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(report) };
      yield { type: 'block_stop', index: 0 };
      yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  };
  try {
    const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
      async resolve() { return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 }; },
    });
    await agent.run({
      prompt: '订单接口超时', collect: async () => '', signal: new AbortController().signal, cwd: home,
      context: { mode: 'incident', systemPrompt: 'OPS_SYSTEM_PROMPT_SENTINEL' },
    });
    assert.match(system, /OPS_SYSTEM_PROMPT_SENTINEL/);
    assert.doesNotMatch(system, /Read \/ Write \/ Edit/);
    assert.ok(toolNames.includes('ops_collect'));
    assert.ok(toolNames.includes('ops_analyze'), 'the analyze tool is exposed alongside collect');
    // RefreshMcpTools 是运行时自带的 MCP 刷新工具（toolGate 会拦下），不属于 ops 装配面
    assert.ok(toolNames.every(name => name === 'ops_collect' || name === 'ops_analyze' || name === 'StructuredOutput' || name === 'RefreshMcpTools' || name.startsWith('mcp__')), `unexpected tools: ${toolNames.join(', ')}`);
    assert.ok(toolNames.every(name => !name.startsWith('ops_skill_')));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('codeai engine routes ops_analyze to the session analyzer and registers the result as evidence', async () => {
  const analyzeResult = { id: 'e-2', operation: 'analyze', at: 'x', excerpt: '{"columns":["region"]}' };
  await withAgent([
    { toolCalls: [{ name: 'ops_analyze', input: { evidenceId: 'e-1', action: 'aggregate', groupBy: ['region'], metrics: [{ fn: 'count' }] } }] },
    { toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async agent => {
    const analyzed: unknown[] = [];
    const result = await agent.run({
      prompt: 'q', collect: async () => '', signal: new AbortController().signal, cwd: os.tmpdir(),
      analyze: async input => { analyzed.push(input); return JSON.stringify(analyzeResult); },
    });
    assert.deepEqual(JSON.parse(result).summary, '连接池耗尽');
    assert.equal(analyzed.length, 1);
    assert.equal((analyzed[0] as { action: string }).action, 'aggregate');
  });
});

test('ops_analyze without a session analyzer returns an error instead of throwing', async () => {
  await withAgent([
    { toolCalls: [{ name: 'ops_analyze', input: { evidenceId: 'e-1', action: 'filter' } }] },
    { toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async agent => {
    // 不传 analyze：工具已注册但该会话没有回调，应返回 isError 让模型知道不可用
    await agent.run({ prompt: 'q', collect: async () => '', signal: new AbortController().signal, cwd: os.tmpdir() });
  });
});

test('report JSON is read from fenced or annotated replies', () => {
  assert.deepEqual(parseReportJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseReportJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseReportJson('报告如下：\n{"a":{"b":2}}\n以上。'), { a: { b: 2 } });
  assert.deepEqual(parseReportJson('说明 {不是json} 结尾\n{"a":1}'), { a: 1 });
  assert.deepEqual(parseReportJson('第一段 {"x":1} 报告 {"a":{"b":2}}'), { a: { b: 2 } });
  assert.throws(() => parseReportJson('没有报告'), /报告不是 JSON 对象/);
  assert.throws(() => parseReportJson('{"a":}'), /报告不是合法的 JSON/);
});

test('codeai engine passes mode-specific StructuredOutput schema for general and data modes', async () => {
  const captureStructuredProps = async (mode: 'general' | 'data', payload: Record<string, unknown>) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-'));
    let schemaProps: Record<string, unknown> = {};
    const provider: ModelProvider = {
      api: 'faux',
      async *stream(req) {
        const tool = req.tools.find(item => item.name === 'StructuredOutput');
        schemaProps = ((tool?.input_schema as { properties?: Record<string, unknown> } | undefined)?.properties) ?? {};
        yield { type: 'message_start', id: 'm-1', model: req.model };
        yield { type: 'tool_use_start', index: 0, id: 'so', name: 'StructuredOutput' };
        yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(payload) };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    };
    try {
      const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
        async resolve() { return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 }; },
      });
      await agent.run({ prompt: 'q', collect: async () => '', signal: new AbortController().signal, cwd: home, context: { mode } });
      return schemaProps;
    } finally { await rm(home, { recursive: true, force: true }); }
  };

  const generalProps = await captureStructuredProps('general', { summary: '可行', findings: [], gaps: [], changeDrafts: [] });
  assert.equal('nextSteps' in generalProps, false);
  assert.equal('changeDrafts' in generalProps, true);

  const dataProps = await captureStructuredProps('data', { summary: '共 42 单', findings: [], gaps: [], nextSteps: [] });
  assert.equal('changeDrafts' in dataProps, false);
  assert.equal('nextSteps' in dataProps, true);
});

test('codeai engine preserves historical tool_result (>4KB) for KV cache, injects StructuredOutput guidance, and forwards scoped toolDescription', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ops-codeai-cache-'));
  const bigPayload = 'A'.repeat(6000);
  const seenRequests: LlmRequest[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    api: 'faux',
    async *stream(req) {
      seenRequests.push(structuredClone(req));
      turn += 1;
      yield { type: 'message_start', id: `m-${turn}`, model: req.model };
      if (turn <= 5) {
        yield { type: 'tool_use_start', index: 0, id: `c-${turn}`, name: 'ops_collect' };
        yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify({ operation: 'inventory' }) };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } };
      } else {
        yield { type: 'tool_use_start', index: 0, id: 'so', name: 'StructuredOutput' };
        yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(report) };
        yield { type: 'block_stop', index: 0 };
        yield { type: 'message_stop', stopReason: 'tool_use', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } };
      }
    },
  };
  try {
    const agent = new CodeAIDiagnosticAgent(home, unusedSettings, {
      async resolve() { return { ref: { provider, model: 'test-model', contextWindow: 200_000, maxOutputTokens: 32_000 }, tier: null, compactThreshold: 0.95 }; },
    });
    const customDesc = 'SCOPED_COLLECT_DESCRIPTION_ONLY_MYSQL';
    await agent.run({
      prompt: '检查故障',
      collect: async () => bigPayload,
      signal: new AbortController().signal,
      cwd: home,
      context: { mode: 'incident', systemPrompt: 'BASE_SYSTEM_PROMPT', toolDescription: customDesc },
    });
    assert.equal(seenRequests.length, 6);
    assert.match(seenRequests[0].system, /BASE_SYSTEM_PROMPT/);
    assert.match(seenRequests[0].system, /invoke the StructuredOutput tool directly/i);
    assert.equal(seenRequests[0].tools.find(t => t.name === 'ops_collect')?.description, customDesc);
    // 第 6 轮（超过默认 keepRecentMessages=6）里第 1 次 tool_result 的 6000 字符必须保持原样未被微压缩改写
    const lastMessages = seenRequests[5].messages;
    const firstToolResultMsg = lastMessages.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'));
    assert.ok(firstToolResultMsg && Array.isArray(firstToolResultMsg.content));
    const firstBlock = firstToolResultMsg.content.find(b => b.type === 'tool_result');
    assert.ok(firstBlock && firstBlock.type === 'tool_result');
    assert.equal(firstBlock.content, bigPayload);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('codeai engine routes ops_script to the session script callback when provided', async () => {
  const seen: string[] = [];
  await withAgent([
    { toolCalls: [{ name: 'ops_script', input: { purpose: 'batch', code: 'return 42;' } }] },
    { toolCalls: [{ name: 'StructuredOutput', input: report }] },
  ], async (agent, home) => {
    const result = await agent.run({
      prompt: '检查代码',
      collect: async () => '',
      script: async input => { seen.push(input.code); return 'result:\n42'; },
      signal: new AbortController().signal,
      cwd: home,
    });
    assert.deepEqual(seen, ['return 42;']);
    assert.deepEqual(JSON.parse(result), report);
  });
});
