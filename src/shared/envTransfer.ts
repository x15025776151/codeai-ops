import { z } from 'zod';
import type { ProjectSkill } from './contracts.js';

export const ENV_BUNDLE_FORMAT = 'codeai-ops-env';
export const ENV_BUNDLE_VERSION = 1;
export const MODEL_SECRET_ID = 'ops-prototype:model-api-key';

export const envExportInput = z.object({
  projectIds: z.array(z.string().min(1).max(120)).min(1).max(200).optional(),
  includeModelConfig: z.boolean().default(true),
  includeSecrets: z.boolean().default(false),
  passphrase: z.string().min(6).max(200).optional(),
}).strict().refine(value => !value.includeSecrets || (value.passphrase?.length ?? 0) >= 6, { message: '导出凭据必须设置至少 6 位口令' });

export const envImportValidateInput = z.object({
  bundle: z.unknown(),
  passphrase: z.string().max(200).optional(),
}).strict();

export const envImportInput = z.object({
  bundle: z.unknown(),
  passphrase: z.string().max(200).optional(),
  mode: z.enum(['merge', 'replace']),
  repoPaths: z.record(z.string(), z.string().min(1).max(4096)).default({}),
}).strict();

export type EnvExportInput = z.infer<typeof envExportInput>;
export type EnvImportInput = z.infer<typeof envImportInput>;

export type EnvBundle = {
  format: typeof ENV_BUNDLE_FORMAT;
  version: typeof ENV_BUNDLE_VERSION;
  exportedAt: string;
  projects: Array<{
    id: string;
    name: string;
    repositories: Array<{ id: string; name: string; path: string; description?: string; productionCommits?: Record<string, string>; productionCommit?: string; enabled?: boolean }>;
    resources: Array<Record<string, unknown>>;
    knowledge?: string;
    skills?: ProjectSkill[];
  }>;
  modelConfig?: { provider: string; protocol?: 'anthropic-messages' | 'openai-chat'; baseUrl: string; model: string; contextWindow?: number };
  secrets?: { encrypted: true; data: string };
};

export type EnvImportSummary = {
  projects: Array<{
    id: string;
    name: string;
    repositories: Array<{ id: string; name: string; path: string; exists: boolean }>;
    resourceCount: number;
  }>;
  modelConfig?: { provider: string; protocol?: 'anthropic-messages' | 'openai-chat'; baseUrl: string; model: string; contextWindow?: number };
  secrets: { included: boolean; decryptedOk: boolean };
};

export type EnvImportResult = {
  applied: { projects: number; repositories: number; resources: number };
  warnings: string[];
};
