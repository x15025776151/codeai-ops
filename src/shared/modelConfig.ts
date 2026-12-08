import { z } from 'zod';

export const modelConfigInput = z.object({
  provider: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().url().max(500),
  model: z.string().trim().min(1).max(180),
  apiKey: z.string().max(1800).optional(),
}).strict();

export type ModelConfigInput = z.infer<typeof modelConfigInput>;
export type PublicModelConfig = { provider: string; baseUrl: string; model: string; keyConfigured: boolean; source: 'prototype' | 'claude-settings' | 'missing' };
