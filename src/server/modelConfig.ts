import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, parseContextWindow } from '../shared/modelConfig.js';
import type { ModelProfileInput, ModelProtocol, ModelTestInput, PublicModelConfig, PublicModelProfile, PublicModelSettings } from '../shared/modelConfig.js';
import type { SecretStore } from './connectors.js';
import { log } from './log.js';
import { MODEL_SECRET_ID } from '../shared/envTransfer.js';

export const DEFAULT_COMPLETE_TIMEOUT_MS = 120_000;

/** 非流式单次补全默认超时（毫秒）：默认 120s，可由 CODEAI_OPS_COMPLETE_TIMEOUT_MS 覆盖。 */
export function completeTimeoutMs(): number {
  const raw = process.env.CODEAI_OPS_COMPLETE_TIMEOUT_MS;
  if (!raw) return DEFAULT_COMPLETE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_COMPLETE_TIMEOUT_MS;
}

const LEGACY_PROFILE_ID = 'default';
const secretIdOf = (profileId: string) => profileId === LEGACY_PROFILE_ID ? MODEL_SECRET_ID : `${MODEL_SECRET_ID}:${profileId}`;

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

type ModelContentBlock = {
  type?: string;
  text?: unknown;
  content?: unknown;
};

type ModelChatResult = {
  content?: string | ModelContentBlock[];
  stop_reason?: string;
  choices?: Array<{
    message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; refusal?: unknown };
    text?: unknown;
    finish_reason?: string;
  }>;
  error?: unknown;
  code?: unknown;
  message?: unknown;
  msg?: unknown;
  detail?: unknown;
};

const RETRY_MIN_MAX_TOKENS = 16_384;

function extractPartText(part: unknown): string {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') return '';
  const record = part as { text?: unknown; content?: unknown };
  if (typeof record.text === 'string') return record.text;
  if (record.text && typeof record.text === 'object' && typeof (record.text as { value?: unknown }).value === 'string') {
    return (record.text as { value: string }).value;
  }
  if (typeof record.content === 'string') return record.content;
  return '';
}

function openaiContentText(choice: NonNullable<ModelChatResult['choices']>[number] | undefined): string {
  const content = choice?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map(extractPartText).join('')
      : '';
  if (text.trim()) return text.trim();
  if (typeof choice?.text === 'string' && choice.text.trim()) return choice.text.trim();
  return '';
}

/** OpenAI Chat 连通性探测取文本：content / choices[0].text / 思考字段（仅 test() 使用）。 */
function openaiChatText(result: ModelChatResult): string {
  const choice = result.choices?.[0];
  const content = openaiContentText(choice);
  if (content) return content;
  for (const value of [choice?.message?.reasoning_content, choice?.message?.reasoning]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

type CompletionExtract = {
  text: string;
  truncated: boolean;
  reasoningOnly: boolean;
  refusal?: string;
  finishReason?: string;
  contentTypes?: string[];
  hasPayload: boolean;
};

/** 非流式补全取正文：兼容多形态内容块，绝不回落到 reasoning_content/thinking，并识别截断与拒答。 */
function extractCompletionResult(result: ModelChatResult, protocol: ModelProtocol): CompletionExtract {
  if (protocol === 'openai-chat') {
    const choice = result.choices?.[0];
    const text = openaiContentText(choice);
    const hasReasoning = [choice?.message?.reasoning_content, choice?.message?.reasoning]
      .some(value => typeof value === 'string' && value.trim().length > 0);
    const refusal = typeof choice?.message?.refusal === 'string' && choice.message.refusal.trim()
      ? choice.message.refusal.trim()
      : undefined;
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined;
    return {
      text,
      truncated: finishReason === 'length',
      reasoningOnly: !text && hasReasoning,
      ...(refusal ? { refusal } : {}),
      ...(finishReason ? { finishReason } : {}),
      hasPayload: Boolean(choice?.message || typeof choice?.text === 'string'),
    };
  }
  if (typeof result.content === 'string') {
    const finishReason = typeof result.stop_reason === 'string' ? result.stop_reason : undefined;
    return {
      text: result.content,
      truncated: finishReason === 'max_tokens',
      reasoningOnly: false,
      ...(finishReason ? { finishReason } : {}),
      hasPayload: true,
    };
  }
  const blocks = Array.isArray(result.content) ? result.content : [];
  const text = blocks
    .filter(block => block && (block.type === 'text' || block.type === 'output_text' || block.type === undefined))
    .map(extractPartText)
    .join('');
  const contentTypes = blocks.map(block => block?.type ?? 'unknown');
  const hasThinking = blocks.some(block => block?.type === 'thinking' || block?.type === 'redacted_thinking');
  const finishReason = typeof result.stop_reason === 'string' ? result.stop_reason : undefined;
  return {
    text,
    truncated: finishReason === 'max_tokens',
    reasoningOnly: !text.trim() && hasThinking,
    ...(finishReason ? { finishReason } : {}),
    ...(contentTypes.length ? { contentTypes } : {}),
    hasPayload: Array.isArray(result.content),
  };
}

function isTimeoutError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TimeoutError';
}

/** 部分网关以 HTTP 200 返回错误包（{ error: ... } 或无 choices/content 时的 { code, msg/message }），把真实原因透出。 */
function gatewayError(result: ModelChatResult): string {
  if (!result || typeof result !== 'object') return '';
  const error = result.error;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; msg?: unknown; detail?: unknown };
    for (const candidate of [record.message, record.msg, record.detail]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
  }
  const hasModelShape = Array.isArray(result.choices) || Array.isArray(result.content) || typeof result.content === 'string';
  if (!hasModelShape) {
    for (const candidate of [result.message, result.msg, result.detail]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        const code = typeof result.code === 'string' || typeof result.code === 'number' ? `（code=${result.code}）` : '';
        return `${candidate.trim()}${code}`;
      }
    }
  }
  return '';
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
    const config: PublicModelConfig = {
      provider: '', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: '',
      contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, keyConfigured: false, source: 'missing',
    };
    return { config, apiKey: '' };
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

  /** 把「模型设置」页解析成一次请求所需的连接信息。 */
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

  private async fetchCompletion(
    current: { protocol: ModelProtocol; baseUrl: string; model: string; apiKey: string },
    system: string,
    user: string,
    maxTokens: number,
    timeoutMs: number,
    extra: { disableThinking?: boolean } = {},
  ): Promise<ModelChatResult> {
    const { url, headers } = this.endpoint(current.protocol, current.baseUrl, current.apiKey);
    const body = current.protocol === 'openai-chat'
      ? { model: current.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }
      : {
          model: current.model,
          max_tokens: maxTokens,
          system,
          messages: [{ role: 'user', content: user }],
          ...(extra.disableThinking ? { thinking: { type: 'disabled' } } : {}),
        };
    try {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(`模型请求失败（HTTP ${response.status}）`);
      return await response.json() as ModelChatResult;
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new Error(`模型请求超时（超过 ${Math.round(timeoutMs / 1000)}s），请稍后重试或检查模型服务响应速度`);
      }
      throw error;
    }
  }

  /** 非流式一次文本补全（供评测 judge、经验提炼、记忆体检、排查手册草稿等使用），使用当前「模型设置」配置。 */
  async complete(system: string, user: string, maxTokens = 1024, options?: { timeoutMs?: number }): Promise<string> {
    const current = await this.resolveModel();
    const timeoutMs = options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : completeTimeoutMs();
    let effectiveMaxTokens = maxTokens;
    let disableThinking = false;
    let lastExtracted: CompletionExtract | undefined;
    let lastKeys: string[] = [];

    for (let attempt = 1; attempt <= 2; attempt++) {
      let result: ModelChatResult;
      try {
        result = await this.fetchCompletion(current, system, user, effectiveMaxTokens, timeoutMs, { disableThinking });
      } catch (error) {
        // 若网关拒绝 thinking: disabled（HTTP 400），退回仅提额重试一次
        if (attempt === 2 && disableThinking && error instanceof Error && /HTTP 400/.test(error.message)) {
          result = await this.fetchCompletion(current, system, user, effectiveMaxTokens, timeoutMs);
        } else {
          throw error;
        }
      }
      const failure = gatewayError(result);
      if (failure) throw new Error(failure);
      const extracted = extractCompletionResult(result, current.protocol);
      lastExtracted = extracted;
      lastKeys = result && typeof result === 'object' ? Object.keys(result).slice(0, 12) : [];

      if (extracted.truncated) {
        log('warn', 'model.complete.truncated', {
          protocol: current.protocol, model: current.model, maxTokens: effectiveMaxTokens,
          attempt, textLength: extracted.text.length, reasoningOnly: extracted.reasoningOnly,
        });
      }
      if (extracted.text.trim()) return extracted.text;

      log('warn', 'model.complete.empty', {
        protocol: current.protocol, model: current.model, maxTokens: effectiveMaxTokens,
        attempt, finishReason: extracted.finishReason, truncated: extracted.truncated,
        reasoningOnly: extracted.reasoningOnly, contentTypes: extracted.contentTypes, keys: lastKeys,
      });

      if (extracted.refusal) throw new Error(`模型拒绝响应：${extracted.refusal}`);
      if (extracted.finishReason === 'content_filter' || extracted.finishReason === 'refusal') {
        throw new Error(`模型输出被安全策略拦截（${extracted.finishReason}）`);
      }
      if (attempt === 2 || !extracted.hasPayload) break;

      // 首次空正文自愈：截断或纯思考时提升 max_tokens（Anthropic 纯思考时关闭 thinking）；偶发空响应直接重试一次。
      if (extracted.truncated || extracted.reasoningOnly) {
        effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, RETRY_MIN_MAX_TOKENS);
        if (current.protocol === 'anthropic-messages' && extracted.reasoningOnly) disableThinking = true;
      }
    }

    if (lastExtracted?.truncated) {
      throw new Error(`模型输出达到长度上限（max_tokens=${effectiveMaxTokens}），${lastExtracted.reasoningOnly ? '思考过程耗尽额度' : '未产出最终文本内容'}`);
    }
    if (lastExtracted?.reasoningOnly) throw new Error('模型仅返回了思考过程，未输出最终文本内容');
    const detail = lastExtracted?.finishReason
      ? `（finish_reason: ${lastExtracted.finishReason}）`
      : lastKeys.length && !lastExtracted?.hasPayload
        ? `（响应字段：${lastKeys.join(', ')}）`
        : '';
    throw new Error(`模型未返回文本内容${detail}`);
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
}
