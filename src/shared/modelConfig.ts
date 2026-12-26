import { z } from 'zod';
import type { AgentEngineId } from './contracts.js';

export const modelProtocol = z.enum(['anthropic-messages', 'openai-chat']);
export type ModelProtocol = z.infer<typeof modelProtocol>;

export const modelProfileInput = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.string().trim().min(1).max(120),
  protocol: modelProtocol.optional(),
  baseUrl: z.string().trim().url().max(500),
  model: z.string().trim().min(1).max(180),
  apiKey: z.string().max(1800).optional(),
}).strict();

export const modelTestInput = z.object({
  id: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().max(120).optional(),
  provider: z.string().trim().max(120).optional(),
  protocol: modelProtocol.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  model: z.string().trim().max(180).optional(),
  apiKey: z.string().max(1800).optional(),
}).strict();

export type ModelProfileInput = z.infer<typeof modelProfileInput>;
export type ModelTestInput = z.infer<typeof modelTestInput>;

export type PublicModelProfile = {
  id: string; name: string; provider: string; protocol: ModelProtocol;
  baseUrl: string; model: string; keyConfigured: boolean;
};

export type PublicModelConfig = { id?: string; name?: string; provider: string; protocol: ModelProtocol; baseUrl: string; model: string; keyConfigured: boolean; keyError?: string; source: 'prototype' | 'claude-settings' | 'missing' };

export type PublicModelSettings = { profiles: PublicModelProfile[]; activeId: string; active: PublicModelConfig };

/** 各引擎偏好的模型协议：Claude 引擎用 Anthropic Messages，CodeAI 引擎优先 OpenAI Chat。 */
export const ENGINE_PREFERRED_PROTOCOL: Record<AgentEngineId, ModelProtocol> = {
  claude: 'anthropic-messages',
  codeai: 'openai-chat',
};

/**
 * 引擎切换时应自动切到的模型配置 id：
 * 当前激活配置协议不符合该引擎偏好协议时，返回列表中第一个符合该协议的配置 id；
 * 已符合或不存在符合协议的配置时返回 undefined（不切换）。
 */
export function preferredProfileIdForEngine(profiles: PublicModelProfile[], activeId: string, engine: AgentEngineId): string | undefined {
  const protocol = ENGINE_PREFERRED_PROTOCOL[engine];
  const active = profiles.find(profile => profile.id === activeId) ?? profiles[0];
  if (active?.protocol === protocol) return undefined;
  return profiles.find(profile => profile.protocol === protocol)?.id;
}
