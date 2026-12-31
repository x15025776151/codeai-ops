import { z } from 'zod';
import { DEFAULT_ENVIRONMENT, environmentName, httpBaseUrl, httpHeadersSchema, name } from './schemaPrimitives.js';

export const PROMETHEUS_MAX_SERIES = 20;
export const PROMETHEUS_MAX_POINTS = 200;
export const PROMETHEUS_MAX_METRICS = 200;
export const PROMETHEUS_MAX_ALERTS = 100;
export const PROMETHEUS_MAX_DOWN_TARGETS = 30;

export const prometheusResourceInput = z.object({
  kind: z.literal('prometheus'),
  name,
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  baseUrl: httpBaseUrl('Prometheus 地址'),
  auth: z.enum(['none', 'bearer', 'basic']).default('none'),
  headers: httpHeadersSchema.optional(),
  insecureTls: z.boolean().optional(),
  caCert: z.string().trim().max(16384).optional(),
}).strict();
