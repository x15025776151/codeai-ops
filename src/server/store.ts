import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { DEFAULT_ENVIRONMENT, normalizeEnvironmentName, type Project, type Repository, type Resource, type Run, type RunSummary } from '../shared/contracts.js';
import { sumUsage } from '../shared/usage.js';
import { appendEvent, restoreConversation } from './diagnosis.js';
import { log } from './log.js';
import { normalizeResource } from './resourceKinds/index.js';
import { repoRoot } from './repository.js';

const STATE_VERSION = 5;
const MAX_PERSISTED_RUNS = 100;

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

/** 项目 / 诊断 / 评估的内存状态与 state.json 持久化。 */
export function createStore({ getDataDir, isTestProject }: OpsStoreDeps) {
  const projects = new Map<string, Project>();
  const runs = new Map<string, Run>();
  const evaluations = new Map<string, Run>();
  let persistQueue = Promise.resolve();

  function pruneMemory(map: Map<string, Run>) {
    if (map.size <= MAX_PERSISTED_RUNS * 2) return;
    const removable = [...map.entries()].filter(([, run]) => run.status !== 'running' && !isTestProject(run.projectId));
    const excess = removable.length - MAX_PERSISTED_RUNS;
    for (let index = 0; index < excess; index++) map.delete(removable[index][0]);
  }

  async function persist() {
    pruneMemory(runs);
    pruneMemory(evaluations);
    const persisted = [...runs.values()].filter(run => !isTestProject(run.projectId));
    const kept = persisted.slice(-MAX_PERSISTED_RUNS);
    if (persisted.length > kept.length) log('warn', 'persist.trim', { dropped: persisted.length - kept.length, kept: kept.length });
    const keptEvals = [...evaluations.values()].slice(-MAX_PERSISTED_RUNS);
    const payload = JSON.stringify({ version: STATE_VERSION, projects: [...projects.values()].filter(project => !isTestProject(project.id)), runs: kept, evaluations: keptEvals });
    const dir = getDataDir();
    const write = async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = path.join(dir, `state.${randomUUID()}.tmp`);
      try {
        const handle = await open(temp, 'wx', 0o600);
        try { await handle.writeFile(payload); await handle.sync(); } finally { await handle.close(); }
        await rename(temp, path.join(dir, 'state.json'));
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    };
    persistQueue = persistQueue.then(write, write);
    try { await persistQueue; }
    catch (error) {
      log('error', 'persist.failed', { detail: error instanceof Error ? error.message : String(error) });
      throw error;
    }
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
    let rawText: string;
    try {
      rawText = await readFile(path.join(dir, 'state.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    const state = JSON.parse(rawText) as { version?: number; projects?: LegacyProject[]; runs?: Run[]; evaluations?: Run[] };
    for (const raw of state.projects ?? []) {
      const project = migrateProject(raw);
      if (!project) continue;
      for (const repository of project.repositories) {
        const ok = await repoRoot(repository.path).then(root => root === repository.path, () => false);
        if (!ok) log('warn', 'restore.repository.unreachable', { projectId: project.id, repositoryId: repository.id, path: repository.path });
      }
      if (project.repositories.length) projects.set(project.id, project);
    }
    for (const run of state.runs ?? []) if (projects.has(run.projectId)) {
      hydrateRun(run);
      runs.set(run.id, run);
    }
    for (const run of state.evaluations ?? []) {
      hydrateRun(run);
      evaluations.set(run.id, run);
    }
  }

  async function flush() {
    await persistQueue;
  }

  return { projects, runs, evaluations, persist, restore, flush };
}
