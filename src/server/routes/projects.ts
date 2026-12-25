import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isResourceEnabled, PROJECT_KNOWLEDGE_MAX, projectInput, projectKnowledgeInput, repositoryInput, repositoryUpdateInput, resourceDuplicateInput, resourceRequest, resourceToggleInput, resourceUpdateRequest, resourceValidationRequest, type Project, type Repository, type Resource } from '../../shared/contracts.js';
import { publicResource, readSshHostFingerprint, validateResource } from '../connectors.js';
import { repoRoot, resolveRepositoryCommits } from '../repository.js';
import { removeWorktrees } from '../repoWorktree.js';
import { duplicateResource, saveResource } from '../resourceService.js';
import { makeRepository } from '../store.js';
import { log } from '../log.js';
import { readableError } from '../validationError.js';
import type { RouteDeps } from './deps.js';

function publicProject(project: Project) {
  return { ...project, resources: project.resources.map(publicResource) };
}

function validatePath(value: string) {
  if (!path.isAbsolute(value) || value.includes('\0')) throw new Error('Path must be absolute');
  return value;
}

/** 项目、代码仓与环境资源管理路由。 */
export function registerProjectRoutes(deps: RouteDeps) {
  const { app, store, persist, secrets, projectLock } = deps;
  const { projects } = store;
  const projectIsBusy = (projectId: string) => projectLock.isBusy(projectId);

  app.get('/api/v1/projects', (_req, res) => res.json({ data: [...projects.values()].filter(project => !deps.environment().isTestProject(project.id)).map(publicProject) }));
  app.post('/api/v1/projects', async (req, res) => {
    let input: ReturnType<typeof projectInput.parse>;
    try { input = projectInput.parse(req.body); }
    catch { res.status(400).json({ error: '请填写仓库名称、有效的仓库目录，生产 commit 须为 7–40 位十六进制 SHA' }); return; }
    const repositories: Repository[] = [];
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();
    for (const item of input.repositories) {
      let root: string;
      try { root = await repoRoot(validatePath(item.path)); }
      catch (error) { const detail = error instanceof Error ? error.message : String(error); log('warn', 'repository.invalid', { path: item.path, detail }); res.status(400).json({ error: `Select a readable local Git repository: ${detail}` }); return; }
      if (seenPaths.has(root) || seenNames.has(item.name)) { res.status(409).json({ error: '同一项目内仓库路径和名称不能重复' }); return; }
      let productionCommits: Record<string, string> | undefined;
      try { productionCommits = await resolveRepositoryCommits(root, item.productionCommits); }
      catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); return; }
      seenPaths.add(root);
      seenNames.add(item.name);
      repositories.push(makeRepository({ ...item, productionCommits }, root));
    }
    const project: Project = { id: randomUUID(), name: input.name, repositories, resources: [] };
    projects.set(project.id, project);
    await persist();
    res.status(201).json({ data: publicProject(project) });
  });
  app.delete('/api/v1/projects/:id', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    await projectLock.run(project.id, async () => {
      projects.delete(project.id);
      try { await persist(); } catch (error) { projects.set(project.id, project); throw error; }
      for (const repository of project.repositories) await removeWorktrees(repository.path);
      for (const resource of project.resources) await secrets.delete(resource.id).catch(() => undefined);
      res.status(204).end();
    });
  });
  app.post('/api/v1/projects/:id/repositories', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    let input: ReturnType<typeof repositoryInput.parse>;
    try { input = repositoryInput.parse(req.body); }
    catch { res.status(400).json({ error: '请填写仓库名称、有效的仓库目录，生产 commit 须为 7–40 位十六进制 SHA' }); return; }
    let root: string;
    try { root = await repoRoot(validatePath(input.path)); }
    catch (error) { const detail = error instanceof Error ? error.message : String(error); log('warn', 'repository.invalid', { path: input.path, detail }); res.status(400).json({ error: `Select a readable local Git repository: ${detail}` }); return; }
    if (project.repositories.some(repository => repository.path === root || repository.name === input.name)) { res.status(409).json({ error: '同一项目内仓库路径和名称不能重复' }); return; }
    let productionCommits: Record<string, string> | undefined;
    try { productionCommits = await resolveRepositoryCommits(root, input.productionCommits); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); return; }
    const previous = project.repositories;
    await projectLock.run(project.id, async () => {
      const repository = makeRepository({ ...input, productionCommits }, root);
      project.repositories = [...previous, repository];
      try { await persist(); } catch (error) { project.repositories = previous; throw error; }
      res.status(201).json({ data: repository });
    });
  });
  app.patch('/api/v1/projects/:id/repositories/:repoId', async (req, res) => {
    const project = projects.get(req.params.id);
    const repository = project?.repositories.find(item => item.id === req.params.repoId);
    if (!project || !repository || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Repository not found' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    let input: ReturnType<typeof repositoryUpdateInput.parse>;
    try { input = repositoryUpdateInput.parse(req.body); }
    catch { res.status(400).json({ error: '生产 commit 必须是 7–40 位十六进制 SHA，描述不超过 500 字' }); return; }
    const previous = project.repositories;
    const next: Repository = { ...repository };
    if (input.description !== undefined) { if (input.description) next.description = input.description; else delete next.description; }
    if (input.productionCommits !== undefined) {
      const nonEmpty = Object.fromEntries(Object.entries(input.productionCommits).filter(([, sha]) => sha));
      let resolved: Record<string, string> | undefined;
      try { resolved = await resolveRepositoryCommits(repository.path, nonEmpty); }
      catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); return; }
      const merged: Record<string, string> = { ...(repository.productionCommits ?? {}) };
      for (const [group, sha] of Object.entries(input.productionCommits)) {
        if (!sha) delete merged[group];
        else merged[group] = resolved?.[group] ?? sha;
      }
      if (Object.keys(merged).length) next.productionCommits = merged; else delete next.productionCommits;
    }
    if (input.enabled !== undefined) next.enabled = input.enabled;
    project.repositories = previous.map(item => item.id === next.id ? next : item);
    try { await persist(); } catch (error) { project.repositories = previous; throw error; }
    if (input.productionCommits !== undefined) await removeWorktrees(repository.path);
    res.json({ data: next });
  });
  app.patch('/api/v1/projects/:id/knowledge', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    let input: ReturnType<typeof projectKnowledgeInput.parse>;
    try { input = projectKnowledgeInput.parse(req.body); }
    catch { res.status(400).json({ error: `项目知识必须是不超过 ${PROJECT_KNOWLEDGE_MAX} 字的文本` }); return; }
    const previous = project.knowledge;
    if (input.knowledge) project.knowledge = input.knowledge; else delete project.knowledge;
    try { await persist(); } catch (error) { if (previous === undefined) delete project.knowledge; else project.knowledge = previous; throw error; }
    res.json({ data: publicProject(project) });
  });
  app.delete('/api/v1/projects/:id/repositories/:repoId', async (req, res) => {
    const project = projects.get(req.params.id);
    const repository = project?.repositories.find(item => item.id === req.params.repoId);
    if (!project || !repository || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Repository not found' }); return; }
    if (project.repositories.length <= 1) { res.status(409).json({ error: '项目至少保留一个代码仓' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    const previous = project.repositories;
    await projectLock.run(project.id, async () => {
      project.repositories = previous.filter(item => item.id !== repository.id);
      try { await persist(); } catch (error) { project.repositories = previous; throw error; }
      await removeWorktrees(repository.path);
      res.status(204).end();
    });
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
    } catch (error) { log('warn', 'resource.validate.failed', { phase: 'validate', kind: (req.body as { config?: { kind?: unknown } } | undefined)?.config?.kind, error: readableError(error, 'Resource connection validation failed') }); res.status(422).json({ error: readableError(error, 'Resource connection validation failed') }); }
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
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    await projectLock.run(project.id, async () => {
      try {
        const { config, secret } = resourceRequest.parse(req.body);
        const resource = await saveResource(project, { ...config, id: randomUUID() }, secret, secrets, persist);
        res.status(201).json({ data: resource });
      } catch (error) { log('warn', 'resource.validate.failed', { phase: 'create', kind: (req.body as { config?: { kind?: unknown } } | undefined)?.config?.kind, error: readableError(error, '连接验证或保存失败') }); res.status(422).json({ error: readableError(error, '连接验证或保存失败') }); }
    });
  });
  app.put('/api/v1/projects/:id/resources/:resourceId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const current = project.resources.find(resource => resource.id === req.params.resourceId);
    if (!current) { res.status(404).json({ error: 'Resource not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    await projectLock.run(project.id, async () => {
      try {
        const { config, secret } = resourceUpdateRequest.parse(req.body);
        const resource = await saveResource(project, { ...config, id: current.id, ...(current.enabled !== undefined ? { enabled: current.enabled } : {}) }, secret, secrets, persist);
        res.json({ data: resource });
      } catch (error) { log('warn', 'resource.validate.failed', { phase: 'update', kind: (req.body as { config?: { kind?: unknown } } | undefined)?.config?.kind, resourceId: current.id, secretReused: !(req.body as { secret?: unknown } | undefined)?.secret, error: readableError(error, '修改后的连接验证或保存失败') }); res.status(422).json({ error: readableError(error, '修改后的连接验证或保存失败') }); }
    });
  });
  app.post('/api/v1/projects/:id/resources/:resourceId/duplicate', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const source = project.resources.find(resource => resource.id === req.params.resourceId);
    if (!source) { res.status(404).json({ error: 'Resource not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    let input: ReturnType<typeof resourceDuplicateInput.parse>;
    try { input = resourceDuplicateInput.parse(req.body); }
    catch { res.status(400).json({ error: '请提供有效的目标资源组' }); return; }
    await projectLock.run(project.id, async () => {
      try {
        const resource = await duplicateResource(project, source, input.environment, secrets, persist);
        res.status(201).json({ data: resource });
      } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '复制后的连接验证或保存失败' }); }
    });
  });
  app.patch('/api/v1/projects/:id/resources/:resourceId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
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
    const previous = project.resources;
    await projectLock.run(project.id, async () => {
      project.resources = previous.filter(item => item.id !== resource.id);
      try { await persist(); } catch (error) { project.resources = previous; throw error; }
      await secrets.delete(resource.id).catch(() => undefined);
      res.status(204).end();
    });
  });
}
