import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SecretStore } from './connectors.js';
import { completeTimeoutMs, DEFAULT_COMPLETE_TIMEOUT_MS, ModelConfigService } from './modelConfig.js';
import { MODEL_SECRET_ID } from '../shared/envTransfer.js';
import { formatContextWindow, modelProfileInput, modelTestInput, parseContextWindow } from '../shared/modelConfig.js';

function memorySecrets(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const store: SecretStore = {
    get: async id => { const value = values.get(id); if (value === undefined) throw new Error('Secret not found'); return value; },
    set: async (id, value) => { values.set(id, value); },
    delete: async id => { values.delete(id); },
  };
  return { store, values };
}

async function withService(body: (service: ModelConfigService, dataDir: string, values: Map<string, string>) => Promise<void>, initial?: Record<string, string>) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-model-config-'));
  const secrets = memorySecrets(initial);
  try { await body(new ModelConfigService(dataDir, secrets.store), dataDir, secrets.values); }
  finally { await rm(dataDir, { recursive: true, force: true }); }
}

const profileInput = (overrides: Partial<Parameters<ModelConfigService['create']>[0]> = {}) => ({
  name: 'DeepSeek 生产', provider: 'DeepSeek', protocol: 'openai-chat' as const,
  baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'key-a', ...overrides,
});

test('legacy model-config.json without protocol defaults to anthropic-messages', async () => {
  await withService(async (service, _dataDir, values) => {
    await writeFile(path.join(_dataDir, 'model-config.json'), JSON.stringify({ provider: 'p', baseUrl: 'https://example.test', model: 'm' }));
    const { config, stored, apiKey } = await service.read();
    assert.equal(config.protocol, 'anthropic-messages');
    assert.equal(config.source, 'prototype');
    assert.equal(stored?.id, 'default');
    assert.equal(stored?.protocol, 'anthropic-messages');
    assert.equal(config.keyConfigured, true);
    assert.equal(apiKey, 'key');
    // 旧配置沿用旧密钥 id，读取不消耗也不改写
    assert.equal(values.get(MODEL_SECRET_ID), 'key');
    const settings = await service.settings();
    assert.equal(settings.profiles.length, 1);
    assert.equal(settings.activeId, 'default');
    assert.equal(settings.profiles[0].keyConfigured, true);
  }, { [MODEL_SECRET_ID]: 'key' });
});

test('create() stores multiple profiles with separate keys and activate() switches resolveModel()', async () => {
  await withService(async (service, _dataDir, values) => {
    const first = await service.create(profileInput({ name: 'A', provider: 'Anthropic', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKey: 'key-a' }));
    const idA = first.profiles[0].id;
    assert.equal(first.activeId, idA);
    assert.ok(values.has(`${MODEL_SECRET_ID}:${idA}`));

    const second = await service.create(profileInput({ name: 'B', provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'key-b' }));
    const idB = second.profiles.find(profile => profile.name === 'B')!.id;
    assert.equal(second.profiles.length, 2);
    assert.equal(second.activeId, idA, 'adding a profile keeps the current active one');
    assert.ok(values.has(`${MODEL_SECRET_ID}:${idB}`));
    assert.equal(values.get(`${MODEL_SECRET_ID}:${idA}`), 'key-a');
    assert.equal(values.get(`${MODEL_SECRET_ID}:${idB}`), 'key-b');

    assert.deepEqual(await service.resolveModel(), { protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKey: 'key-a', contextWindow: 200_000 });

    const activated = await service.activate(idB);
    assert.equal(activated.activeId, idB);
    assert.equal(activated.active.provider, 'OpenAI');
    assert.equal(activated.active.model, 'gpt-x');
    assert.deepEqual(await service.resolveModel(), { protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'key-b', contextWindow: 200_000 });
  });
});

test('update() keeps the stored key when apiKey is omitted and replaces it when provided', async () => {
  await withService(async (service, _dataDir, values) => {
    const created = await service.create(profileInput({ name: 'B', apiKey: 'old-key' }));
    const id = created.profiles[0].id;

    const kept = await service.update(id, { name: 'B2', provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-new' });
    assert.equal(kept.profiles[0].name, 'B2');
    assert.equal(kept.profiles[0].model, 'gpt-new');
    assert.equal(kept.profiles[0].keyConfigured, true);
    assert.equal((await service.read(id)).apiKey, 'old-key');
    assert.equal(values.get(`${MODEL_SECRET_ID}:${id}`), 'old-key');

    await service.update(id, { name: 'B2', provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-new', apiKey: 'new-key' });
    assert.equal((await service.read(id)).apiKey, 'new-key');
    assert.equal(values.get(`${MODEL_SECRET_ID}:${id}`), 'new-key');
  });
});

test('remove() promotes another profile and deletes its secret', async () => {
  await withService(async (service, _dataDir, values) => {
    const first = await service.create(profileInput({ name: 'A' }));
    const idA = first.profiles[0].id;
    const second = await service.create(profileInput({ name: 'B', apiKey: 'key-b' }));
    const idB = second.profiles.find(profile => profile.name === 'B')!.id;
    await service.activate(idB);

    const afterRemove = await service.remove(idB);
    assert.equal(afterRemove.profiles.length, 1);
    assert.equal(afterRemove.activeId, idA);
    assert.equal(values.has(`${MODEL_SECRET_ID}:${idB}`), false);
  });
});

test('removing the last profile falls back to missing', async () => {
  await withService(async service => {
    const created = await service.create(profileInput({ name: 'only' }));
    const afterRemove = await service.remove(created.profiles[0].id);
    assert.equal(afterRemove.profiles.length, 0);
    assert.equal(afterRemove.activeId, '');
    assert.equal(afterRemove.active.source, 'missing');
    assert.equal(afterRemove.active.keyConfigured, false);
  });
});

test('a v2 file with an unknown activeId falls back to the first profile', async () => {
  await withService(async (service, dataDir) => {
    await writeFile(path.join(dataDir, 'model-config.json'), JSON.stringify({
      version: 2, activeId: 'ghost',
      profiles: [{ id: 'p1', name: 'P1', provider: 'p', protocol: 'openai-chat', baseUrl: 'https://example.test', model: 'm' }],
    }));
    const settings = await service.settings();
    assert.equal(settings.activeId, 'p1');
    assert.equal(settings.active.model, 'm');
  });
});

test('save() updates the active profile for env import compatibility', async () => {
  await withService(async (service, dataDir) => {
    const created = await service.create(profileInput({ name: 'A', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKey: 'key-a' }));
    const saved = await service.save({ provider: 'Gateway', protocol: 'openai-chat', baseUrl: 'https://gw.example', model: 'm2' }, 'key-new');
    assert.equal(saved.id, created.profiles[0].id);
    assert.equal(saved.protocol, 'openai-chat');
    assert.equal(saved.model, 'm2');
    assert.equal(saved.name, 'A');
    const parsed = JSON.parse(await readFile(path.join(dataDir, 'model-config.json'), 'utf8')) as { version: number; activeId: string; profiles: unknown[] };
    assert.equal(parsed.version, 2);
    assert.equal(parsed.activeId, created.profiles[0].id);
    assert.equal(parsed.profiles.length, 1);
    assert.equal((await service.read()).apiKey, 'key-new');
  });
});

test('save() creates and activates a profile when none exists', async () => {
  await withService(async service => {
    const saved = await service.save({ provider: 'p', baseUrl: 'https://example.test', model: 'm' }, 'secret');
    assert.equal(saved.source, 'prototype');
    assert.equal(saved.provider, 'p');
    const settings = await service.settings();
    assert.equal(settings.profiles.length, 1);
    assert.equal(settings.activeId, settings.profiles[0].id);
  });
});

test('test() sends an OpenAI Chat request for openai-chat protocol', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    let captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      captured = { url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const result = await service.test({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'secret' });
      assert.equal(result.connected, true);
    } finally { globalThis.fetch = original; }
    assert.ok(captured);
    assert.equal(captured.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(captured.headers.authorization, 'Bearer secret');
    assert.equal(captured.headers['x-api-key'], undefined);
    assert.equal(captured.body.max_tokens, 256);
  });
});

test('test() avoids duplicating /v1 when baseUrl already ends with it', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    let url = '';
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      url = String(input);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try { await service.test({ provider: 'gw', protocol: 'anthropic-messages', baseUrl: 'https://gw.example/v1', model: 'm', apiKey: 'secret' }); }
    finally { globalThis.fetch = original; }
    assert.equal(url, 'https://gw.example/v1/messages');
  });
});

test('test() can use a saved profile id and its stored key', async () => {
  await withService(async service => {
    const created = await service.create(profileInput({ name: 'B', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'stored-key' }));
    const id = created.profiles[0].id;
    const original = globalThis.fetch;
    let captured: { url: string; headers: Record<string, string> } | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      captured = { url: String(input), headers: init?.headers as Record<string, string> };
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const result = await service.test({ id });
      assert.equal(result.connected, true);
      assert.match(result.detail, /DeepSeek/);
      assert.match(result.detail, /gpt-x/);
    } finally { globalThis.fetch = original; }
    assert.ok(captured);
    assert.equal(captured.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(captured.headers.authorization, 'Bearer stored-key');
  });
});

test('test() falls back to the active profile when fields are omitted', async () => {
  await withService(async service => {
    await service.create(profileInput({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKey: 'key-a' }));
    const original = globalThis.fetch;
    let url = '';
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      url = String(input);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try { assert.equal((await service.test()).connected, true); }
    finally { globalThis.fetch = original; }
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
  });
});

test('test() accepts an OpenAI reasoning-only response', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: '', reasoning_content: 'thinking...' }, finish_reason: 'length' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      const result = await service.test({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://gw.example', model: 'reasoner', apiKey: 'secret' });
      assert.equal(result.connected, true);
    } finally { globalThis.fetch = original; }
  });
});

test('test() accepts OpenAI content returned as text parts', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: [{ type: 'text', text: 'OK' }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      const result = await service.test({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://gw.example', model: 'm', apiKey: 'secret' });
      assert.equal(result.connected, true);
    } finally { globalThis.fetch = original; }
  });
});

test('test() accepts a valid choices message even when content is empty', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      const result = await service.test({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://gw.example', model: 'm', apiKey: 'secret' });
      assert.equal(result.connected, true);
    } finally { globalThis.fetch = original; }
  });
});

test('test() surfaces gateway error carried in a 200 response', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'model not found' } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      await assert.rejects(
        service.test({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://gw.example', model: 'm', apiKey: 'secret' }),
        /模型连接失败：model not found/,
      );
    } finally { globalThis.fetch = original; }
  });
});

test('test() still rejects a 200 response without choices or text', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      await assert.rejects(
        service.test({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://gw.example', model: 'm', apiKey: 'secret' }),
        /服务已响应，但没有返回文本内容/,
      );
    } finally { globalThis.fetch = original; }
  });
});

test('modelTestInput accepts a profile draft that includes name', () => {
  const parsed = modelTestInput.parse({
    name: 'Claude 生产', provider: 'Anthropic', protocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKey: 'secret',
  });
  assert.equal(parsed.name, 'Claude 生产');
  assert.equal(parsed.protocol, 'anthropic-messages');
});

test('test() sends max_tokens 256 and accepts an Anthropic thinking-only response', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    let captured: { url: string; body: Record<string, unknown> } | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      captured = { url: String(input), body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({
        type: 'message', content: [{ type: 'thinking', thinking: 'thinking...' }], stop_reason: 'max_tokens',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const result = await service.test({ provider: 'Anthropic', protocol: 'anthropic-messages', baseUrl: 'https://gw.example', model: 'claude-think', apiKey: 'secret' });
      assert.equal(result.connected, true);
    } finally { globalThis.fetch = original; }
    assert.ok(captured);
    assert.equal(captured.url, 'https://gw.example/v1/messages');
    assert.equal(captured.body.max_tokens, 256);
  });
});

test('test() still rejects an Anthropic 200 response without content blocks', async () => {
  await withService(async service => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      await assert.rejects(
        service.test({ provider: 'Anthropic', protocol: 'anthropic-messages', baseUrl: 'https://gw.example', model: 'claude-x', apiKey: 'secret' }),
        /服务已响应，但没有返回文本内容/,
      );
    } finally { globalThis.fetch = original; }
  });
});

test('test() reports a missing API key instead of blaming provider fields', async () => {
  await withService(async (service, _dataDir, values) => {
    const created = await service.create(profileInput({ name: 'A' }));
    values.clear();
    await assert.rejects(service.test({ id: created.profiles[0].id }), /请先填写 API Key/);
    await assert.rejects(service.resolveModel(), /模型 API Key 尚未配置/);
  });
});

test('test() surfaces secret read failures with the underlying reason', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-model-config-'));
  const broken: SecretStore = {
    get: async () => { throw new Error('已保存的凭据无法解密（密钥不匹配或文件损坏）'); },
    set: async () => undefined,
    delete: async () => undefined,
  };
  try {
    const service = new ModelConfigService(dataDir, broken);
    await writeFile(path.join(dataDir, 'model-config.json'), JSON.stringify({
      version: 2, activeId: 'p1',
      profiles: [{ id: 'p1', name: 'P1', provider: 'gw', protocol: 'anthropic-messages', baseUrl: 'https://example.test', model: 'm' }],
    }));
    await assert.rejects(service.test({ id: 'p1' }), /模型 API Key 读取失败：已保存的凭据无法解密/);
    await assert.rejects(service.resolveModel('p1'), /模型 API Key 读取失败：已保存的凭据无法解密/);
    const { config } = await service.read('p1');
    assert.equal(config.keyError, '已保存的凭据无法解密（密钥不匹配或文件损坏）');
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('read() has no keyError when the key was never configured', async () => {
  await withService(async (service, _dataDir, values) => {
    await service.create(profileInput({ name: 'A' }));
    values.clear();
    const { config } = await service.read();
    assert.equal(config.keyConfigured, false);
    assert.equal(config.keyError, undefined);
  });
});

test('parseContextWindow accepts k/m shorthand and plain integers', () => {
  assert.equal(parseContextWindow('200k'), 200_000);
  assert.equal(parseContextWindow('500k'), 500_000);
  assert.equal(parseContextWindow('1m'), 1_000_000);
  assert.equal(parseContextWindow('1.5m'), 1_500_000);
  assert.equal(parseContextWindow('200K'), 200_000);
  assert.equal(parseContextWindow('200000'), 200_000);
  assert.equal(parseContextWindow(200_000), 200_000);
});

test('parseContextWindow rejects malformed or out-of-range input', () => {
  assert.equal(parseContextWindow(''), undefined);
  assert.equal(parseContextWindow('abc'), undefined);
  assert.equal(parseContextWindow('0.5k'), undefined);
  assert.equal(parseContextWindow(999), undefined);
  assert.equal(parseContextWindow('11m'), undefined);
  assert.equal(parseContextWindow('-200k'), undefined);
});

test('formatContextWindow renders k/m shorthand', () => {
  assert.equal(formatContextWindow(200_000), '200k');
  assert.equal(formatContextWindow(1_000_000), '1m');
  assert.equal(formatContextWindow(150_000), '150k');
  assert.equal(formatContextWindow(123_456), '123456');
});

test('modelProfileInput parses contextWindow and rejects invalid values', () => {
  const base = { name: 'A', provider: 'p', baseUrl: 'https://example.test', model: 'm', apiKey: 'key' };
  assert.equal(modelProfileInput.parse({ ...base, contextWindow: '500k' }).contextWindow, 500_000);
  assert.equal(modelProfileInput.parse({ ...base, contextWindow: '1m' }).contextWindow, 1_000_000);
  assert.equal(modelProfileInput.parse({ ...base, contextWindow: 300_000 }).contextWindow, 300_000);
  assert.equal(modelProfileInput.parse(base).contextWindow, undefined);
  assert.throws(() => modelProfileInput.parse({ ...base, contextWindow: 'abc' }));
});

test('contextWindow is persisted, defaults to 200k, and survives updates that omit it', async () => {
  await withService(async (service, dataDir) => {
    const created = await service.create(profileInput({ contextWindow: 500_000 }));
    assert.equal(created.profiles[0].contextWindow, 500_000);
    assert.equal((await service.read()).config.contextWindow, 500_000);
    assert.equal((await service.resolveModel()).contextWindow, 500_000);

    const id = created.profiles[0].id;
    const updated = await service.update(id, { name: 'B', provider: 'p', baseUrl: 'https://example.test', model: 'm2' });
    assert.equal(updated.profiles[0].contextWindow, 500_000);

    const second = await service.create(profileInput({ name: 'Default' }));
    assert.equal(second.profiles.find(profile => profile.name === 'Default')!.contextWindow, 200_000);

    const raw = JSON.parse(await readFile(path.join(dataDir, 'model-config.json'), 'utf8')) as { profiles: Array<{ contextWindow?: number }> };
    assert.equal(raw.profiles[0].contextWindow, 500_000);
  });
});

test('legacy profile without contextWindow falls back to 200k', async () => {
  await withService(async (service, dataDir) => {
    await writeFile(path.join(dataDir, 'model-config.json'), JSON.stringify({
      version: 2, activeId: 'p1',
      profiles: [{ id: 'p1', name: 'P1', provider: 'p', protocol: 'anthropic-messages', baseUrl: 'https://example.test', model: 'm' }],
    }), { mode: 0o600 });
    const settings = await service.settings();
    assert.equal(settings.profiles[0].contextWindow, 200_000);
    assert.equal(settings.active.contextWindow, 200_000);
  }, { [`${MODEL_SECRET_ID}:p1`]: 'key' });
});

test('completeTimeoutMs defaults to 120s and respects CODEAI_OPS_COMPLETE_TIMEOUT_MS', () => {
  const prev = process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS;
  try {
    delete process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS;
    assert.equal(completeTimeoutMs(), DEFAULT_COMPLETE_TIMEOUT_MS);
    assert.equal(completeTimeoutMs(), 120_000);
    process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS = '90000';
    assert.equal(completeTimeoutMs(), 90_000);
    process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS = '-10';
    assert.equal(completeTimeoutMs(), DEFAULT_COMPLETE_TIMEOUT_MS);
    process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS = 'abc';
    assert.equal(completeTimeoutMs(), DEFAULT_COMPLETE_TIMEOUT_MS);
  } finally {
    if (prev === undefined) delete process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS;
    else process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS = prev;
  }
});

test('complete() translates TimeoutError into a clear Chinese error', async () => {
  await withService(async service => {
    await service.create(profileInput());
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    try {
      await assert.rejects(
        service.complete('sys', 'usr', 8192, { timeoutMs: 45_000 }),
        /模型请求超时（超过 45s）/,
      );
    } finally { globalThis.fetch = original; }
  });
});

test('complete() never falls back to reasoning_content, retries with higher max_tokens, and reports exhaustion clearly', async () => {
  await withService(async service => {
    await service.create(profileInput({ protocol: 'openai-chat' }));
    const original = globalThis.fetch;
    const sentMaxTokens: number[] = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sentMaxTokens.push((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '', reasoning_content: '思考中 {"operations":[' }, finish_reason: 'length' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      await assert.rejects(
        service.complete('sys', 'usr', 4096),
        /模型输出达到长度上限（max_tokens=16384），思考过程耗尽额度/,
      );
    } finally { globalThis.fetch = original; }
    assert.deepEqual(sentMaxTokens, [4096, 16384]);
  });
});

test('complete() recovers from Anthropic thinking-only truncation by retrying with thinking disabled', async () => {
  await withService(async service => {
    await service.create(profileInput({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-x' }));
    const original = globalThis.fetch;
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(JSON.stringify({
          type: 'message',
          content: [{ type: 'redacted_thinking', data: 'abc' }],
          stop_reason: 'max_tokens',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        type: 'message',
        content: [{ type: 'text', text: '{"operations":[]}' }],
        stop_reason: 'end_turn',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const text = await service.complete('sys', 'usr', 8192);
      assert.equal(text, '{"operations":[]}');
    } finally { globalThis.fetch = original; }
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].thinking, undefined);
    assert.deepEqual(bodies[1].thinking, { type: 'disabled' });
    assert.equal(bodies[1].max_tokens, 16384);
  });
});

test('complete() retries once on transient empty response and surfaces non-standard gateway errors or refusals', async () => {
  await withService(async service => {
    await service.create(profileInput({ protocol: 'openai-chat' }));
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: '' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: [{ type: 'output_text', text: { value: '{"operations":[]}' } }] }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      assert.equal(await service.complete('sys', 'usr', 8192), '{"operations":[]}');
      assert.equal(calls, 2);

      // 非标准 200 错误体直接透出真实原因且不重试
      calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return new Response(JSON.stringify({ code: 429, msg: 'upstream rate limit' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      await assert.rejects(service.complete('sys', 'usr', 8192), /upstream rate limit（code=429）/);
      assert.equal(calls, 1);

      // 安全策略拦截直接透出且不重试
      calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      await assert.rejects(service.complete('sys', 'usr', 8192), /模型输出被安全策略拦截（content_filter）/);
      assert.equal(calls, 1);
    } finally { globalThis.fetch = original; }
  });
});
