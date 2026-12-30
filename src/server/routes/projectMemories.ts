import { z } from 'zod';
import {
  memoryApproveInput,
  projectMemoryInput,
  projectMemoryPatchInput,
} from '../../shared/contracts.js';
import {
  approveAllPendingMemories,
  approvePendingMemory,
  buildRunMemoryView,
  createProjectMemory,
  deleteProjectMemory,
  rejectPendingMemory,
  runManualMemoryExtraction,
  runProjectMemoryAudit,
  updateProjectMemory,
  verifyProjectMemory,
} from '../memoryService.js';
import { DomainError } from '../projectService.js';
import type { RouteDeps } from './deps.js';

const approveAllInput = z.object({
  ids: z.array(z.string().min(1).max(120)).max(50).optional(),
}).strict();

function validationMessage(issues: Array<{ path: PropertyKey[]; message: string }>): string {
  return issues.map(issue => `${issue.path.map(String).join('.') || 'memory'}: ${issue.message}`).join('; ');
}

/** 项目长期经验记忆路由：CRUD、人工一键续期、待确认审批、AI 整理体检与会话手动提炼。 */
export function registerProjectMemoryRoutes(deps: RouteDeps) {
  const { app, store, persist, projectLock } = deps;
  const { projects, runs } = store;
  const serviceDeps = { projectLock, persist, runs };
  const findProject = (id: string) => {
    const project = projects.get(id);
    return project && !deps.environment().isTestProject(project.id) ? project : undefined;
  };
  const handleError = (res: { status: (code: number) => { json: (body: unknown) => void } }, error: unknown) => {
    if (error instanceof DomainError) { res.status(error.status).json({ error: error.message }); return; }
    throw error;
  };

  app.get('/api/v1/projects/:id/memories', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    res.json({ data: { memories: project.memories ?? [] } });
  });

  app.post('/api/v1/projects/:id/memories', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = projectMemoryInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: validationMessage(parsed.error.issues) }); return; }
    try {
      const created = await createProjectMemory(serviceDeps, project, parsed.data);
      res.status(201).json({ data: created });
    } catch (error) { handleError(res, error); }
  });

  app.post('/api/v1/projects/:id/memories/approve-all', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = approveAllInput.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: validationMessage(parsed.error.issues) }); return; }
    try {
      const outcome = await approveAllPendingMemories(serviceDeps, project, parsed.data.ids);
      res.json({ data: outcome });
    } catch (error) { handleError(res, error); }
  });

  app.post('/api/v1/projects/:id/memories/audit', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    try {
      const proposals = await runProjectMemoryAudit({
        ...serviceDeps,
        complete: (system, user) => deps.modelConfig().complete(system, user, 4096),
        isTestProject: id => deps.environment().isTestProject(id),
      }, project);
      res.json({ data: { proposals } });
    } catch (error) {
      if (error instanceof DomainError) { res.status(error.status).json({ error: error.message }); return; }
      res.status(502).json({ error: `记忆体检失败：${error instanceof Error ? error.message : String(error)}` });
    }
  });

  app.patch('/api/v1/projects/:id/memories/:memoryId', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = projectMemoryPatchInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: validationMessage(parsed.error.issues) }); return; }
    try {
      const updated = await updateProjectMemory(serviceDeps, project, req.params.memoryId, parsed.data);
      res.json({ data: updated });
    } catch (error) { handleError(res, error); }
  });

  app.post('/api/v1/projects/:id/memories/:memoryId/verify', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    try {
      const verified = await verifyProjectMemory(serviceDeps, project, req.params.memoryId);
      res.json({ data: verified });
    } catch (error) { handleError(res, error); }
  });

  app.delete('/api/v1/projects/:id/memories/:memoryId', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    try {
      await deleteProjectMemory(serviceDeps, project, req.params.memoryId);
      res.status(204).end();
    } catch (error) { handleError(res, error); }
  });

  app.post('/api/v1/projects/:id/memories/:memoryId/approve', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = memoryApproveInput.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: validationMessage(parsed.error.issues) }); return; }
    try {
      const outcome = await approvePendingMemory(serviceDeps, project, req.params.memoryId, parsed.data);
      res.json({ data: outcome });
    } catch (error) { handleError(res, error); }
  });

  app.post('/api/v1/projects/:id/memories/:memoryId/reject', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    try {
      await rejectPendingMemory(serviceDeps, project, req.params.memoryId);
      res.status(204).end();
    } catch (error) { handleError(res, error); }
  });

  app.get('/api/v1/runs/:id/memory-extraction', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    const project = findProject(run.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    res.json({ data: buildRunMemoryView(run, project, { isTestProject: deps.environment().isTestProject(project.id) }) });
  });

  app.post('/api/v1/runs/:id/memory-extract', async (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    const project = findProject(run.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    try {
      const view = await runManualMemoryExtraction({
        ...serviceDeps,
        complete: (system, user) => deps.modelConfig().complete(system, user, 4096),
        isTestProject: id => deps.environment().isTestProject(id),
      }, run, project);
      res.json({ data: view });
    } catch (error) {
      if (error instanceof DomainError) { res.status(error.status).json({ error: error.message }); return; }
      res.status(502).json({ error: `提炼经验失败：${error instanceof Error ? error.message : String(error)}` });
    }
  });
}
