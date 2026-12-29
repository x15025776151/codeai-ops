import { DEFAULT_ENVIRONMENT, repositoryCommit, type Repository } from '../../shared/contracts.js';
import { cbmStatus, startCbmIndex } from '../codebaseMemory.js';
import { worktreeForCommit, worktreePathForCommit } from '../repoWorktree.js';
import type { RouteDeps } from './deps.js';

/** 仓库的 Codebase Memory 索引状态与手动建立/重建索引；按资源组的生产 commit 选择索引根目录。 */
export function registerCodebaseMemoryRoutes(deps: RouteDeps) {
  const { app, store } = deps;
  const findRepository = (projectId: string, repoId: string) => {
    const project = store.projects.get(projectId);
    if (!project || deps.environment().isTestProject(project.id)) return undefined;
    return project.repositories.find(repository => repository.id === repoId);
  };
  const statusRoot = async (repository: Repository, environment: string) => {
    const commit = repositoryCommit(repository, environment);
    return commit ? worktreePathForCommit(repository.path, commit) : repository.path;
  };
  const indexRoot = async (repository: Repository, environment: string) => {
    const commit = repositoryCommit(repository, environment);
    return commit ? worktreeForCommit(repository.path, commit) : repository.path;
  };
  const requestedEnvironment = (query: unknown) => typeof query === 'string' && query ? query : DEFAULT_ENVIRONMENT;

  app.get('/api/v1/projects/:id/repositories/:repoId/codebase-memory', async (req, res) => {
    const repository = findRepository(req.params.id, req.params.repoId);
    if (!repository) { res.status(404).json({ error: 'Repository not found' }); return; }
    try { res.json({ data: await cbmStatus(await statusRoot(repository, requestedEnvironment(req.query.environment))) }); }
    catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Codebase Memory status failed' }); }
  });

  app.post('/api/v1/projects/:id/repositories/:repoId/codebase-memory/index', async (req, res) => {
    const repository = findRepository(req.params.id, req.params.repoId);
    if (!repository) { res.status(404).json({ error: 'Repository not found' }); return; }
    try { res.json({ data: await startCbmIndex(await indexRoot(repository, requestedEnvironment(req.query.environment))) }); }
    catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Codebase Memory indexing failed' }); }
  });
}
