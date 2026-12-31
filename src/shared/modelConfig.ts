import { z } from 'zod';
import { CONTEXT_WINDOW_TOKENS, httpBaseUrl } from './contracts.js';

export const modelProtocol = z.enum(['anthropic-messages', 'openai-chat']);
export type ModelProtocol = z.infer<typeof modelProtocol>;

export const DEFAULT_CONTEXT_WINDOW_TOKENS = CONTEXT_WINDOW_TOKENS;
export const MIN_CONTEXT_WINDOW_TOKENS = 1_000;
export const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;

/** 支持 "200k" / "500k" / "1m" / "1.5m" / 200000 等写法，返回 token 整数；非法或越界返回 undefined。 */
export function parseContextWindow(input: string | number): number | undefined {
  let tokens: number;
  if (typeof input === 'number') tokens = input;
  else {
    const match = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(input);
    if (!match) return undefined;
    const unit = match[2].toLowerCase();
    tokens = Math.round(Number(match[1]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1));
  }
  if (!Number.isInteger(tokens) || tokens < MIN_CONTEXT_WINDOW_TOKENS || tokens > MAX_CONTEXT_WINDOW_TOKENS) return undefined;
  return tokens;
}

/** 200000 → "200k"，1000000 → "1m"，非整千时返回十进制字符串。 */
export function formatContextWindow(tokens: number): string {
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
}

const contextWindowField = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const parsed = parseContextWindow(value);
  if (parsed === undefined) {
    ctx.addIssue({ code: 'custom', message: '上下文长度格式无效，请填写如 200k / 500k / 1m' });
    return z.NEVER;
  }
  return parsed;
});

export const modelProfileInput = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.string().trim().min(1).max(120),
  protocol: modelProtocol.optional(),
  baseUrl: httpBaseUrl('Base URL', 500),
  model: z.string().trim().min(1).max(180),
  apiKey: z.string().max(1800).optional(),
  contextWindow: contextWindowField.optional(),
}).strict();

export const modelTestInput = z.object({
  id: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().max(120).optional(),
  provider: z.string().trim().max(120).optional(),
  protocol: modelProtocol.optional(),
  baseUrl: z.union([z.literal(''), httpBaseUrl('Base URL', 500)]).optional(),
  model: z.string().trim().max(180).optional(),
  apiKey: z.string().max(1800).optional(),
}).strict();

export type ModelProfileInput = z.infer<typeof modelProfileInput>;
export type ModelTestInput = z.infer<typeof modelTestInput>;

export type PublicModelProfile = {
  id: string; name: string; provider: string; protocol: ModelProtocol;
  baseUrl: string; model: string; contextWindow: number; keyConfigured: boolean;
};

export type PublicModelConfig = { id?: string; name?: string; provider: string; protocol: ModelProtocol; baseUrl: string; model: string; contextWindow: number; keyConfigured: boolean; keyError?: string; source: 'prototype' | 'missing' };

export type PublicModelSettings = { profiles: PublicModelProfile[]; activeId: string; active: PublicModelConfig };
