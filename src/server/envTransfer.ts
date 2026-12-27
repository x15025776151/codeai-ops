import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_ENVIRONMENT, normalizeEnvironmentName, PROJECT_KNOWLEDGE_MAX, projectSkillInput, resourceInput, SKILLS_MAX, type Project, type Repository, type Resource, type Run } from '../shared/contracts.js';
import { ENV_BUNDLE_FORMAT, ENV_BUNDLE_VERSION, MODEL_SECRET_ID, type EnvBundle, type EnvImportResult, type EnvImportSummary } from '../shared/envTransfer.js';
import type { SecretStore } from './connectors.js';
import type { ModelConfigService } from './modelConfig.js';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../shared/modelConfig.js';
import { repoRoot, resolveCommit } from './repository.js';
import { convertRawDockerViaResources } from './resourceMigration.js';

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function deriveKey(passphrase: string, salt: Buffer) {
  return scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS);
}

/** 凭据以口令加密：scrypt 派生密钥 + AES-256-GCM，格式 v1:salt:iv:tag:ciphertext（base64）。 */
export function encryptSecrets(values: Record<string, string>, passphrase: string) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${salt.toString('base64')}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptSecrets(data: string, passphrase: string | undefined): Record<string, string> {
  const parts = data.split(':');
  if (parts.length !== 5 || parts[0] !== 'v1' || !passphrase) throw new Error('口令错误或密文已损坏');
  try {
    const salt = Buffer.from(parts[1], 'base64');
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const ciphertext = Buffer.from(parts[4], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { throw new Error('口令错误或密文已损坏'); }
}

const repositoryBundleSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  path: z.string().min(1).max(4096),
  description: z.string().max(500).optional(),
  productionCommits: z.record(z.string().min(1).max(40), z.string().regex(/^[0-9a-fA-F]{7,40}$/)).optional(),
  productionCommit: z.string().regex(/^[0-9a-fA-F]{7,40}$/).optional(),
  enabled: z.boolean().optional(),
});

const envBundleSchema = z.object({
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
  })),
  modelConfig: z.object({ provider: z.string().min(1).max(120), protocol: z.enum(['anthropic-messages', 'openai-chat']).optional(), baseUrl: z.string().min(1).max(500), model: z.string().min(1).max(180), contextWindow: z.number().int().positive().optional() }).optional(),
  secrets: z.object({ encrypted: z.literal(true), data: z.string().min(1) }).optional(),
});
export type ValidatedBundle = z.infer<typeof envBundleSchema>;

function parseBundle(raw: unknown): ValidatedBundle {
  if (!raw || typeof raw !== 'object' || (raw as { format?: unknown }).format !== ENV_BUNDLE_FORMAT) throw new Error('不是有效的 Ops 环境包文件');
  const version = (raw as { version?: unknown }).version;
  if (version !== ENV_BUNDLE_VERSION) throw new Error(`不支持的环境包版本: ${String(version)}`);
  const parsed = envBundleSchema.safeParse(raw);
  if (!parsed.success) throw new Error('环境包内容格式无效');
  return parsed.data;
}

export async function buildEnvBundle(options: {
  projects: Project[];
  secrets: SecretStore;
  modelConfig: Pick<ModelConfigService, 'read'>;
  includeModelConfig: boolean;
  includeSecrets: boolean;
  passphrase?: string;
}): Promise<EnvBundle> {
  const projects = options.projects.map(project => ({
    id: project.id,
    name: project.name,
    repositories: project.repositories.map(repository => ({
      id: repository.id,
      name: repository.name,
      path: repository.path,
      ...(repository.description ? { description: repository.description } : {}),
      ...(repository.productionCommits && Object.keys(repository.productionCommits).length ? { productionCommits: repository.productionCommits } : {}),
      ...(repository.enabled !== undefined ? { enabled: repository.enabled } : {}),
    })),
    resources: project.resources.map(resource => ({ ...resource }) as Record<string, unknown>),
    ...(project.knowledge ? { knowledge: project.knowledge } : {}),
    ...(project.skills?.length ? { skills: project.skills } : {}),
  }));
  const model = options.includeModelConfig ? await options.modelConfig.read() : undefined;
  const modelConfig = model?.stored ? { provider: model.stored.provider, protocol: model.stored.protocol, baseUrl: model.stored.baseUrl, model: model.stored.model, contextWindow: model.stored.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS } : undefined;
  let secrets: EnvBundle['secrets'];
  if (options.includeSecrets) {
    const values: Record<string, string> = {};
    for (const project of options.projects) {
      for (const resource of project.resources) {
        const value = await options.secrets.get(resource.id).catch(() => '');
        if (value) values[resource.id] = value;
      }
    }
    if (model?.apiKey) values[MODEL_SECRET_ID] = model.apiKey;
    secrets = { encrypted: true, data: encryptSecrets(values, options.passphrase ?? '') };
  }
  return {
    format: ENV_BUNDLE_FORMAT,
    version: ENV_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    projects,
    ...(modelConfig ? { modelConfig } : {}),
    ...(secrets ? { secrets } : {}),
  };
}

export async function analyzeEnvBundle(
  raw: unknown,
  passphrase: string | undefined,
  resolveRepo: (input: string) => Promise<string> = repoRoot,
): Promise<{ bundle: ValidatedBundle; summary: EnvImportSummary; secretValues?: Record<string, string> }> {
  const bundle = parseBundle(raw);
  const secretValues = bundle.secrets ? decryptSecrets(bundle.secrets.data, passphrase) : undefined;
  const projects: EnvImportSummary['projects'] = [];
  for (const project of bundle.projects) {
    const repositories: EnvImportSummary['projects'][number]['repositories'] = [];
    for (const repository of project.repositories) {
      let exists = false;
      try { await resolveRepo(repository.path); exists = true; } catch { exists = false; }
      repositories.push({ id: repository.id, name: repository.name, path: repository.path, exists });
    }
    projects.push({ id: project.id, name: project.name, repositories, resourceCount: project.resources.length });
  }
  return {
    bundle,
    summary: {
      projects,
      ...(bundle.modelConfig ? { modelConfig: bundle.modelConfig } : {}),
      secrets: { included: !!bundle.secrets, decryptedOk: !!secretValues },
    },
    secretValues,
  };
}

export async function applyEnvBundle(options: {
  bundle: ValidatedBundle;
  secretValues?: Record<string, string>;
  mode: 'merge' | 'replace';
  repoPaths: Record<string, string>;
  existing: { projects: Map<string, Project>; runs: Map<string, Run>; evaluations: Map<string, Run> };
  secrets: SecretStore;
  modelConfig: { save(stored: { provider: string; protocol?: 'anthropic-messages' | 'openai-chat'; baseUrl: string; model: string; contextWindow?: number }, apiKey?: string): Promise<unknown> };
  persist: () => Promise<void>;
  dataDir: string;
  resolveRepo?: (input: string) => Promise<string>;
}): Promise<EnvImportResult> {
  const resolveRepo = options.resolveRepo ?? repoRoot;
  const warnings: string[] = [];
  const imported: Project[] = [];
  const dockerSecretSources = new Map<string, string>();
  for (const rawProject of options.bundle.projects) {
    const repositories: Repository[] = [];
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();
    for (const rawRepository of rawProject.repositories) {
      const candidate = options.repoPaths[rawRepository.id] ?? rawRepository.path;
      let root: string;
      try { root = await resolveRepo(candidate); }
      catch {
        warnings.push(`项目「${rawProject.name}」的仓库「${rawRepository.name}」路径不可用，已跳过: ${candidate}`);
        continue;
      }
      if (seenPaths.has(root) || seenNames.has(rawRepository.name)) {
        warnings.push(`项目「${rawProject.name}」的仓库「${rawRepository.name}」与同项目其他仓库重复，已跳过`);
        continue;
      }
      seenPaths.add(root);
      seenNames.add(rawRepository.name);
      const rawCommits = rawRepository.productionCommits ?? (rawRepository.productionCommit ? { [DEFAULT_ENVIRONMENT]: rawRepository.productionCommit } : {});
      const productionCommits: Record<string, string> = {};
      for (const [rawEnvironment, commit] of Object.entries(rawCommits)) {
        const environment = normalizeEnvironmentName(rawEnvironment);
        try { productionCommits[environment] = await resolveCommit(root, commit); }
        catch { warnings.push(`项目「${rawProject.name}」的仓库「${rawRepository.name}」资源组「${environment}」的生产 commit ${commit} 不存在于仓库历史中，已忽略`); }
      }
      repositories.push({
        id: rawRepository.id,
        name: rawRepository.name,
        path: root,
        ...(rawRepository.description ? { description: rawRepository.description } : {}),
        ...(Object.keys(productionCommits).length ? { productionCommits } : {}),
        ...(rawRepository.enabled !== undefined ? { enabled: rawRepository.enabled } : {}),
      });
    }
    if (!repositories.length) {
      warnings.push(`项目「${rawProject.name}」没有可用仓库，已跳过`);
      continue;
    }
    const resources: Resource[] = [];
    const converted = convertRawDockerViaResources(rawProject.resources);
    for (const [dockerId, sshId] of converted.secretSources) dockerSecretSources.set(dockerId, sshId);
    for (const rawResource of converted.resources) {
      const { id, enabled, ...config } = rawResource;
      const parsed = resourceInput.safeParse(config);
      if (!parsed.success) {
        warnings.push(`项目「${rawProject.name}」中有一项环境资源格式无效，已跳过`);
        continue;
      }
      resources.push({ ...parsed.data, ...(typeof enabled === 'boolean' ? { enabled } : {}), id: typeof id === 'string' && id ? id : randomUUID() } as Resource);
    }
    imported.push({ id: rawProject.id, name: rawProject.name, repositories, resources, ...(rawProject.knowledge ? { knowledge: rawProject.knowledge } : {}), ...(rawProject.skills?.length ? { skills: rawProject.skills } : {}) });
  }

  const { existing } = options;
  const prevProjects = new Map(existing.projects);
  const prevRuns = new Map(existing.runs);
  const prevEvaluations = new Map(existing.evaluations);
  const importedResourceIds = new Set(imported.flatMap(project => project.resources.map(resource => resource.id)));
  const removedResourceIds = new Set<string>();
  let nextProjects: Map<string, Project>;
  let nextRuns: Map<string, Run>;
  let nextEvaluations: Map<string, Run>;

  if (options.mode === 'replace') {
    nextProjects = new Map(imported.map(project => [project.id, project]));
    const importedProjectIds = new Set(imported.map(project => project.id));
    for (const project of existing.projects.values()) {
      for (const resource of project.resources) if (!importedResourceIds.has(resource.id)) removedResourceIds.add(resource.id);
    }
    nextRuns = new Map([...existing.runs].filter(([, run]) => importedProjectIds.has(run.projectId)));
    nextEvaluations = new Map([...existing.evaluations].filter(([, run]) => importedProjectIds.has(run.projectId)));
    try {
      await copyFile(path.join(options.dataDir, 'state.json'), path.join(options.dataDir, `state.json.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`));
    } catch { /* first run: no state file to back up */ }
  } else {
    nextProjects = new Map(existing.projects);
    for (const project of imported) {
      const previous = nextProjects.get(project.id);
      if (previous) {
        const nextResourceIds = new Set(project.resources.map(resource => resource.id));
        for (const resource of previous.resources) if (!nextResourceIds.has(resource.id)) removedResourceIds.add(resource.id);
      }
      nextProjects.set(project.id, project);
    }
    nextRuns = new Map(existing.runs);
    nextEvaluations = new Map(existing.evaluations);
  }

  const replaceMap = <K, V>(target: Map<K, V>, source: Map<K, V>) => {
    target.clear();
    for (const [key, value] of source) target.set(key, value);
  };
  try {
    replaceMap(existing.projects, nextProjects);
    replaceMap(existing.runs, nextRuns);
    replaceMap(existing.evaluations, nextEvaluations);

    for (const resourceId of removedResourceIds) await options.secrets.delete(resourceId).catch(() => undefined);
    if (options.secretValues) {
      for (const [dockerId, sshId] of dockerSecretSources) {
        const value = options.secretValues[sshId];
        if (value) options.secretValues[dockerId] = value;
      }
      for (const [id, value] of Object.entries(options.secretValues)) {
        if (!value) continue;
        if (id !== MODEL_SECRET_ID && !importedResourceIds.has(id)) continue;
        await options.secrets.set(id, value);
      }
    }
    if (options.bundle.modelConfig) await options.modelConfig.save(options.bundle.modelConfig, options.secretValues?.[MODEL_SECRET_ID]);
    await options.persist();
  } catch (error) {
    replaceMap(existing.projects, prevProjects);
    replaceMap(existing.runs, prevRuns);
    replaceMap(existing.evaluations, prevEvaluations);
    throw error;
  }

  return {
    applied: {
      projects: imported.length,
      repositories: imported.reduce((total, project) => total + project.repositories.length, 0),
      resources: imported.reduce((total, project) => total + project.resources.length, 0),
    },
    warnings,
  };
}
