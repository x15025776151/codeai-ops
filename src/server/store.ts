import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { DEFAULT_ENVIRONMENT, normalizeEnvironmentName, type Project, type Repository, type Resource, type Run, type RunSummary, type Skill } from '../shared/contracts.js';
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
  const skillBindings = rest.skillBindings?.map(binding => ({ ...binding, environment: normalizeEnvironmentName(binding.environment) }));
  return { ...rest, resources, repositories, ...(skillBindings ? { skillBindings } : {}) };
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
  const skills = new Map<string, Skill>();
  let persistQueue = Promise.resolve();

  async function persist() {
    const persisted = [...runs.values()].filter(run => !isTestProject(run.projectId));
    const kept = persisted.slice(-MAX_PERSISTED_RUNS);
    if (persisted.length > kept.length) log('warn', 'persist.trim', { dropped: persisted.length - kept.length, kept: kept.length });
    const payload = JSON.stringify({ version: STATE_VERSION, projects: [...projects.values()].filter(project => !isTestProject(project.id)), runs: kept, evaluations: [...evaluations.values()].slice(0, 100), skills: [...skills.values()] });
    const dir = getDataDir();
    const write = async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = path.join(dir, `state.${randomUUID()}.tmp`);
      const handle = await open(temp, 'wx', 0o600);
      try { await handle.writeFile(payload); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, path.join(dir, 'state.json'));
    };
    persistQueue = persistQueue.then(write, write);
    try { await persistQueue; }
    catch (error) {
      log('error', 'persist.failed', { detail: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async function restore() {
    const dir = getDataDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      const state = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8')) as { version?: number; projects: LegacyProject[]; runs: Run[]; evaluations?: Run[]; skills?: Skill[] };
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
        run.environment = normalizeEnvironmentName(run.environment);
        restoreConversation(run);
        if (run.status === 'running') {
          run.status = 'cancelled';
          appendEvent(run, { type: 'error', message: '服务重启中断了上一轮诊断，可以继续追问' });
          appendEvent(run, { type: 'state', status: 'cancelled' });
        }
        runs.set(run.id, run);
      }
      for (const run of state.evaluations ?? []) evaluations.set(run.id, run);
      for (const skill of state.skills ?? []) skills.set(skill.id, skill);
    } catch { /* first run */ }
  }

  async function flush() {
    await persistQueue;
  }

  return { projects, runs, evaluations, skills, persist, restore, flush };
}
