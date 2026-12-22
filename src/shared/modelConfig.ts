import { z } from 'zod';

export const modelProtocol = z.enum(['anthropic-messages', 'openai-chat']);
export type ModelProtocol = z.infer<typeof modelProtocol>;

export const modelConfigInput = z.object({
  provider: z.string().trim().min(1).max(120),
  protocol: modelProtocol.optional(),
  baseUrl: z.string().trim().url().max(500),
  model: z.string().trim().min(1).max(180),
  apiKey: z.string().max(1800).optional(),
}).strict();

export type ModelConfigInput = z.infer<typeof modelConfigInput>;
export type PublicModelConfig = { provider: string; protocol: ModelProtocol; baseUrl: string; model: string; keyConfigured: boolean; source: 'prototype' | 'claude-settings' | 'missing' };
