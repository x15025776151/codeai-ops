import { z } from 'zod';
import type { Report, RunMode } from './reportContract.js';

export const SHARE_EXPIRY_PRESETS = ['24h', '7d', '30d', 'never'] as const;
export type ShareExpiryPreset = typeof SHARE_EXPIRY_PRESETS[number];

export const SHARE_EXPIRY_MS: Record<Exclude<ShareExpiryPreset, 'never'>, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '30d': 30 * 24 * 3_600_000,
};

export const createRunShareInput = z.object({
  expiresIn: z.enum(SHARE_EXPIRY_PRESETS).default('7d'),
  includeEvidence: z.boolean().default(true),
  title: z.string().trim().min(1).max(200).optional(),
}).strict();

export type CreateRunShareInput = z.input<typeof createRunShareInput>;

export type SharedTurn = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  at: string;
  status?: 'pending' | 'completed' | 'failed' | 'cancelled';
  error?: string;
  report?: Report;
};

export type SharedEvidenceItem = {
  id: string;
  operation: string;
  /** 仅暴露人类可读的资源名称与类型（如 "prod-db (mysql)"），不暴露 UUID / 主机 / 凭据。 */
  resourceLabel?: string;
  at: string;
  excerpt: string;
};

export type SharedRunSnapshot = {
  shareId: string;
  title: string;
  projectName: string;
  symptom: string;
  mode: RunMode;
  environment: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
  sharedAt: string;
  expiresAt: string | null;
  includeEvidence: boolean;
  turns: SharedTurn[];
  evidence: SharedEvidenceItem[];
};

export type RunShareSummary = {
  id: string;
  token: string;
  runId: string;
  title: string;
  includeEvidence: boolean;
  createdAt: string;
  expiresAt: string | null;
};
