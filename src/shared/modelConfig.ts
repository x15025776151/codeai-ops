import { z } from 'zod';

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
