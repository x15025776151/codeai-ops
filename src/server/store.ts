import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { DEFAULT_ENVIRONMENT, normalizeEnvironmentName, type Project, type Repository, type Resource, type Run, type RunSummary } from '../shared/contracts.js';
import { sumUsage } from '../shared/usage.js';
import { appendEvent, restoreConversation } from './diagnosis.js';
import { log } from './log.js';
import { normalizeResource } from './resourceKinds/index.js';
import { repoRoot } from './repository.js';
import {
  archiveLegacyStateFile,
  evaluationRelPath,
  projectRelPath,
  readShardedState,
  removeScopedFile,
  runRelPath,
  serializeProject,
  serializeRun,
  syncFullState,
  writeScopedFile,
  type PersistScope,
  type SyncCache,
} from './storePersistence.js';

export type { PersistScope } from './storePersistence.js';

const MAX_PERSISTED_RUNS_PER_PROJECT = 100;
const MAX_PERSISTED_EVALUATIONS = 100;

type StoredRepository = Repository & { productionCommit?: string };
export type LegacyProject = Omit<Project, 'repositories'> & { path?: string; productionCommit?: string; repositories?: StoredRepository[] };

function migrateRepository(repository: StoredRepository): Repository {
  const { productionCommit, ...rest } = repository;
  const rawCommits = rest.productionCommits ?? (productionCommit ? { [DEFAULT_ENVIRONMENT]: productionCommit } : undefined);
  const productionCommits = rawCommits
    ? Object.fromEntries(Object.entries(rawCommits).map(([environment, commit]) => [normalizeEnvironmentName(environment), commit]))
    : undefined;
  return { ...rest, ...(productionCommits ? { productionCommits } : {}) };
}

export function makeRepository(input: { name: string; description?: string; productionCommits?: Record<string, string> }, root: string): Repository {
  return {
    id: randomUUID(), name: input.name, path: root,
    ...(input.description ? { description: input.description } : {}),
    ...(input.productionCommits && Object.keys(input.productionCommits).length ? { productionCommits: input.productionCommits } : {}),
  };
}

/** 旧版单仓库项目（顶层 path / productionCommit）与旧仓库 productionCommit 迁移为 productionCommits 映射；资源默认字段由资源类型模块补齐。 */
function migrateProject(raw: LegacyProject): Project | undefined {
  const { path: legacyPath, productionCommit: legacyCommit, repositories: rawRepositories, resources: rawResources, ...rest } = raw;
  const repositories = Array.isArray(rawRepositories)
    ? rawRepositories.map(migrateRepository)
    : legacyPath ? [makeRepository({ name: raw.name, ...(legacyCommit ? { productionCommits: { [DEFAULT_ENVIRONMENT]: legacyCommit } } : {}) }, legacyPath)] : [];
  const resources = (rawResources ?? []).map(resource => normalizeResource(resource as Resource));
  const project = { ...rest, resources, repositories } as Project & { skillBindings?: unknown };
  delete project.skillBindings;
  return project;
}

export function runSummary(run: Run): RunSummary {
  const { events, ...rest } = run;
  return { ...rest, eventCount: events.length, usage: sumUsage(events) };
}

export interface OpsStoreDeps {
  getDataDir(): string;
  isTestProject(projectId: string): boolean;
}

/** 项目 / 诊断 / 评估的内存状态与按项目+会话两级分片持久化。 */
export function createStore({ getDataDir, isTestProject }: OpsStoreDeps) {
  const projects = new Map<string, Project>();
  const runs = new Map<string, Run>();
  const evaluations = new Map<string, Run>();
  const syncCache: SyncCache = { dir: '', files: new Map() };
  let persistQueue = Promise.resolve();

  function pruneProjectRunsMemory() {
    const byProject = new Map<string, Run[]>();
    for (const run of runs.values()) {
      if (isTestProject(run.projectId)) continue;
      let list = byProject.get(run.projectId);
      if (!list) { list = []; byProject.set(run.projectId, list); }
      list.push(run);
    }
    for (const list of byProject.values()) {
      if (list.length <= MAX_PERSISTED_RUNS_PER_PROJECT * 2) continue;
      const removable = list.filter(run => run.status !== 'running');
      const excess = removable.length - MAX_PERSISTED_RUNS_PER_PROJECT;
      for (let index = 0; index < excess; index++) runs.delete(removable[index].id);
    }
  }

  function pruneEvaluationsMemory() {
    if (evaluations.size <= MAX_PERSISTED_EVALUATIONS * 2) return;
    const removable = [...evaluations.values()].filter(run => run.status !== 'running');
    const excess = removable.length - MAX_PERSISTED_EVALUATIONS;
    for (let index = 0; index < excess; index++) evaluations.delete(removable[index].id);
  }

  function selectPersistedRuns(): Run[] {
    const byProject = new Map<string, Run[]>();
    for (const run of runs.values()) {
      if (isTestProject(run.projectId) || !projects.has(run.projectId)) continue;
      let list = byProject.get(run.projectId);
      if (!list) { list = []; byProject.set(run.projectId, list); }
      list.push(run);
    }
    const keptAll: Run[] = [];
    for (const [projectId, list] of byProject) {
      if (list.length <= MAX_PERSISTED_RUNS_PER_PROJECT) {
        keptAll.push(...list);
        continue;
      }
      const running = list.filter(run => run.status === 'running');
      const nonRunning = list.filter(run => run.status !== 'running');
      const quota = Math.max(0, MAX_PERSISTED_RUNS_PER_PROJECT - running.length);
      const keptNonRunning = quota > 0 ? nonRunning.slice(-quota) : [];
      const keptIds = new Set([...running, ...keptNonRunning].map(run => run.id));
      const kept = list.filter(run => keptIds.has(run.id));
      if (list.length > kept.length) {
        log('warn', 'persist.trim', { projectId, dropped: list.length - kept.length, kept: kept.length });
      }
      keptAll.push(...kept);
    }
    return keptAll;
  }

  function enqueueWrite(write: () => Promise<void>): Promise<void> {
    persistQueue = persistQueue.then(write, write);
    return persistQueue.catch(error => {
      log('error', 'persist.failed', { detail: error instanceof Error ? error.message : String(error) });
      throw error;
    });
  }

  async function persist(scope?: PersistScope) {
    const dir = getDataDir();
    if (scope?.kind === 'run') {
      if (isTestProject(scope.projectId)) return;
      const run = runs.get(scope.runId);
      if (!run || !projects.has(run.projectId)) return;
      const rel = runRelPath(run.projectId, run.id);
      const payload = serializeRun(run);
      await enqueueWrite(() => writeScopedFile(dir, syncCache, rel, payload));
      return;
    }
    if (scope?.kind === 'deleteRun') {
      if (isTestProject(scope.projectId)) return;
      const rel = runRelPath(scope.projectId, scope.runId);
      const evalRel = scope.evaluationId ? evaluationRelPath(scope.evaluationId) : undefined;
      await enqueueWrite(async () => {
        await removeScopedFile(dir, syncCache, rel);
        if (evalRel) await removeScopedFile(dir, syncCache, evalRel);
      });
      return;
    }
    if (scope?.kind === 'project') {
      if (isTestProject(scope.projectId)) return;
      const project = projects.get(scope.projectId);
      if (!project) return;
      const rel = projectRelPath(project.id);
      const payload = serializeProject(project);
      await enqueueWrite(() => writeScopedFile(dir, syncCache, rel, payload));
      return;
    }

    pruneProjectRunsMemory();
    pruneEvaluationsMemory();
    const persistedProjects = [...projects.values()].filter(project => !isTestProject(project.id));
    const persistedRuns = selectPersistedRuns();
    const keptEvals = [...evaluations.values()].slice(-MAX_PERSISTED_EVALUATIONS);
    await enqueueWrite(() => syncFullState(dir, syncCache, {
      projects: persistedProjects,
      runs: persistedRuns,
      evaluations: keptEvals,
    }));
  }

  function hydrateRun(run: Run) {
    if ((run.engine as string) !== 'codeai') run.engine = 'codeai';
    if (!run.environment) run.environment = DEFAULT_ENVIRONMENT;
    run.environment = normalizeEnvironmentName(run.environment);
    restoreConversation(run);
    if (run.status === 'running') {
      run.status = 'cancelled';
      appendEvent(run, { type: 'error', message: '服务重启中断了上一轮诊断，可以继续追问' });
      appendEvent(run, { type: 'state', status: 'cancelled' });
    }
  }

  async function restore() {
    const dir = getDataDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const rawState = await readShardedState(dir);
    for (const raw of rawState.projects) {
      const project = migrateProject(raw as LegacyProject);
      if (!project) continue;
      for (const repository of project.repositories) {
        const ok = await repoRoot(repository.path).then(root => root === repository.path, () => false);
        if (!ok) log('warn', 'restore.repository.unreachable', { projectId: project.id, repositoryId: repository.id, path: repository.path });
      }
      if (project.repositories.length) projects.set(project.id, project);
    }
    for (const run of rawState.runs) if (projects.has(run.projectId)) {
      hydrateRun(run);
      runs.set(run.id, run);
    }
    for (const run of rawState.evaluations) {
      hydrateRun(run);
      evaluations.set(run.id, run);
    }
    if (rawState.migratedFromLegacy) {
      syncCache.dir = '';
      syncCache.files.clear();
      await persist();
      await archiveLegacyStateFile(dir);
      log('info', 'store.migrated_legacy_state', { projects: projects.size, runs: runs.size, evaluations: evaluations.size });
    } else {
      syncCache.dir = dir;
      syncCache.files.clear();
      for (const [rel, content] of rawState.loadedFiles) syncCache.files.set(rel, content);
    }
  }

  async function flush() {
    await persistQueue;
  }

  return { projects, runs, evaluations, persist, restore, flush };
}
