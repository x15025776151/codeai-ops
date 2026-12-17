import os from 'node:os';
import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import type { PublicModelConfig } from '../shared/modelConfig.js';
import type { SecretStore } from './connectors.js';
import { MODEL_SECRET_ID } from '../shared/envTransfer.js';

const secretId = MODEL_SECRET_ID;
const allowedHosts = new Set(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_REASONING_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'API_TIMEOUT_MS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);

export type StoredModelConfig = { provider: string; baseUrl: string; model: string };

export class ModelConfigService {
  private configPath: string;

  constructor(private readonly dataDir: string, private readonly secrets: SecretStore) {
    this.configPath = path.join(dataDir, 'model-config.json');
  }

  async read(): Promise<{ config: PublicModelConfig; stored?: StoredModelConfig; apiKey?: string }> {
    try {
      const stored = JSON.parse(await readFile(this.configPath, 'utf8')) as StoredModelConfig;
      const apiKey = await this.secrets.get(secretId).catch(() => '');
      return { config: { ...stored, keyConfigured: !!apiKey, source: 'prototype' }, stored, apiKey };
    } catch { /* use existing Claude settings when no independent config exists */ }
    const env = await this.claudeSettingsEnv();
    const model = env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL || '';
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
    const source = apiKey && env.ANTHROPIC_BASE_URL && model ? 'claude-settings' : 'missing';
    const config: PublicModelConfig = {
      provider: source === 'claude-settings' ? 'Claude settings' : '', baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com', model,
      keyConfigured: !!apiKey, source,
    };
    return { config, apiKey };
  }

  async save(stored: StoredModelConfig, apiKey?: string) {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(this.configPath, JSON.stringify(stored, null, 2), { mode: 0o600 });
    if (apiKey) await this.secrets.set(secretId, apiKey);
    return (await this.read()).config;
  }

  async runtimeEnv(): Promise<Record<string, string>> {
    const current = await this.read();
    const env = await this.claudeSettingsEnv();
    for (const key of Object.keys(env)) if (!allowedHosts.has(key)) delete env[key];
    if (current.config.source === 'prototype' && current.stored) {
      const apiKey = current.apiKey || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error('模型 API Key 尚未配置');
      delete env.ANTHROPIC_AUTH_TOKEN;
      env.ANTHROPIC_API_KEY = apiKey;
      env.ANTHROPIC_BASE_URL = current.stored.baseUrl.replace(/\/+$/, '');
      env.ANTHROPIC_MODEL = current.stored.model;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = current.stored.model;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = current.stored.model;
    }
    return env;
  }

  /** CodeAI 引擎用：把「模型设置」页（没有时回退 Claude settings）解析成一次请求所需的连接信息。 */
  async resolveModel(): Promise<{ baseUrl: string; model: string; apiKey: string }> {
    const { config, apiKey } = await this.read();
    if (!apiKey) throw new Error('模型 API Key 尚未配置');
    if (!config.model) throw new Error('模型名称尚未配置');
    return { baseUrl: config.baseUrl.replace(/\/+$/, ''), model: config.model, apiKey };
  }

  async test(input?: { provider?: string; baseUrl?: string; model?: string; apiKey?: string }) {
    const current = await this.read();
    const baseUrl = input?.baseUrl || current.stored?.baseUrl || current.config.baseUrl;
    const model = input?.model || current.stored?.model || current.config.model;
    const token = input?.apiKey || current.apiKey;
    if (!baseUrl || !model || !token) throw new Error('请先填写服务商、Base URL、模型名和 API Key');
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK.' }] }), signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`模型连接失败（HTTP ${response.status}）。请检查 Base URL、API Key 和模型名`);
    const result = await response.json() as { content?: Array<{ type: string; text?: string }> };
    if (!result.content?.some(block => block.type === 'text' && block.text?.trim())) throw new Error('服务已响应，但没有返回文本内容');
    return { connected: true, detail: `${input?.provider || current.config.provider || '模型服务'} · ${model} 连接成功` };
  }

  private async claudeSettingsEnv() {
    try {
      const settings = JSON.parse(await readFile(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')) as { env?: Record<string, unknown> };
      return Object.fromEntries(Object.entries(settings.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    } catch { return {} as Record<string, string>; }
  }
}
