import { z } from 'zod';
import { MEMORY_POLICIES, PROJECT_MEMORIES_MAX, PROJECT_KNOWLEDGE_MAX, projectMemorySchema, projectSkillInput, SKILLS_MAX } from './contracts.js';
import { modelProtocol, type ModelProtocol } from './modelConfig.js';

export const ENV_BUNDLE_FORMAT = 'codeai-ops-env';
export const ENV_BUNDLE_VERSION = 1;
export const MODEL_SECRET_ID = 'ops-prototype:model-api-key';

const repositoryBundleSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  path: z.string().min(1).max(4096),
  description: z.string().max(500).optional(),
  productionCommits: z.record(z.string().min(1).max(40), z.string().regex(/^[0-9a-fA-F]{7,40}$/)).optional(),
  productionCommit: z.string().regex(/^[0-9a-fA-F]{7,40}$/).optional(),
  enabled: z.boolean().optional(),
});

export const envBundleSchema = z.object({
  format: z.literal(ENV_BUNDLE_FORMAT),
  version: z.literal(ENV_BUNDLE_VERSION),
  exportedAt: z.string(),
  projects: z.array(z.object({
    id: z.string().min(1).max(120),
    name: z.string().min(1).max(120),
    repositories: z.array(repositoryBundleSchema),
    resources: z.array(z.record(z.string(), z.unknown())),
    knowledge: z.string().max(PROJECT_KNOWLEDGE_MAX).optional(),
    skills: z.array(projectSkillInput.extend({ id: z.string().min(1).max(120) })).max(SKILLS_MAX).optional(),
    memories: z.array(projectMemorySchema).max(PROJECT_MEMORIES_MAX).optional(),
    memoryPolicy: z.enum(MEMORY_POLICIES).optional(),
  })),
  modelConfig: z.object({
    provider: z.string().min(1).max(120),
    protocol: modelProtocol.optional(),
    baseUrl: z.string().min(1).max(500),
    model: z.string().min(1).max(180),
    contextWindow: z.number().int().positive().optional(),
  }).optional(),
  secrets: z.object({ encrypted: z.literal(true), data: z.string().min(1) }).optional(),
});

export type EnvBundle = z.infer<typeof envBundleSchema>;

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

export type EnvImportSummary = {
  projects: Array<{
    id: string;
    name: string;
    repositories: Array<{ id: string; name: string; path: string; exists: boolean }>;
    resourceCount: number;
  }>;
  modelConfig?: { provider: string; protocol?: ModelProtocol; baseUrl: string; model: string; contextWindow?: number };
  secrets: { included: boolean; decryptedOk: boolean };
};

export type EnvImportResult = {
  applied: { projects: number; repositories: number; resources: number };
  warnings: string[];
};
