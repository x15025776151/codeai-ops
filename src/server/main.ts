import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import express from 'express';
import { AGENT_ENGINES, DEFAULT_ENVIRONMENT, MAX_RUN_TURNS, isRepositoryEnabled, isResourceEnabled, projectInput, repositoryInput, repositoryUpdateInput, resourceRequest, resourceToggleInput, resourceUpdateRequest, resourceValidationRequest, runFollowupInput, runInput, type AgentEngineId, type Project, type Repository, type Resource, type Run, type RunStatus, type RunSummary } from '../shared/contracts.js';
import { modelConfigInput } from '../shared/modelConfig.js';
import { envExportInput, envImportInput, envImportValidateInput } from '../shared/envTransfer.js';
import { storageMigrateInput, type StorageSource } from '../shared/storage.js';
import { sumUsage } from '../shared/usage.js';
import { claudeAgent, type DiagnosticAgentPort } from './agent.js';
import { CodeAIDiagnosticAgent } from './codeaiAgent.js';
import { diagnose, appendEvent, eventTime, restoreConversation } from './diagnosis.js';
import { log } from './log.js';
import { excerpt } from './redaction.js';
import { runToMarkdown } from './reportMarkdown.js';
import { repoRoot } from './repository.js';
import { createSecrets } from './secrets.js';
import { assetBuffer, isSeaMode } from './assets.js';
import { createApiToken, isAuthorized } from './auth.js';
import { applyEnvBundle, analyzeEnvBundle, buildEnvBundle } from './envTransfer.js';
import { publicResource, readSshHostFingerprint, validateResource, type SecretStore } from './connectors.js';
import { TestEnvironmentService } from './testEnvironment.js';
import { ModelConfigService } from './modelConfig.js';
import { saveResource } from './resourceService.js';
import { bootstrapDir, copyAndVerify, resolveDataDir, validateTarget, writeLocationPointer } from './storage.js';
import { pickDirectory } from './directoryPicker.js';

const here = (() => {
  try { const url = import.meta.url; if (url) return path.dirname(fileURLToPath(url)); } catch { /* bundled cjs */ }
  return process.cwd();
})();
let dataDir = process.env.CODEAI_OPS_HOME || bootstrapDir();
const port = Number(process.env.CODEAI_OPS_PORT || 38771);
const defaultEngine: AgentEngineId = process.env.CODEAI_OPS_AGENT_ENGINE === 'claude' ? 'claude' : 'codeai';
let storageSource: StorageSource = process.env.CODEAI_OPS_HOME ? 'env' : 'default';
let storageEnvLocked = !!process.env.CODEAI_OPS_HOME;
let secrets: SecretStore = createSecrets(dataDir);
let providedSecrets = false;
const secretsRef: SecretStore = {
  get: id => secrets.get(id),
  set: (id, value) => secrets.set(id, value),
  delete: id => secrets.delete(id),
};
const projects = new Map<string, Project>();
const runs = new Map<string, Run>();
const evaluations = new Map<string, Run>();
const controllers = new Map<string, AbortController>();
let configuredAgent: DiagnosticAgentPort | undefined;
const resourceEdits = new Set<string>();
const subscribers = new Map<string, Set<express.Response>>();
const app = express();
let environment: TestEnvironmentService;
let modelConfig: ModelConfigService;
/** 数据目录变更后重绑依赖目录的服务；外部注入的 secrets 不随目录切换。 */
function bindDataDir(dir: string) {
  dataDir = dir;
  if (!providedSecrets) secrets = createSecrets(dir);
  environment = new TestEnvironmentService(path.join(dir, 'test-environment'), secretsRef, projects);
  modelConfig = new ModelConfigService(dir, secretsRef);
}
bindDataDir(dataDir);
app.disable('x-powered-by');
let apiToken: string | false = createApiToken();
app.use('/api', (req, res, next) => {
  if (apiToken === false || isAuthorized(req.headers.authorization, apiToken)) { next(); return; }
  res.setHeader('WWW-Authenticate', 'Bearer');
  res.status(401).json({ error: '未授权：请携带有效的访问令牌（启动终端打印的 Access token）' });
});
app.use(express.json({ limit: '2mb' }));
app.get('/api/v1/health', (_req, res) => res.json({ status: 'ok', version: '1.0.0' }));
app.get('/api/v1/auth/verify', (_req, res) => res.json({ data: { ok: true } }));
app.post('/api/v1/projects/pick-directory', async (_req, res) => {
  try {
    const selectedPath = await pickDirectory('选择 Git 仓库目录');
    if (!selectedPath) { res.status(204).end(); return; }
    res.json({ data: { path: selectedPath } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { res.status(500).json({ error: '目录选择器返回内容过长' }); return; }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { res.status(501).json({ error: '当前系统未安装可用的目录选择器，请手动填写仓库绝对路径' }); return; }
    res.status(204).end();
  }
});
app.get('/api/v1/storage', (_req, res) => res.json({ data: { dataDir, defaultDir: bootstrapDir(), source: storageSource, envLocked: storageEnvLocked } }));
app.post('/api/v1/storage/pick-directory', async (_req, res) => {
  try {
    const selectedPath = await pickDirectory('选择数据存储目录');
    if (!selectedPath) { res.status(204).end(); return; }
    res.json({ data: { path: selectedPath } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { res.status(500).json({ error: '目录选择器返回内容过长' }); return; }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { res.status(501).json({ error: '当前系统未安装可用的目录选择器，请手动填写目录绝对路径' }); return; }
    res.status(204).end();
  }
});
app.post('/api/v1/storage/migrate', async (req, res) => {
  if (storageEnvLocked) { res.status(409).json({ error: '当前数据目录由环境变量 CODEAI_OPS_HOME 指定，无法在页面更改' }); return; }
  if (controllers.size > 0 || resourceEdits.size > 0 || (await environment.status()).running) {
    res.status(409).json({ error: '有诊断、环境修改或测试环境正在运行，请完成后重试' }); return;
  }
  let input: ReturnType<typeof storageMigrateInput.parse>;
  try { input = storageMigrateInput.parse(req.body ?? {}); }
  catch { res.status(400).json({ error: '请填写有效的目标目录' }); return; }
  let target: string;
  try { target = await validateTarget(dataDir, input.targetDir); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '目标目录不可用' }); return; }
  const previousDir = dataDir;
  let migratedFiles: number;
  try { migratedFiles = await copyAndVerify(previousDir, target); }
  catch (error) { res.status(500).json({ error: error instanceof Error ? error.message : '数据迁移失败' }); return; }
  try {
    await persistQueue;
    bindDataDir(target);
    await persist();
    await writeLocationPointer(bootstrapDir(), target);
  } catch (error) {
    bindDataDir(previousDir);
    await persist().catch(() => undefined);
    res.status(500).json({ error: `切换数据目录失败：${error instanceof Error ? error.message : String(error)}` });
    return;
  }
  storageSource = target === path.resolve(bootstrapDir()) ? 'default' : 'pointer';
  res.json({ data: { dataDir: target, previousDir, keptOldCopy: true, migratedFiles } });
});
app.get('/api/v1/model-config', async (_req, res) => res.json({ data: (await modelConfig.read()).config }));
app.get('/api/v1/agent-engine', (_req, res) => res.json({ data: { default: defaultEngine, engines: AGENT_ENGINES } }));
app.put('/api/v1/model-config', async (req, res) => {
  try {
    const input = modelConfigInput.parse(req.body);
    if (!input.apiKey && !(await modelConfig.read()).config.keyConfigured) { res.status(400).json({ error: 'API Key is required for the first save' }); return; }
    const { apiKey, ...stored } = input;
    res.json({ data: await modelConfig.save(stored, apiKey) });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
});
app.post('/api/v1/model-config/test', async (req, res) => {
  try { res.json({ data: await modelConfig.test(req.body) }); }
  catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Model connection test failed' }); }
});
app.post('/api/v1/env/export', async (req, res) => {
  try {
    const input = envExportInput.parse(req.body ?? {});
    const exportable = [...projects.values()].filter(project => !environment.isTestProject(project.id));
    let selected = exportable;
    if (input.projectIds) {
      const wanted = new Set(input.projectIds);
      const missing = [...wanted].filter(id => !exportable.some(project => project.id === id));
      if (missing.length) throw new Error(`项目不存在: ${missing.join(', ')}`);
      selected = exportable.filter(project => wanted.has(project.id));
    }
    const bundle = await buildEnvBundle({
      projects: selected,
      secrets, modelConfig,
      includeModelConfig: input.includeModelConfig, includeSecrets: input.includeSecrets, passphrase: input.passphrase,
    });
    res.json({ data: bundle });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境导出失败' }); }
});
app.post('/api/v1/env/import/validate', async (req, res) => {
  try {
    const input = envImportValidateInput.parse(req.body ?? {});
    const { summary } = await analyzeEnvBundle(input.bundle, input.passphrase);
    res.json({ data: summary });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境文件校验失败' }); }
});
app.post('/api/v1/env/import', async (req, res) => {
  if (controllers.size > 0 || resourceEdits.size > 0) { res.status(409).json({ error: '有诊断或环境修改正在进行，请完成后重试' }); return; }
  try {
    const input = envImportInput.parse(req.body ?? {});
    const { bundle, secretValues } = await analyzeEnvBundle(input.bundle, input.passphrase);
    const result = await applyEnvBundle({
      bundle, secretValues, mode: input.mode, repoPaths: input.repoPaths,
      existing: { projects, runs, evaluations }, secrets, modelConfig, persist, dataDir,
    });
    res.json({ data: result });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境导入失败' }); }
});
function publish(run: Run, fields: Parameters<typeof appendEvent>[1]) {
  const event = appendEvent(run, fields);
  for (const client of subscribers.get(run.id) ?? []) client.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
function publicProject(project: Project) {
  return { ...project, resources: project.resources.map(publicResource) };
}
function makeRepository(input: { name: string; description?: string; productionCommit?: string }, root: string): Repository {
  return {
    id: randomUUID(), name: input.name, path: root,
    ...(input.description ? { description: input.description } : {}),
    ...(input.productionCommit ? { productionCommit: input.productionCommit } : {}),
  };
}
function launchDiagnosis(run: Run, project: Project, controller: AbortController, userMessage: string, followup: boolean) {
  const agent = configuredAgent ?? (run.engine === 'codeai' ? new CodeAIDiagnosticAgent(path.join(dataDir, 'agent-runtime'), modelConfig) : claudeAgent(project.repositories.find(isRepositoryEnabled)?.path ?? project.repositories[0]?.path ?? process.cwd(), modelConfig, dataDir));
  void diagnose(run, project, agent, secrets, controller.signal, event => {
    publish(run, event);
    if (event.type === 'turn') void persist().catch(() => undefined);
  }, userMessage, followup).then(async status => {
    run.status = status;
    if (status === 'completed' && run.scenarioId) run.evaluation = await environment.evaluate(run);
    finish(run, status);
    if (run.scenarioId) evaluations.set(run.id, run);
  }).catch(error => {
    const detail = error instanceof Error ? error.message : String(error);
    log('error', 'diagnose.crashed', { runId: run.id, detail });
    publish(run, { type: 'error', message: detail ? excerpt(detail, 1500) : '诊断处理失败，请重试本轮对话', category: 'unknown' });
    finish(run, 'failed');
  }).finally(() => {
    controllers.delete(run.id);
    persist().catch(() => undefined);
  });
}
function hasResourceEdit(projectId: string) { return resourceEdits.has(projectId); }
/** 内置引擎开跑前先确认模型可用；宿主自带 Agent（startServer 的 agent 选项）时不需要。 */
async function modelProblem(engine: string) {
  if (configuredAgent) return undefined;
  const { config } = await modelConfig.read();
  if (!config.keyConfigured) return '请先在「模型设置」中配置模型 API Key';
  if (engine === 'codeai' && !config.model) return 'CodeAI 引擎需要模型名称，请先在「模型设置」中填写模型名';
  return undefined;
}
function projectIsBusy(projectId: string) {
  return hasResourceEdit(projectId) || [...controllers.keys()].some(id => runs.get(id)?.projectId === projectId);
}
function validatePath(value: string) {
  if (!path.isAbsolute(value) || value.includes('\0')) throw new Error('Path must be absolute');
  return value;
}
app.get('/api/v1/projects', (_req, res) => res.json({ data: [...projects.values()].filter(project => !environment.isTestProject(project.id)).map(publicProject) }));
app.post('/api/v1/projects', async (req, res) => {
  try {
    const input = projectInput.parse(req.body);
    const repositories: Repository[] = [];
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();
    for (const item of input.repositories) {
      const root = await repoRoot(validatePath(item.path));
      if (seenPaths.has(root) || seenNames.has(item.name)) { res.status(409).json({ error: '同一项目内仓库路径和名称不能重复' }); return; }
      seenPaths.add(root);
      seenNames.add(item.name);
      repositories.push(makeRepository(item, root));
    }
    const project: Project = { id: randomUUID(), name: input.name, repositories, resources: [] };
    projects.set(project.id, project);
    await persist();
    res.status(201).json({ data: publicProject(project) });
  } catch { res.status(400).json({ error: 'Select a readable local Git repository' }); }
});
app.delete('/api/v1/projects/:id', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project || environment.isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  resourceEdits.add(project.id);
  try {
    projects.delete(project.id);
    try { await persist(); } catch (error) { projects.set(project.id, project); throw error; }
    for (const resource of project.resources) await secrets.delete(resource.id).catch(() => undefined);
    res.status(204).end();
  } finally { resourceEdits.delete(project.id); }
});
app.post('/api/v1/projects/:id/repositories', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project || environment.isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  let input: ReturnType<typeof repositoryInput.parse>;
  try { input = repositoryInput.parse(req.body); }
  catch { res.status(400).json({ error: '请填写仓库名称与有效的仓库目录' }); return; }
  let root: string;
  try { root = await repoRoot(validatePath(input.path)); }
  catch { res.status(400).json({ error: 'Select a readable local Git repository' }); return; }
  if (project.repositories.some(repository => repository.path === root || repository.name === input.name)) { res.status(409).json({ error: '同一项目内仓库路径和名称不能重复' }); return; }
  resourceEdits.add(project.id);
  const previous = project.repositories;
  try {
    const repository = makeRepository(input, root);
    project.repositories = [...previous, repository];
    try { await persist(); } catch (error) { project.repositories = previous; throw error; }
    res.status(201).json({ data: repository });
  } finally { resourceEdits.delete(project.id); }
});
app.patch('/api/v1/projects/:id/repositories/:repoId', async (req, res) => {
  const project = projects.get(req.params.id);
  const repository = project?.repositories.find(item => item.id === req.params.repoId);
  if (!project || !repository || environment.isTestProject(project.id)) { res.status(404).json({ error: 'Repository not found' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  let input: ReturnType<typeof repositoryUpdateInput.parse>;
  try { input = repositoryUpdateInput.parse(req.body); }
  catch { res.status(400).json({ error: '生产 commit 必须是 7–40 位十六进制 SHA，描述不超过 500 字' }); return; }
  const previous = project.repositories;
  const next: Repository = { ...repository };
  if (input.description !== undefined) { if (input.description) next.description = input.description; else delete next.description; }
  if (input.productionCommit !== undefined) { if (input.productionCommit) next.productionCommit = input.productionCommit; else delete next.productionCommit; }
  if (input.enabled !== undefined) next.enabled = input.enabled;
  project.repositories = previous.map(item => item.id === next.id ? next : item);
  try { await persist(); } catch (error) { project.repositories = previous; throw error; }
  res.json({ data: next });
});
app.delete('/api/v1/projects/:id/repositories/:repoId', async (req, res) => {
  const project = projects.get(req.params.id);
  const repository = project?.repositories.find(item => item.id === req.params.repoId);
  if (!project || !repository || environment.isTestProject(project.id)) { res.status(404).json({ error: 'Repository not found' }); return; }
  if (project.repositories.length <= 1) { res.status(409).json({ error: '项目至少保留一个代码仓' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  resourceEdits.add(project.id);
  const previous = project.repositories;
  try {
    project.repositories = previous.filter(item => item.id !== repository.id);
    try { await persist(); } catch (error) { project.repositories = previous; throw error; }
    res.status(204).end();
  } finally { resourceEdits.delete(project.id); }
});
app.post('/api/v1/projects/:id/repositories/:repoId/scan', async (req, res) => {
  const project = projects.get(req.params.id);
  const repository = project?.repositories.find(item => item.id === req.params.repoId);
  if (!project || !repository) { res.status(404).json({ error: 'Repository not found' }); return; }
  try {
    const { scanRepo } = await import('./repository.js');
    res.json({ data: await scanRepo(repository.path, AbortSignal.timeout(10_000)) });
  } catch { res.status(400).json({ error: 'Repository scan failed' }); }
});
app.post('/api/v1/projects/:id/resources/validate', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  try {
    const { config, secret } = resourceValidationRequest.parse(req.body);
    if (config.kind !== 'ssh' && 'via' in config && config.via && !project.resources.some(resource => resource.kind === 'ssh' && resource.id === config.via && resource.environment === config.environment)) throw new Error('The selected SSH jump host does not belong to this project or environment');
    const candidate = { ...config, id: randomUUID() } as Resource;
    const result = await validateResource(project, candidate, secret ?? '', secrets, AbortSignal.timeout(12_000));
    res.json({ data: result });
  } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Resource connection validation failed' }); }
});
app.post('/api/v1/ssh/fingerprint', async (req, res) => {
  const host = typeof req.body?.host === 'string' ? req.body.host.trim() : '';
  const port = Number(req.body?.port || 22);
  if (!/^[a-zA-Z0-9._:-]{1,253}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    res.status(400).json({ error: '请输入有效的 SSH 主机名和端口' }); return;
  }
  try {
    const fingerprint = await readSshHostFingerprint(host, port, AbortSignal.timeout(8_000));
    res.json({ data: { fingerprint } });
  } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '读取 SSH 主机指纹失败' }); }
});
app.post('/api/v1/projects/:id/resources', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  if (environment.isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  resourceEdits.add(project.id);
  try {
    const { config, secret } = resourceRequest.parse(req.body);
    const resource = await saveResource(project, { ...config, id: randomUUID() }, secret, secrets, persist);
    res.status(201).json({ data: resource });
  } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '连接验证或保存失败' }); }
  finally { resourceEdits.delete(project.id); }
});
app.put('/api/v1/projects/:id/resources/:resourceId', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  const current = project.resources.find(resource => resource.id === req.params.resourceId);
  if (!current) { res.status(404).json({ error: 'Resource not found' }); return; }
  if (environment.isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  resourceEdits.add(project.id);
  try {
    const { config, secret } = resourceUpdateRequest.parse(req.body);
    const resource = await saveResource(project, { ...config, id: current.id, ...(current.enabled !== undefined ? { enabled: current.enabled } : {}) }, secret, secrets, persist);
    res.json({ data: resource });
  } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '修改后的连接验证或保存失败' }); }
  finally { resourceEdits.delete(project.id); }
});
app.patch('/api/v1/projects/:id/resources/:resourceId', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project || environment.isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
  const resource = project.resources.find(item => item.id === req.params.resourceId);
  if (!resource) { res.status(404).json({ error: 'Resource not found' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  let input: ReturnType<typeof resourceToggleInput.parse>;
  try { input = resourceToggleInput.parse(req.body); }
  catch { res.status(400).json({ error: '请提供有效的启用状态' }); return; }
  if (input.enabled === false && resource.kind === 'ssh' && project.resources.some(item => item.kind !== 'ssh' && 'via' in item && item.via === resource.id && isResourceEnabled(item))) {
    res.status(409).json({ error: '有资源依赖该 SSH 跳板机，请先关闭这些资源' }); return;
  }
  const previous = resource.enabled;
  resource.enabled = input.enabled;
  try { await persist(); } catch (error) { if (previous === undefined) delete resource.enabled; else resource.enabled = previous; throw error; }
  res.json({ data: publicResource(resource) });
});
app.delete('/api/v1/projects/:id/resources/:resourceId', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  const resource = project.resources.find(item => item.id === req.params.resourceId);
  if (!resource) { res.status(404).json({ error: 'Resource not found' }); return; }
  if (resource.kind === 'ssh' && project.resources.some(item => item.kind !== 'ssh' && 'via' in item && item.via === resource.id)) { res.status(409).json({ error: 'Remove dependent resources first' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  resourceEdits.add(project.id);
  const previous = project.resources;
  try {
    project.resources = previous.filter(item => item.id !== resource.id);
    try { await persist(); } catch (error) { project.resources = previous; throw error; }
    await secrets.delete(resource.id).catch(() => undefined);
    res.status(204).end();
  } finally { resourceEdits.delete(project.id); }
});
if (process.env.CODEAI_OPS_ENABLE_LAB === '1') {
  app.get('/api/v1/test-environment/status', async (_req, res) => res.json({ data: await environment.status() }));
  app.get('/api/v1/test-environment/scenarios', async (_req, res) => res.json({ data: await environment.listScenarios() }));
  app.post('/api/v1/test-environment/start', async (_req, res) => {
    try {
      const status = await environment.start();
      if (environment.projectId) await persist();
      res.json({ data: status });
    }
    catch (error) { res.status(503).json({ error: error instanceof Error ? error.message : 'Test environment failed to start' }); }
  });
  app.post('/api/v1/test-environment/stop', async (req, res) => {
    try { await environment.stop(req.body?.removeVolumes === true); await persist(); res.json({ data: { stopped: true } }); }
    catch { res.status(500).json({ error: 'Test environment shutdown failed' }); }
  });
  app.post('/api/v1/test-environment/inject/:scenarioId', async (req, res) => {
    try { res.json({ data: await environment.inject(req.params.scenarioId) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario injection failed' }); }
  });
  app.post('/api/v1/test-environment/trigger', async (req, res) => {
    try { res.json({ data: await environment.triggers(String(req.body?.scenarioId ?? '')) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario trigger lookup failed' }); }
  });
  app.post('/api/v1/test-environment/probe/:route', async (req, res) => {
    try { res.json({ data: await environment.probe(req.params.route) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario probe failed' }); }
  });
  app.post('/api/v1/test-environment/reset', async (_req, res) => {
    try { res.json({ data: await environment.resetScenario() }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario reset failed' }); }
  });
  app.get('/api/v1/test-environment/evaluations', (_req, res) => res.json({ data: [...evaluations.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }));
}
app.get('/api/v1/runs', (_req, res) => res.json({ data: [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100).map(runSummary) }));
app.get('/api/v1/runs/:id', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
  restoreConversation(run);
  res.json({ data: run });
});
app.get('/api/v1/runs/:id/export.md', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
  restoreConversation(run);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="run-${run.id}.md"`);
  res.send(runToMarkdown(run));
});
app.delete('/api/v1/runs/:id', async (req, res) => {
  const run = runs.get(req.params.id);
  if (!run || environment.isTestProject(run.projectId)) { res.status(404).json({ error: 'Run not found' }); return; }
  if (run.status === 'running' || controllers.has(run.id)) { res.status(409).json({ error: '诊断正在进行，无法删除' }); return; }
  runs.delete(run.id);
  const evaluation = evaluations.get(run.id);
  evaluations.delete(run.id);
  try { await persist(); } catch (error) { runs.set(run.id, run); if (evaluation) evaluations.set(run.id, evaluation); throw error; }
  res.status(204).end();
});
app.post('/api/v1/runs', async (req, res) => {
  try {
    const input = runInput.parse(req.body);
    const project = projects.get(input.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (hasResourceEdit(project.id)) { res.status(409).json({ error: 'An environment is being updated. Retry after verification finishes.' }); return; }
    if ([...controllers.keys()].some(id => runs.get(id)?.projectId === project.id)) { res.status(409).json({ error: 'A diagnostic is running for this project. Retry after it completes.' }); return; }
    if (input.scenarioId && input.projectId !== environment.projectId) { res.status(403).json({ error: 'Scenarios can only be attached to the isolated test project' }); return; }
    const engine = input.engine ?? defaultEngine;
    const mode = input.mode ?? 'incident';
    const selectedEnvironment = input.environment;
    if (selectedEnvironment !== DEFAULT_ENVIRONMENT && !project.resources.some(resource => resource.environment === selectedEnvironment)) {
      res.status(400).json({ error: '所选资源组不存在' }); return;
    }
    if (input.scenarioId && mode !== 'incident') { res.status(400).json({ error: 'Scenarios require incident mode' }); return; }
    const modelError = await modelProblem(engine);
    if (modelError) { res.status(400).json({ error: modelError }); return; }
    if (input.scenarioId) {
      if (!(await environment.status()).running) { res.status(409).json({ error: 'Start the isolated test environment first' }); return; }
      const currentScenario = await environment.scenarioStatus() as { active?: string };
      if (currentScenario.active !== input.scenarioId) { res.status(409).json({ error: 'Inject and trigger this scenario before starting its evaluation' }); return; }
    }
    const run: Run = { id: randomUUID(), projectId: project.id, symptom: input.symptom, engine, mode, environment: selectedEnvironment, ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}), createdAt: eventTime(), status: 'running', events: [] };
    run.turns = [];
    const controller = new AbortController();
    runs.set(run.id, run);
    controllers.set(run.id, controller);
    publish(run, { type: 'state', status: 'running' });
    res.status(202).json({ data: run });
    launchDiagnosis(run, project, controller, input.symptom, false);
  } catch { res.status(400).json({ error: 'Invalid symptom or model-consent acknowledgement' }); }
});
app.post('/api/v1/runs/:id/followups', async (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
  if (run.status === 'running' || controllers.has(run.id)) { res.status(409).json({ error: 'Wait for the current diagnostic turn to finish' }); return; }
  const parsed = runFollowupInput.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Enter a follow-up message' }); return; }
  const project = projects.get(run.projectId);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  if (hasResourceEdit(project.id)) { res.status(409).json({ error: 'An environment is being updated. Retry after verification finishes.' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '此项目有正在进行的诊断或环境修改' }); return; }
  const modelError = await modelProblem(run.engine);
  if (modelError) { res.status(400).json({ error: modelError }); return; }
  restoreConversation(run);
  const previousStatus = run.status;
  const previousEventCount = run.events.length;
  const previousTurns = run.turns?.slice() ?? [];
  try {
    let message: string;
    if (parsed.data.retryTurnId) {
      const turns = run.turns ?? [];
      const index = turns.findIndex(turn => turn.id === parsed.data.retryTurnId && turn.role === 'user' && (turn.status === 'failed' || turn.status === 'cancelled'));
      if (index < 0) { res.status(400).json({ error: '未找到可重试的失败轮次' }); return; }
      const next = turns[index + 1];
      const pairEnd = next?.role === 'assistant' && (next.status === 'failed' || next.status === 'cancelled') ? index + 2 : index + 1;
      // 只允许重试最后一对失败轮，避免不连续截断历史
      if (pairEnd !== turns.length) { res.status(400).json({ error: '只能重试最后一次失败的轮次' }); return; }
      message = turns[index].content;
      run.turns = turns.slice(0, index);
    } else {
      const completedUserTurns = (run.turns ?? []).filter(turn => turn.role === 'user' && (turn.status ?? 'completed') === 'completed').length;
      if (completedUserTurns >= MAX_RUN_TURNS) { res.status(409).json({ error: `已达最大对话轮数（${MAX_RUN_TURNS}），请新建诊断` }); return; }
      message = parsed.data.message!;
    }
    run.status = 'running';
    const controller = new AbortController();
    controllers.set(run.id, controller);
    appendEvent(run, { type: 'state', status: 'running' });
    await persist();
    const event = run.events.at(-1)!;
    for (const client of subscribers.get(run.id) ?? []) client.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.status(202).json({ data: run });
    launchDiagnosis(run, project, controller, message, true);
  } catch {
    controllers.delete(run.id);
    run.status = previousStatus;
    run.turns = previousTurns;
    run.events.splice(previousEventCount);
    res.status(500).json({ error: 'Could not start the follow-up turn' });
  }
});
function finish(run: Run, status: RunStatus) {
  run.status = status;
  publish(run, { type: 'state', status });
  for (const client of subscribers.get(run.id) ?? []) client.end();
  subscribers.delete(run.id);
  persist().catch(() => undefined);
}
app.post('/api/v1/runs/:id/cancel', (req, res) => {
  const controller = controllers.get(req.params.id);
  if (!controller) { res.status(409).json({ error: 'Run is not active' }); return; }
  controller.abort();
  res.status(202).json({ data: { cancelled: true } });
});
app.get('/api/v1/runs/:id/events', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
  res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const last = Number(req.header('last-event-id') || req.query.after || 0);
  for (const event of run.events) if (event.seq > last) res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  if (run.status !== 'running') { res.end(); return; }
  const clients = subscribers.get(run.id) ?? new Set<express.Response>();
  clients.add(res);
  subscribers.set(run.id, clients);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
  req.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
});
const html = `<!doctype html><html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ops Desk</title></head><body><div id="root"></div><script type="module" src="/src/client/main.tsx"></script></body></html>`;
const ASSET_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
app.get('/', async (_req, res) => {
  const page = await assetBuffer('web/index.html');
  res.type('html').send(page ? page.toString('utf8') : html);
});
app.get('/assets/:name', async (req, res) => {
  if (!/^[A-Za-z0-9._-]+$/.test(req.params.name)) { res.status(404).end(); return; }
  const file = await assetBuffer(`web/assets/${req.params.name}`);
  if (!file) { res.status(404).end(); return; }
  res.setHeader('Content-Type', ASSET_MIME[path.extname(req.params.name).toLowerCase()] ?? 'application/octet-stream');
  res.send(file);
});
if (!isSeaMode()) app.use('/src', express.static(path.join(here, '../client')));
const STATE_VERSION = 4;
const MAX_PERSISTED_RUNS = 100;
type LegacyProject = Omit<Project, 'repositories'> & { path?: string; productionCommit?: string; repositories?: Repository[] };
/** 旧版单仓库项目（顶层 path / productionCommit）迁移为 repositories 数组；其余结构不变。 */
function migrateProject(raw: LegacyProject): Project | undefined {
  const { path: legacyPath, productionCommit: legacyCommit, repositories: rawRepositories, resources: rawResources, ...rest } = raw;
  const repositories = Array.isArray(rawRepositories)
    ? rawRepositories
    : legacyPath ? [makeRepository({ name: raw.name, ...(legacyCommit ? { productionCommit: legacyCommit } : {}) }, legacyPath)] : [];
  const resources = (rawResources ?? []).map(resource => {
    const normalized = { ...resource, environment: (resource as { environment?: string }).environment ?? DEFAULT_ENVIRONMENT };
    if (normalized.kind === 'kubernetes') {
      const k8s = normalized as { api?: string; logFiles?: string[] };
      return { ...normalized, api: k8s.api ?? 'dashboard', logFiles: k8s.logFiles ?? [] } as Resource;
    }
    if (normalized.kind === 'docker') {
      const docker = normalized as { logFiles?: string[] };
      return { ...normalized, logFiles: docker.logFiles ?? [] } as Resource;
    }
    return normalized as Resource;
  });
  return { ...rest, resources, repositories };
}
function runSummary(run: Run): RunSummary {
  const { events, ...rest } = run;
  return { ...rest, eventCount: events.length, usage: sumUsage(events) };
}
let persistQueue = Promise.resolve();
async function persist() {
  const persisted = [...runs.values()].filter(run => !environment.isTestProject(run.projectId));
  const kept = persisted.slice(-MAX_PERSISTED_RUNS);
  if (persisted.length > kept.length) log('warn', 'persist.trim', { dropped: persisted.length - kept.length, kept: kept.length });
  const payload = JSON.stringify({ version: STATE_VERSION, projects: [...projects.values()].filter(project => !environment.isTestProject(project.id)), runs: kept, evaluations: [...evaluations.values()].slice(0, 100) });
  const write = async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const temp = path.join(dataDir, `state.${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(payload); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, path.join(dataDir, 'state.json'));
  };
  persistQueue = persistQueue.then(write, write);
  try { await persistQueue; }
  catch (error) {
    log('error', 'persist.failed', { detail: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
async function restore() {
  const resolved = await resolveDataDir();
  bindDataDir(resolved.dir);
  storageSource = resolved.source;
  storageEnvLocked = resolved.envLocked;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  try {
    const state = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8')) as { version?: number; projects: LegacyProject[]; runs: Run[]; evaluations?: Run[] };
    for (const raw of state.projects) {
      const project = migrateProject(raw);
      if (!project) continue;
      const reachable: Repository[] = [];
      for (const repository of project.repositories) {
        if (await repoRoot(repository.path).then(root => root === repository.path, () => false)) reachable.push(repository);
        else log('warn', 'restore.repository.dropped', { projectId: project.id, repositoryId: repository.id, path: repository.path });
      }
      if (reachable.length) projects.set(project.id, { ...project, repositories: reachable });
    }
    for (const run of state.runs) if (projects.has(run.projectId)) {
      if (!run.environment) run.environment = DEFAULT_ENVIRONMENT;
      restoreConversation(run);
      if (run.status === 'running') {
        run.status = 'cancelled';
        appendEvent(run, { type: 'error', message: '服务重启中断了上一轮诊断，可以继续追问' });
        appendEvent(run, { type: 'state', status: 'cancelled' });
      }
      runs.set(run.id, run);
    }
    for (const run of state.evaluations ?? []) evaluations.set(run.id, run);
  } catch { /* first run */ }
  await environment.restore();
}
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((entry): entry is os.NetworkInterfaceInfo => !!entry && entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry.address);
}
function openBrowser(url: string) {
  if (process.env.CODEAI_OPS_NO_OPEN === '1' || !isSeaMode()) return;
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* opening a browser is best effort */ }
}
function listenWithFallback(host: string, startPort: number, allowIncrement: boolean): Promise<{ server: import('node:http').Server; port: number }> {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const attemptListen = (candidatePort: number) => {
      const server = app.listen(candidatePort, host);
      server.once('error', (error: NodeJS.ErrnoException) => {
        if (allowIncrement && error.code === 'EADDRINUSE' && attempt < 10) { attempt++; attemptListen(startPort + attempt); }
        else reject(error);
      });
      server.once('listening', () => resolve({ server, port: candidatePort }));
    };
    attemptListen(startPort);
  });
}
export async function startServer(options: { listen?: boolean; restoreState?: boolean; agent?: DiagnosticAgentPort; secrets?: SecretStore; token?: string | false } = {}) {
  if (options.token !== undefined) apiToken = options.token; // undefined 保持当前值，避免重复调用 startServer 的测试被重置
  configuredAgent = options.agent;
  if (options.secrets) { secrets = options.secrets; providedSecrets = true; }
  if (options.restoreState !== false) await restore();
  if (!options.listen) return { app, port, projects, runs, secrets };
  const host = process.env.CODEAI_OPS_HOST || '0.0.0.0';
  const { server, port: actualPort } = await listenWithFallback(host, port, !process.env.CODEAI_OPS_PORT);
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 10_000;
  console.log(`Ops Desk on http://127.0.0.1:${actualPort}`);
  if (host !== '127.0.0.1' && host !== 'localhost') {
    for (const ip of lanAddresses()) console.log(`  LAN: http://${ip}:${actualPort}`);
  }
  if (apiToken !== false) console.log(`Access token: ${apiToken}`);
  openBrowser(`http://127.0.0.1:${actualPort}`);
  return { app, port: actualPort, server, projects, runs, secrets };
}
async function bootstrap() {
  if (process.env.NODE_ENV === 'test') return;
  const runtime = await startServer({ listen: true });
  async function shutdown() {
    for (const controller of controllers.values()) controller.abort();
    runtime.server?.close();
    await persist();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
void bootstrap();
