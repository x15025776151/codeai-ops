import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, parseContextWindow } from '../shared/modelConfig.js';
import type { ModelProfileInput, ModelProtocol, ModelTestInput, PublicModelConfig, PublicModelProfile, PublicModelSettings } from '../shared/modelConfig.js';
import type { SecretStore } from './connectors.js';
import { MODEL_SECRET_ID } from '../shared/envTransfer.js';

const LEGACY_PROFILE_ID = 'default';
const secretIdOf = (profileId: string) => profileId === LEGACY_PROFILE_ID ? MODEL_SECRET_ID : `${MODEL_SECRET_ID}:${profileId}`;
const allowedHosts = new Set(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_REASONING_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'API_TIMEOUT_MS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);

export type StoredModelProfile = { id: string; name: string; provider: string; protocol: ModelProtocol; baseUrl: string; model: string; contextWindow?: number };
type StoredModelConfigFile = { version: 2; activeId: string; profiles: StoredModelProfile[] };

const effectiveContextWindow = (profile?: StoredModelProfile) => profile?.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS;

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

function parseProfile(raw: unknown): StoredModelProfile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || typeof value.provider !== 'string' || typeof value.baseUrl !== 'string' || typeof value.model !== 'string') return undefined;
  return {
    id: value.id,
    name: typeof value.name === 'string' && value.name.trim() ? value.name : value.provider || value.model,
    provider: value.provider,
    protocol: value.protocol === 'openai-chat' ? 'openai-chat' : 'anthropic-messages',
    baseUrl: value.baseUrl,
    model: value.model,
    ...(typeof value.contextWindow === 'number' && parseContextWindow(value.contextWindow) ? { contextWindow: value.contextWindow } : {}),
  };
}

export class ModelConfigService {
  private configPath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dataDir: string, private readonly secrets: SecretStore) {
    this.configPath = path.join(dataDir, 'model-config.json');
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<StoredModelConfigFile> {
    try {
      const raw = JSON.parse(await readFile(this.configPath, 'utf8')) as Record<string, unknown>;
      if (Array.isArray(raw.profiles)) {
        const profiles = raw.profiles.map(parseProfile).filter((profile): profile is StoredModelProfile => !!profile);
        const activeId = typeof raw.activeId === 'string' && profiles.some(profile => profile.id === raw.activeId)
          ? raw.activeId
          : (profiles[0]?.id ?? '');
        return { version: 2, activeId, profiles };
      }
      // 旧版单配置：{ provider, protocol?, baseUrl, model } 迁移为 default 配置，沿用旧密钥 id。
      if (typeof raw.provider === 'string' && typeof raw.baseUrl === 'string' && typeof raw.model === 'string') {
        return {
          version: 2,
          activeId: LEGACY_PROFILE_ID,
          profiles: [{
            id: LEGACY_PROFILE_ID,
            name: raw.provider || raw.model,
            provider: raw.provider,
            protocol: raw.protocol === 'openai-chat' ? 'openai-chat' : 'anthropic-messages',
            baseUrl: raw.baseUrl,
            model: raw.model,
          }],
        };
      }
      return { version: 2, activeId: '', profiles: [] };
    } catch {
      return { version: 2, activeId: '', profiles: [] };
    }
  }

  private async persist(file: StoredModelConfigFile) {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const temp = `${this.configPath}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 2, activeId: file.activeId, profiles: file.profiles }, null, 2));
        await handle.sync();
      } finally { await handle.close(); }
      await rename(temp, this.configPath);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  private activeProfile(file: StoredModelConfigFile): StoredModelProfile | undefined {
    return file.profiles.find(profile => profile.id === file.activeId) ?? file.profiles[0];
  }

  async read(profileId?: string): Promise<{ config: PublicModelConfig; stored?: StoredModelProfile; apiKey?: string; secretError?: string }> {
    let profile: StoredModelProfile | undefined;
    if (profileId) {
      const file = await this.load();
      profile = file.profiles.find(item => item.id === profileId);
      if (!profile) throw new Error('模型配置不存在');
    } else {
      profile = this.activeProfile(await this.load());
    }
    if (profile) {
      let apiKey = ''; let secretError: string | undefined;
      try { apiKey = await this.secrets.get(secretIdOf(profile.id)); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 未配置过密钥属正常状态；其余失败（密钥缺失、无法解密）要原样透出，不能当作“未填写”。
        if (message !== 'Secret not found') secretError = message;
      }
      const config: PublicModelConfig = { ...profile, contextWindow: effectiveContextWindow(profile), keyConfigured: !!apiKey, source: 'prototype', ...(secretError ? { keyError: secretError } : {}) };
      return { config, stored: profile, apiKey, secretError };
    }
    const env = await this.claudeSettingsEnv();
    const model = env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL || '';
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
    const source = apiKey && env.ANTHROPIC_BASE_URL && model ? 'claude-settings' : 'missing';
    const config: PublicModelConfig = {
      provider: source === 'claude-settings' ? 'Claude settings' : '', protocol: 'anthropic-messages', baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com', model,
      contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, keyConfigured: !!apiKey, source,
    };
    return { config, apiKey };
  }

  async settings(): Promise<PublicModelSettings> {
    const file = await this.load();
    const profiles: PublicModelProfile[] = [];
    for (const profile of file.profiles) {
      const apiKey = await this.secrets.get(secretIdOf(profile.id)).catch(() => '');
      profiles.push({ id: profile.id, name: profile.name, provider: profile.provider, protocol: profile.protocol, baseUrl: profile.baseUrl, model: profile.model, contextWindow: effectiveContextWindow(profile), keyConfigured: !!apiKey });
    }
    return { profiles, activeId: this.activeProfile(file)?.id ?? '', active: (await this.read()).config };
  }

  create(input: ModelProfileInput): Promise<PublicModelSettings> {
    return this.serialize(async () => {
      if (!input.apiKey) throw new Error('新增模型配置必须填写 API Key');
      const file = await this.load();
      const id = randomUUID();
      const profile: StoredModelProfile = {
        id, name: input.name, provider: input.provider,
        protocol: input.protocol ?? 'anthropic-messages', baseUrl: input.baseUrl, model: input.model,
        contextWindow: input.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
      };
      file.profiles.push(profile);
      if (!file.activeId || !file.profiles.some(item => item.id === file.activeId)) file.activeId = id;
      await this.secrets.set(secretIdOf(id), input.apiKey);
      await this.persist(file);
      return this.settings();
    });
  }

  update(id: string, input: ModelProfileInput): Promise<PublicModelSettings> {
    return this.serialize(async () => {
      const file = await this.load();
      const index = file.profiles.findIndex(profile => profile.id === id);
      if (index < 0) throw new Error('模型配置不存在');
      const existing = file.profiles[index];
      file.profiles[index] = {
        id, name: input.name, provider: input.provider,
        protocol: input.protocol ?? existing.protocol, baseUrl: input.baseUrl, model: input.model,
        contextWindow: input.contextWindow ?? effectiveContextWindow(existing),
      };
      if (input.apiKey) await this.secrets.set(secretIdOf(id), input.apiKey);
      await this.persist(file);
      return this.settings();
    });
  }

  remove(id: string): Promise<PublicModelSettings> {
    return this.serialize(async () => {
      const file = await this.load();
      if (!file.profiles.some(profile => profile.id === id)) throw new Error('模型配置不存在');
      file.profiles = file.profiles.filter(profile => profile.id !== id);
      if (file.activeId === id) file.activeId = file.profiles[0]?.id ?? '';
      await this.secrets.delete(secretIdOf(id)).catch(() => undefined);
      await this.persist(file);
      return this.settings();
    });
  }

  activate(id: string): Promise<PublicModelSettings> {
    return this.serialize(async () => {
      const file = await this.load();
      if (!file.profiles.some(profile => profile.id === id)) throw new Error('模型配置不存在');
      file.activeId = id;
      await this.persist(file);
      return this.settings();
    });
  }

  /** 环境导入兼容入口：更新当前激活配置；没有任何配置时新建一份并设为当前。 */
  save(stored: { provider: string; name?: string; protocol?: ModelProtocol; baseUrl: string; model: string; contextWindow?: number }, apiKey?: string) {
    return this.serialize(async () => {
      const file = await this.load();
      const active = this.activeProfile(file);
      if (active) {
        const index = file.profiles.findIndex(profile => profile.id === active.id);
        file.profiles[index] = {
          ...active,
          name: stored.name ?? active.name,
          provider: stored.provider,
          protocol: stored.protocol ?? active.protocol,
          baseUrl: stored.baseUrl,
          model: stored.model,
          contextWindow: stored.contextWindow ?? effectiveContextWindow(active),
        };
        if (apiKey) await this.secrets.set(secretIdOf(active.id), apiKey);
      } else {
        const id = randomUUID();
        file.profiles.push({
          id, name: stored.name ?? (stored.provider || stored.model), provider: stored.provider,
          protocol: stored.protocol ?? 'anthropic-messages', baseUrl: stored.baseUrl, model: stored.model,
          contextWindow: stored.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
        });
        file.activeId = id;
        if (apiKey) await this.secrets.set(secretIdOf(id), apiKey);
      }
      await this.persist(file);
      return (await this.read()).config;
    });
  }

  async runtimeEnv(profileId?: string): Promise<Record<string, string>> {
    const current = await this.read(profileId);
    const env = await this.claudeSettingsEnv();
    for (const key of Object.keys(env)) if (!allowedHosts.has(key)) delete env[key];
    if (current.config.source === 'prototype' && current.stored) {
      if (current.stored.protocol === 'openai-chat') throw new Error('Claude 引擎仅支持 Anthropic Messages 协议，请改用 CodeAI 引擎或为 Claude 引擎配置兼容 Anthropic 的网关');
      const apiKey = current.apiKey || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error(current.secretError ? `模型 API Key 读取失败：${current.secretError}` : '模型 API Key 尚未配置');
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
  async resolveModel(profileId?: string): Promise<{ protocol: ModelProtocol; baseUrl: string; model: string; apiKey: string; contextWindow: number }> {
    const { config, apiKey, secretError } = await this.read(profileId);
    if (!apiKey) throw new Error(secretError ? `模型 API Key 读取失败：${secretError}` : '模型 API Key 尚未配置');
    if (!config.model) throw new Error('模型名称尚未配置');
    return { protocol: config.protocol, baseUrl: config.baseUrl.replace(/\/+$/, ''), model: config.model, apiKey, contextWindow: config.contextWindow };
  }

  private endpoint(protocol: ModelProtocol, baseUrl: string, token: string): { url: string; headers: Record<string, string> } {
    const url = protocol === 'openai-chat' ? chatCompletionsUrl(baseUrl) : messagesUrl(baseUrl);
    const headers: Record<string, string> = protocol === 'openai-chat'
      ? { 'content-type': 'application/json', authorization: `Bearer ${token}` }
      : { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' };
    return { url, headers };
  }

  /** 非流式一次文本补全（供评测 judge 使用），使用当前「模型设置」配置。 */
  async complete(system: string, user: string, maxTokens = 1024): Promise<string> {
    const current = await this.resolveModel();
    const { url, headers } = this.endpoint(current.protocol, current.baseUrl, current.apiKey);
    const body = current.protocol === 'openai-chat'
      ? { model: current.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }
      : { model: current.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] };
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`模型请求失败（HTTP ${response.status}）`);
    const result = await response.json() as ModelChatResult;
    const failure = gatewayError(result);
    if (failure) throw new Error(failure);
    const text = current.protocol === 'openai-chat'
      ? openaiChatText(result)
      : (result.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
    if (!text.trim()) throw new Error('模型未返回文本内容');
    return text;
  }

  async test(input?: ModelTestInput) {
    const current = await this.read(input?.id);
    const protocol = input?.protocol ?? current.config.protocol;
    const storedBaseUrl = (current.stored?.baseUrl || current.config.baseUrl || '').replace(/\/+$/, '');
    const requestedBaseUrl = input?.baseUrl?.trim().replace(/\/+$/, '');
    const baseUrl = requestedBaseUrl || storedBaseUrl;
    const model = input?.model || current.stored?.model || current.config.model;
    const baseUrlChanged = Boolean(requestedBaseUrl && storedBaseUrl && requestedBaseUrl.toLowerCase() !== storedBaseUrl.toLowerCase());
    if (baseUrlChanged && !input?.apiKey && current.apiKey) {
      throw new Error('修改 Base URL 后请重新填写 API Key，不能复用原地址的已存凭据');
    }
    const token = input?.apiKey || (baseUrlChanged ? '' : current.apiKey);
    if (!baseUrl) throw new Error('请填写 Base URL');
    if (!model) throw new Error('请填写模型名称');
    if (!token) throw new Error(current.secretError ? `模型 API Key 读取失败：${current.secretError}` : '请先填写 API Key');
    const { url, headers } = this.endpoint(protocol, baseUrl, token);
    const isOpenAi = protocol === 'openai-chat';
    const response = await fetch(url, {
      method: 'POST', headers,
      // 思考型模型会先把额度花在 reasoning 上，16 不够用，统一放宽到 256。
      body: JSON.stringify({ model, max_tokens: 256, messages: [{ role: 'user', content: 'Reply with OK.' }] }), signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`模型连接失败（HTTP ${response.status}）。请检查协议、Base URL、API Key 和模型名`);
    const result = await response.json() as ModelChatResult;
    const failure = gatewayError(result);
    if (failure) throw new Error(`模型连接失败：${failure}`);
    const hasText = isOpenAi
      ? !!openaiChatText(result)
        // 网关隐藏 reasoning_content 时，合法 chat.completion 形状（choices[0].message 存在）已说明端点/Key/模型可用。
        || (Array.isArray(result.choices) && result.choices.length > 0 && !!result.choices[0]?.message)
      // Anthropic 网关在 max_tokens 截断时可只返回 thinking 等 block；非空 content 数组已说明端点/Key/模型可用。
      : Array.isArray(result.content) && result.content.length > 0;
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
