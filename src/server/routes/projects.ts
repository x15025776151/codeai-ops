import { randomUUID } from 'node:crypto';
import { PROJECT_KNOWLEDGE_MAX, projectInput, projectKnowledgeInput, repositoryInput, repositoryUpdateInput, resourceDuplicateInput, resourceRequest, resourceToggleInput, resourceUpdateRequest, resourceValidationRequest, sshFingerprintInput } from '../../shared/contracts.js';
import { resourceBatchCheckInput } from '../../shared/resourceHealth.js';
import { publicResource, readSshHostFingerprint } from '../connectors.js';
import { log } from '../log.js';
import { addProjectRepository, createProjectRecord, deleteProjectRecord, deleteProjectResource, publicProject, removeProjectRepository, toggleProjectResource, updateProjectKnowledge, updateProjectRepository, type ProjectServiceDeps } from '../projectService.js';
import { checkProjectResources, checkSavedResource, duplicateResource, saveResource, validateCandidateResource } from '../resourceService.js';
import { readableError } from '../validationError.js';
import type { RouteDeps } from './deps.js';

/** 项目、代码仓与环境资源管理路由（薄 HTTP 适配层，领域逻辑与互斥/回滚统一由 projectService / resourceService 承担）。 */
export function registerProjectRoutes(deps: RouteDeps) {
  const { app, store, persist, secrets, projectLock } = deps;
  const { projects, runs, evaluations } = store;
  const serviceDeps: ProjectServiceDeps = { projects, runs, evaluations, secrets, projectLock, persist };

  app.get('/v1/projects', (_req, res) => res.json({ data: [...projects.values()].filter(project => !deps.environment().isTestProject(project.id)).map(publicProject) }));
  app.post('/v1/projects', async (req, res) => {
    let input: ReturnType<typeof projectInput.parse>;
    try { input = projectInput.parse(req.body); }
    catch { res.status(400).json({ error: '请填写仓库名称、有效的仓库目录，生产 commit 须为 7–40 位十六进制 SHA' }); return; }
    const project = await createProjectRecord(serviceDeps, input);
    res.status(201).json({ data: publicProject(project) });
  });
  app.delete('/v1/projects/:id', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    await deleteProjectRecord(serviceDeps, project);
    await deps.shareStore().revokeByProject(project.id).catch(() => undefined);
    res.status(204).end();
  });
  app.post('/v1/projects/:id/repositories', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    let input: ReturnType<typeof repositoryInput.parse>;
    try { input = repositoryInput.parse(req.body); }
    catch { res.status(400).json({ error: '请填写仓库名称、有效的仓库目录，生产 commit 须为 7–40 位十六进制 SHA' }); return; }
    const repository = await addProjectRepository(serviceDeps, project, input);
    res.status(201).json({ data: repository });
  });
  app.patch('/v1/projects/:id/repositories/:repoId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Repository not found' }); return; }
    let input: ReturnType<typeof repositoryUpdateInput.parse>;
    try { input = repositoryUpdateInput.parse(req.body); }
    catch { res.status(400).json({ error: '生产 commit 必须是 7–40 位十六进制 SHA，描述不超过 500 字' }); return; }
    const next = await updateProjectRepository(serviceDeps, project, req.params.repoId, input);
    res.json({ data: next });
  });
  app.patch('/v1/projects/:id/knowledge', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    let input: ReturnType<typeof projectKnowledgeInput.parse>;
    try { input = projectKnowledgeInput.parse(req.body); }
    catch { res.status(400).json({ error: `项目知识必须是不超过 ${PROJECT_KNOWLEDGE_MAX} 字的文本` }); return; }
    await updateProjectKnowledge(serviceDeps, project, input.knowledge);
    res.json({ data: publicProject(project) });
  });
  app.delete('/v1/projects/:id/repositories/:repoId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Repository not found' }); return; }
    await removeProjectRepository(serviceDeps, project, req.params.repoId);
    res.status(204).end();
  });
  app.post('/v1/projects/:id/resources/validate', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    try {
      const { config, secret, resourceId } = resourceValidationRequest.parse(req.body);
      const result = await validateCandidateResource(project, config, secret, resourceId, secrets, AbortSignal.timeout(12_000));
      res.json({ data: result });
    } catch (error) {
      log('warn', 'resource.validate.failed', { phase: 'validate', kind: (req.body as { config?: { kind?: unknown } } | undefined)?.config?.kind, error: readableError(error, 'Resource connection validation failed') });
      res.status(422).json({ error: readableError(error, 'Resource connection validation failed') });
    }
  });
  app.post('/v1/projects/:id/resources/check', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    const parsed = resourceBatchCheckInput.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: '请提供有效的资源组参数' }); return; }
    const results = await checkProjectResources(project, parsed.data.environment, secrets);
    res.json({ data: results });
  });
  app.post('/v1/projects/:id/resources/:resourceId/check', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    const resource = project.resources.find(item => item.id === req.params.resourceId);
    if (!resource) { res.status(404).json({ error: 'Resource not found' }); return; }
    const result = await checkSavedResource(project, resource, secrets, AbortSignal.timeout(12_000));
    res.json({ data: result });
  });
  app.post('/v1/ssh/fingerprint', async (req, res) => {
    const parsed = sshFingerprintInput.safeParse({ host: typeof req.body?.host === 'string' ? req.body.host.trim() : req.body?.host, port: req.body?.port === undefined || req.body?.port === '' ? 22 : Number(req.body.port) });
    if (!parsed.success) { res.status(400).json({ error: '请输入有效的 SSH 主机名和端口' }); return; }
    try {
      const fingerprint = await readSshHostFingerprint(parsed.data.host, parsed.data.port, AbortSignal.timeout(8_000));
      res.json({ data: { fingerprint } });
    } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '读取 SSH 主机指纹失败' }); }
  });
  app.post('/v1/projects/:id/resources', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    await projectLock.run(project.id, async () => {
      try {
        const { config, secret } = resourceRequest.parse(req.body);
        const resource = await saveResource(project, { ...config, id: randomUUID() }, secret, secrets, persist);
        res.status(201).json({ data: publicResource(resource) });
      } catch (error) {
        log('warn', 'resource.validate.failed', { phase: 'create', kind: (req.body as { config?: { kind?: unknown } } | undefined)?.config?.kind, error: readableError(error, '连接验证或保存失败') });
        res.status(422).json({ error: readableError(error, '连接验证或保存失败') });
      }
    });
  });
  app.put('/v1/projects/:id/resources/:resourceId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    await projectLock.run(project.id, async () => {
      const current = project.resources.find(resource => resource.id === req.params.resourceId);
      if (!current) { res.status(404).json({ error: 'Resource not found' }); return; }
      try {
        const { config, secret } = resourceUpdateRequest.parse(req.body);
        const resource = await saveResource(project, { ...config, id: current.id, ...(current.enabled !== undefined ? { enabled: current.enabled } : {}) }, secret, secrets, persist);
        res.json({ data: publicResource(resource) });
      } catch (error) {
        log('warn', 'resource.validate.failed', { phase: 'update', kind: (req.body as { config?: { kind?: unknown } } | undefined)?.config?.kind, resourceId: current.id, secretReused: !(req.body as { secret?: unknown } | undefined)?.secret, error: readableError(error, '修改后的连接验证或保存失败') });
        res.status(422).json({ error: readableError(error, '修改后的连接验证或保存失败') });
      }
    });
  });
  app.post('/v1/projects/:id/resources/:resourceId/duplicate', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    let input: ReturnType<typeof resourceDuplicateInput.parse>;
    try { input = resourceDuplicateInput.parse(req.body); }
    catch { res.status(400).json({ error: '请提供有效的目标资源组' }); return; }
    await projectLock.run(project.id, async () => {
      const source = project.resources.find(resource => resource.id === req.params.resourceId);
      if (!source) { res.status(404).json({ error: 'Resource not found' }); return; }
      try {
        const resource = await duplicateResource(project, source, input.environment, secrets, persist);
        res.status(201).json({ data: publicResource(resource) });
      } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '复制后的连接验证或保存失败' }); }
    });
  });
  app.patch('/v1/projects/:id/resources/:resourceId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    let input: ReturnType<typeof resourceToggleInput.parse>;
    try { input = resourceToggleInput.parse(req.body); }
    catch { res.status(400).json({ error: '请提供有效的启用状态' }); return; }
    const resource = await toggleProjectResource(serviceDeps, project, req.params.resourceId, input.enabled);
    res.json({ data: publicResource(resource) });
  });
  app.delete('/v1/projects/:id/resources/:resourceId', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
    await deleteProjectResource(serviceDeps, project, req.params.resourceId);
    res.status(204).end();
  });
}
