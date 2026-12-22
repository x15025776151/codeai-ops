import os from 'node:os';
import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import type { ModelProtocol, PublicModelConfig } from '../shared/modelConfig.js';
import type { SecretStore } from './connectors.js';
import { MODEL_SECRET_ID } from '../shared/envTransfer.js';

const secretId = MODEL_SECRET_ID;
const allowedHosts = new Set(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_REASONING_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'API_TIMEOUT_MS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);

export type StoredModelConfig = { provider: string; protocol: ModelProtocol; baseUrl: string; model: string };

/** 与 agent-core 适配器的 endpoint() 规则一致：baseUrl 以 /v\d+ 结尾时不再重复拼 /v1。 */
function messagesUrl(baseUrl: string) {
  const b = baseUrl.replace(/\/+$/, '');
  if (/\/v1\/messages$/.test(b)) return b;
  if (/\/v\d+$/.test(b)) return `${b}/messages`;
  return `${b}/v1/messages`;
}
function chatCompletionsUrl(baseUrl: string) {
  const b = baseUrl.replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(b)) return b;
  if (/\/v\d+$/.test(b)) return `${b}/chat/completions`;
  return `${b}/v1/chat/completions`;
}

type ModelChatResult = {
  content?: Array<{ type: string; text?: string }>;
  choices?: Array<{
    message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
    text?: unknown;
    finish_reason?: string;
  }>;
  error?: unknown;
};

/** OpenAI Chat 响应取文本：content 字符串 / content 分段数组 / 思考字段 / 旧式 choices[0].text。 */
function openaiChatText(result: ModelChatResult): string {
  const choice = result.choices?.[0];
  const content = choice?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '')).join('')
      : '';
  if (text.trim()) return text.trim();
  for (const value of [choice?.message?.reasoning_content, choice?.message?.reasoning, choice?.text]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** 部分网关以 HTTP 200 返回 { error: { message } }，把真实原因透出。 */
function gatewayError(result: ModelChatResult): string {
  if (!result || typeof result !== 'object') return '';
  const error = result.error;
  if (typeof error === 'string') return error;
  const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' ? message : '';
}

export class ModelConfigService {
  private configPath: string;

  constructor(private readonly dataDir: string, private readonly secrets: SecretStore) {
    this.configPath = path.join(dataDir, 'model-config.json');
  }

  async read(): Promise<{ config: PublicModelConfig; stored?: StoredModelConfig; apiKey?: string }> {
    try {
      const raw = JSON.parse(await readFile(this.configPath, 'utf8')) as StoredModelConfig;
      const stored: StoredModelConfig = { ...raw, protocol: raw.protocol ?? 'anthropic-messages' };
      const apiKey = await this.secrets.get(secretId).catch(() => '');
      return { config: { ...stored, keyConfigured: !!apiKey, source: 'prototype' }, stored, apiKey };
    } catch { /* use existing Claude settings when no independent config exists */ }
    const env = await this.claudeSettingsEnv();
    const model = env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL || '';
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
    const source = apiKey && env.ANTHROPIC_BASE_URL && model ? 'claude-settings' : 'missing';
    const config: PublicModelConfig = {
      provider: source === 'claude-settings' ? 'Claude settings' : '', protocol: 'anthropic-messages', baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com', model,
      keyConfigured: !!apiKey, source,
    };
    return { config, apiKey };
  }

  async save(stored: Omit<StoredModelConfig, 'protocol'> & { protocol?: ModelProtocol }, apiKey?: string) {
    const protocol = stored.protocol ?? (await this.read()).stored?.protocol ?? 'anthropic-messages';
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(this.configPath, JSON.stringify({ ...stored, protocol }, null, 2), { mode: 0o600 });
    if (apiKey) await this.secrets.set(secretId, apiKey);
    return (await this.read()).config;
  }

  async runtimeEnv(): Promise<Record<string, string>> {
    const current = await this.read();
    const env = await this.claudeSettingsEnv();
    for (const key of Object.keys(env)) if (!allowedHosts.has(key)) delete env[key];
    if (current.config.source === 'prototype' && current.stored) {
      if (current.stored.protocol === 'openai-chat') throw new Error('Claude 引擎仅支持 Anthropic Messages 协议，请改用 CodeAI 引擎或为 Claude 引擎配置兼容 Anthropic 的网关');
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
  async resolveModel(): Promise<{ protocol: ModelProtocol; baseUrl: string; model: string; apiKey: string }> {
    const { config, apiKey } = await this.read();
    if (!apiKey) throw new Error('模型 API Key 尚未配置');
    if (!config.model) throw new Error('模型名称尚未配置');
    return { protocol: config.protocol, baseUrl: config.baseUrl.replace(/\/+$/, ''), model: config.model, apiKey };
  }

  async test(input?: { provider?: string; protocol?: ModelProtocol; baseUrl?: string; model?: string; apiKey?: string }) {
    const current = await this.read();
    const protocol = input?.protocol ?? current.config.protocol;
    const baseUrl = input?.baseUrl || current.stored?.baseUrl || current.config.baseUrl;
    const model = input?.model || current.stored?.model || current.config.model;
    const token = input?.apiKey || current.apiKey;
    if (!baseUrl || !model || !token) throw new Error('请先填写服务商、Base URL、模型名和 API Key');
    const url = protocol === 'openai-chat' ? chatCompletionsUrl(baseUrl) : messagesUrl(baseUrl);
    const headers: Record<string, string> = protocol === 'openai-chat'
      ? { 'content-type': 'application/json', authorization: `Bearer ${token}` }
      : { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' };
    const isOpenAi = protocol === 'openai-chat';
    const response = await fetch(url, {
      method: 'POST', headers,
      // 思考型模型会先把额度花在 reasoning 上，16 不够用，openai-chat 放宽到 256。
      body: JSON.stringify({ model, max_tokens: isOpenAi ? 256 : 16, messages: [{ role: 'user', content: 'Reply with OK.' }] }), signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`模型连接失败（HTTP ${response.status}）。请检查协议、Base URL、API Key 和模型名`);
    const result = await response.json() as ModelChatResult;
    const failure = gatewayError(result);
    if (failure) throw new Error(`模型连接失败：${failure}`);
    const hasText = isOpenAi
      ? !!openaiChatText(result)
        // 网关隐藏 reasoning_content 时，合法 chat.completion 形状（choices[0].message 存在）已说明端点/Key/模型可用。
        || (Array.isArray(result.choices) && result.choices.length > 0 && !!result.choices[0]?.message)
      : !!result.content?.some(block => block.type === 'text' && block.text?.trim());
    if (!hasText) {
      const finish = isOpenAi ? result.choices?.[0]?.finish_reason : undefined;
      throw new Error(`服务已响应，但没有返回文本内容${finish ? `（finish_reason: ${finish}）` : ''}`);
    }
    return { connected: true, detail: `${input?.provider || current.config.provider || '模型服务'} · ${model} 连接成功` };
  }

  private async claudeSettingsEnv() {
    try {
      const settings = JSON.parse(await readFile(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')) as { env?: Record<string, unknown> };
      return Object.fromEntries(Object.entries(settings.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    } catch { return {} as Record<string, string>; }
  }
}
