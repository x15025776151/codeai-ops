import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Project, Repository, Resource, Run } from '../shared/contracts.js';
import type { SecretStore } from './connectors.js';
import { publicResource } from './connectors.js';
import { log } from './log.js';
import type { createProjectLock } from './projectLock.js';
import { repoRoot, resolveRepositoryCommits } from './repository.js';
import { removeWorktrees } from './repoWorktree.js';
import { dependentResources, enabledDependentResources } from './resourceService.js';
import { makeRepository } from './store.js';

export class DomainError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DomainError';
  }
}

export function publicProject(project: Project) {
  return { ...project, resources: project.resources.map(publicResource) };
}

function validateAbsolutePath(value: string) {
  if (!path.isAbsolute(value) || value.includes('\0')) throw new Error('Path must be absolute');
  return value;
}

export interface ProjectServiceDeps {
  projects: Map<string, Project>;
  runs: Map<string, Run>;
  evaluations: Map<string, Run>;
  secrets: SecretStore;
  projectLock: ReturnType<typeof createProjectLock>;
  persist: () => Promise<void>;
}

export async function createProjectRecord(
  deps: ProjectServiceDeps,
  input: { name: string; repositories: Array<{ name: string; path: string; description?: string; productionCommits?: Record<string, string> }> },
): Promise<Project> {
  const repositories: Repository[] = [];
  const seenPaths = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of input.repositories) {
    let root: string;
    try { root = await repoRoot(validateAbsolutePath(item.path)); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log('warn', 'repository.invalid', { path: item.path, detail });
      throw new DomainError(400, `Select a readable local Git repository: ${detail}`);
    }
    if (seenPaths.has(root) || seenNames.has(item.name)) throw new DomainError(409, '同一项目内仓库路径和名称不能重复');
    let productionCommits: Record<string, string> | undefined;
    try { productionCommits = await resolveRepositoryCommits(root, item.productionCommits); }
    catch (error) { throw new DomainError(400, error instanceof Error ? error.message : String(error)); }
    seenPaths.add(root);
    seenNames.add(item.name);
    repositories.push(makeRepository({ ...item, productionCommits }, root));
  }
  const project: Project = { id: randomUUID(), name: input.name, repositories, resources: [] };
  deps.projects.set(project.id, project);
  await deps.persist();
  return project;
}

export async function deleteProjectRecord(deps: ProjectServiceDeps, project: Project): Promise<void> {
  await deps.projectLock.run(project.id, async () => {
    const removedRuns = [...deps.runs.entries()].filter(([, run]) => run.projectId === project.id);
    const removedEvals = [...deps.evaluations.entries()].filter(([, run]) => run.projectId === project.id);
    deps.projects.delete(project.id);
    for (const [runId] of removedRuns) deps.runs.delete(runId);
    for (const [evalId] of removedEvals) deps.evaluations.delete(evalId);
    try { await deps.persist(); } catch (error) {
      deps.projects.set(project.id, project);
      for (const [runId, run] of removedRuns) deps.runs.set(runId, run);
      for (const [evalId, run] of removedEvals) deps.evaluations.set(evalId, run);
      throw error;
    }
    for (const repository of project.repositories) await removeWorktrees(repository.path);
    for (const resource of project.resources) await deps.secrets.delete(resource.id).catch(() => undefined);
  });
}

export async function addProjectRepository(
  deps: ProjectServiceDeps,
  project: Project,
  input: { name: string; path: string; description?: string; productionCommits?: Record<string, string> },
): Promise<Repository> {
  return deps.projectLock.run(project.id, async () => {
    let root: string;
    try { root = await repoRoot(validateAbsolutePath(input.path)); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log('warn', 'repository.invalid', { path: input.path, detail });
      throw new DomainError(400, `Select a readable local Git repository: ${detail}`);
    }
    if (project.repositories.some(repository => repository.path === root || repository.name === input.name)) {
      throw new DomainError(409, '同一项目内仓库路径和名称不能重复');
    }
    let productionCommits: Record<string, string> | undefined;
    try { productionCommits = await resolveRepositoryCommits(root, input.productionCommits); }
    catch (error) { throw new DomainError(400, error instanceof Error ? error.message : String(error)); }
    const previous = project.repositories;
    const repository = makeRepository({ ...input, productionCommits }, root);
    project.repositories = [...previous, repository];
    try { await deps.persist(); } catch (error) { project.repositories = previous; throw error; }
    return repository;
  });
}

export async function updateProjectRepository(
  deps: ProjectServiceDeps,
  project: Project,
  repoId: string,
  input: { description?: string; productionCommits?: Record<string, string>; enabled?: boolean },
): Promise<Repository> {
  return deps.projectLock.run(project.id, async () => {
    const repository = project.repositories.find(item => item.id === repoId);
    if (!repository) throw new DomainError(404, 'Repository not found');
    const previous = project.repositories;
    const next: Repository = { ...repository };
    if (input.description !== undefined) { if (input.description) next.description = input.description; else delete next.description; }
    if (input.productionCommits !== undefined) {
      const nonEmpty = Object.fromEntries(Object.entries(input.productionCommits).filter(([, sha]) => sha));
      let resolved: Record<string, string> | undefined;
      try { resolved = await resolveRepositoryCommits(repository.path, nonEmpty); }
      catch (error) { throw new DomainError(400, error instanceof Error ? error.message : String(error)); }
      const merged: Record<string, string> = { ...(repository.productionCommits ?? {}) };
      for (const [group, sha] of Object.entries(input.productionCommits)) {
        if (!sha) delete merged[group]; else merged[group] = resolved?.[group] ?? sha;
      }
      if (Object.keys(merged).length) next.productionCommits = merged; else delete next.productionCommits;
    }
    if (input.enabled !== undefined) next.enabled = input.enabled;
    project.repositories = previous.map(item => item.id === next.id ? next : item);
    try { await deps.persist(); } catch (error) { project.repositories = previous; throw error; }
    if (input.productionCommits !== undefined) await removeWorktrees(repository.path);
    return next;
  });
}

export async function removeProjectRepository(deps: ProjectServiceDeps, project: Project, repoId: string): Promise<void> {
  await deps.projectLock.run(project.id, async () => {
    const repository = project.repositories.find(item => item.id === repoId);
    if (!repository) throw new DomainError(404, 'Repository not found');
    if (project.repositories.length <= 1) throw new DomainError(409, '项目至少保留一个代码仓');
    const previous = project.repositories;
    project.repositories = previous.filter(item => item.id !== repository.id);
    try { await deps.persist(); } catch (error) { project.repositories = previous; throw error; }
    await removeWorktrees(repository.path);
  });
}

export async function updateProjectKnowledge(deps: ProjectServiceDeps, project: Project, knowledge: string): Promise<Project> {
  return deps.projectLock.run(project.id, async () => {
    const previous = project.knowledge;
    if (knowledge) project.knowledge = knowledge; else delete project.knowledge;
    try { await deps.persist(); } catch (error) {
      if (previous === undefined) delete project.knowledge; else project.knowledge = previous;
      throw error;
    }
    return project;
  });
}

export async function toggleProjectResource(deps: ProjectServiceDeps, project: Project, resourceId: string, enabled: boolean): Promise<Resource> {
  return deps.projectLock.run(project.id, async () => {
    const resource = project.resources.find(item => item.id === resourceId);
    if (!resource) throw new DomainError(404, 'Resource not found');
    if (enabled === false && enabledDependentResources(project, resource.id).length > 0) {
      throw new DomainError(409, '有资源依赖该 SSH 跳板机，请先关闭这些资源');
    }
    const previous = resource.enabled;
    resource.enabled = enabled;
    try { await deps.persist(); } catch (error) {
      if (previous === undefined) delete resource.enabled; else resource.enabled = previous;
      throw error;
    }
    return resource;
  });
}

export async function deleteProjectResource(deps: ProjectServiceDeps, project: Project, resourceId: string): Promise<void> {
  await deps.projectLock.run(project.id, async () => {
    const resource = project.resources.find(item => item.id === resourceId);
    if (!resource) throw new DomainError(404, 'Resource not found');
    if (dependentResources(project, resource.id).length > 0) throw new DomainError(409, 'Remove dependent resources first');
    const previous = project.resources;
    project.resources = previous.filter(item => item.id !== resource.id);
    try { await deps.persist(); } catch (error) { project.resources = previous; throw error; }
    await deps.secrets.delete(resource.id).catch(() => undefined);
  });
}
