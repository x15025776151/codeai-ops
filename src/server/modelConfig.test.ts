import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SecretStore } from './connectors.js';
import { ModelConfigService } from './modelConfig.js';

function memorySecrets(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const store: SecretStore = {
    get: async id => { const value = values.get(id); if (value === undefined) throw new Error('missing'); return value; },
    set: async (id, value) => { values.set(id, value); },
    delete: async id => { values.delete(id); },
  };
  return { store, values };
}

async function withService(body: (service: ModelConfigService, dataDir: string) => Promise<void>, initial?: Record<string, string>) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-model-config-'));
  try { await body(new ModelConfigService(dataDir, memorySecrets(initial).store), dataDir); }
  finally { await rm(dataDir, { recursive: true, force: true }); }
}

test('legacy model-config.json without protocol defaults to anthropic-messages', async () => {
  await withService(async (service, dataDir) => {
    await writeFile(path.join(dataDir, 'model-config.json'), JSON.stringify({ provider: 'p', baseUrl: 'https://example.test', model: 'm' }));
    const { config, stored } = await service.read();
    assert.equal(config.protocol, 'anthropic-messages');
    assert.equal(stored?.protocol, 'anthropic-messages');
  }, { 'ops-prototype:model-api-key': 'key' });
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

test('runtimeEnv() rejects openai-chat for the Claude engine', async () => {
  await withService(async service => {
    await service.save({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x' }, 'secret');
    await assert.rejects(service.runtimeEnv(), /Claude 引擎仅支持 Anthropic Messages 协议/);
  });
});

test('save() persists protocol and resolveModel() returns it', async () => {
  await withService(async (service, dataDir) => {
    await service.save({ provider: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x' }, 'secret');
    const resolved = await service.resolveModel();
    assert.deepEqual(resolved, { protocol: 'openai-chat', baseUrl: 'https://api.openai.com', model: 'gpt-x', apiKey: 'secret' });
    assert.equal(JSON.parse(await readFile(path.join(dataDir, 'model-config.json'), 'utf8')).protocol, 'openai-chat');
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
