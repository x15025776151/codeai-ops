import { z } from 'zod';
import { environmentName } from './contracts.js';

export const resourceBatchCheckInput = z.object({
  environment: environmentName.optional(),
}).strict();

export const resourceHealthResultSchema = z.object({
  resourceId: z.string(),
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  checkedAt: z.string(),
  detail: z.string().optional(),
  error: z.string().optional(),
}).strict();

export type ResourceHealthResult = z.infer<typeof resourceHealthResultSchema>;
