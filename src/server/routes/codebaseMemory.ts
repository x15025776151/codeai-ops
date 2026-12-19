import type { RouteDeps } from './deps.js';
import { cbmStatus, startCbmIndex } from '../codebaseMemory.js';

/** 仓库的 Codebase Memory 索引状态与手动建立/重建索引。 */
export function registerCodebaseMemoryRoutes(deps: RouteDeps) {
  const { app, store } = deps;
  const findRepository = (projectId: string, repoId: string) => {
    const project = store.projects.get(projectId);
    if (!project || deps.environment().isTestProject(project.id)) return undefined;
    return project.repositories.find(repository => repository.id === repoId);
  };

  app.get('/api/v1/projects/:id/repositories/:repoId/codebase-memory', async (req, res) => {
    const repository = findRepository(req.params.id, req.params.repoId);
    if (!repository) { res.status(404).json({ error: 'Repository not found' }); return; }
    res.json({ data: await cbmStatus(repository.path) });
  });

  app.post('/api/v1/projects/:id/repositories/:repoId/codebase-memory/index', async (req, res) => {
    const repository = findRepository(req.params.id, req.params.repoId);
    if (!repository) { res.status(404).json({ error: 'Repository not found' }); return; }
    try { res.json({ data: await startCbmIndex(repository.path) }); }
    catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Codebase Memory indexing failed' }); }
  });
}
