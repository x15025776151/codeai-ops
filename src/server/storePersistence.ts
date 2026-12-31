import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { access, copyFile, cp, mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import type { Project, Run } from '../shared/contracts.js';

export const STATE_VERSION = 6;
export const PROJECTS_DIR = 'projects';
export const RUNS_DIR = 'runs';
export const EVALUATIONS_DIR = 'evaluations';
export const PROJECT_FILE = 'project.json';
export const LEGACY_STATE_FILE = 'state.json';

export type PersistScope =
  | { kind: 'run'; projectId: string; runId: string }
  | { kind: 'deleteRun'; projectId: string; runId: string; evaluationId?: string }
  | { kind: 'project'; projectId: string };

export interface SyncCache {
  dir: string;
  files: Map<string, string>;
}

export interface RawStoredState {
  migratedFromLegacy: boolean;
  projects: unknown[];
  runs: Run[];
  evaluations: Run[];
  loadedFiles: Map<string, string>;
}

export function safeSegment(id: string): string {
  if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new Error(`Invalid storage identifier: ${id}`);
  }
  return id;
}

export function projectRelPath(projectId: string): string {
  return path.posix.join(PROJECTS_DIR, safeSegment(projectId), PROJECT_FILE);
}

export function runRelPath(projectId: string, runId: string): string {
  return path.posix.join(PROJECTS_DIR, safeSegment(projectId), RUNS_DIR, `${safeSegment(runId)}.json`);
}

export function evaluationRelPath(evalId: string): string {
  return path.posix.join(EVALUATIONS_DIR, `${safeSegment(evalId)}.json`);
}

function toFsPath(dir: string, rel: string): string {
  return path.join(dir, ...rel.split('/'));
}

export async function atomicWriteJson(filePath: string, payload: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(payload);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, filePath);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try { await access(target); return true; }
  catch { return false; }
}

/** 判断指定数据目录是否存在 Ops 持久化状态（兼容旧单文件 state.json 与分片 projects/ 目录）。 */
export async function hasPersistedOpsState(dir: string): Promise<boolean> {
  if (await pathExists(path.join(dir, LEGACY_STATE_FILE))) return true;
  const projectsRoot = path.join(dir, PROJECTS_DIR);
  try {
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await pathExists(path.join(projectsRoot, entry.name, PROJECT_FILE))) return true;
    }
  } catch { /* projects dir missing */ }
  return false;
}

/** 覆盖导入前备份当前持久化状态：分片目录备份至 state-backup-<ts>/，旧单文件保留 state.json.bak-<ts>。 */
export async function backupStateData(dir: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const legacyPath = path.join(dir, LEGACY_STATE_FILE);
  if (await pathExists(legacyPath)) {
    await copyFile(legacyPath, path.join(dir, `${LEGACY_STATE_FILE}.bak-${stamp}`));
  }
  const hasProjects = await pathExists(path.join(dir, PROJECTS_DIR));
  const hasEvaluations = await pathExists(path.join(dir, EVALUATIONS_DIR));
  const hasShares = await pathExists(path.join(dir, 'shares'));
  if (!hasProjects && !hasEvaluations && !hasShares) return;
  const backupDir = path.join(dir, `state-backup-${stamp}`);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (hasProjects) await cp(path.join(dir, PROJECTS_DIR), path.join(backupDir, PROJECTS_DIR), { recursive: true });
  if (hasEvaluations) await cp(path.join(dir, EVALUATIONS_DIR), path.join(backupDir, EVALUATIONS_DIR), { recursive: true });
  if (hasShares) await cp(path.join(dir, 'shares'), path.join(backupDir, 'shares'), { recursive: true });
}

export async function archiveLegacyStateFile(dir: string): Promise<void> {
  const legacyPath = path.join(dir, LEGACY_STATE_FILE);
  if (!(await pathExists(legacyPath))) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await rename(legacyPath, path.join(dir, `${LEGACY_STATE_FILE}.migrated-${stamp}`));
}

export function serializeProject(project: Project): string {
  return JSON.stringify({ version: STATE_VERSION, project });
}

export function serializeRun(run: Run): string {
  return JSON.stringify({ version: STATE_VERSION, run });
}

/** 读取数据目录状态：若存在旧版 state.json 则优先读取并标记迁移；否则扫描分片目录。 */
export async function readShardedState(dir: string): Promise<RawStoredState> {
  const legacyPath = path.join(dir, LEGACY_STATE_FILE);
  if (await pathExists(legacyPath)) {
    const rawText = await readFile(legacyPath, 'utf8');
    const parsed = JSON.parse(rawText) as { projects?: unknown[]; runs?: Run[]; evaluations?: Run[] };
    return {
      migratedFromLegacy: true,
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      runs: Array.isArray(parsed.runs) ? parsed.runs : [],
      evaluations: Array.isArray(parsed.evaluations) ? parsed.evaluations : [],
      loadedFiles: new Map(),
    };
  }

  const projects: unknown[] = [];
  const runs: Run[] = [];
  const evaluations: Run[] = [];
  const loadedFiles = new Map<string, string>();

  const projectsRoot = path.join(dir, PROJECTS_DIR);
  const projectEntries = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of projectEntries) {
    if (!entry.isDirectory()) continue;
    const projectFileRel = path.posix.join(PROJECTS_DIR, entry.name, PROJECT_FILE);
    const projectFilePath = toFsPath(dir, projectFileRel);
    if (await pathExists(projectFilePath)) {
      const raw = await readFile(projectFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { project?: unknown };
      if (parsed.project && typeof parsed.project === 'object') {
        projects.push(parsed.project);
        loadedFiles.set(projectFileRel, raw);
      }
    }
    const runsRoot = path.join(projectsRoot, entry.name, RUNS_DIR);
    const runEntries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
    for (const runEntry of runEntries) {
      if (!runEntry.isFile() || !runEntry.name.endsWith('.json')) continue;
      const rel = path.posix.join(PROJECTS_DIR, entry.name, RUNS_DIR, runEntry.name);
      const raw = await readFile(toFsPath(dir, rel), 'utf8');
      const parsed = JSON.parse(raw) as { run?: Run };
      if (parsed.run && typeof parsed.run === 'object') {
        runs.push(parsed.run);
        loadedFiles.set(rel, raw);
      }
    }
  }

  const evalsRoot = path.join(dir, EVALUATIONS_DIR);
  const evalEntries = await readdir(evalsRoot, { withFileTypes: true }).catch(() => []);
  for (const evalEntry of evalEntries) {
    if (!evalEntry.isFile() || !evalEntry.name.endsWith('.json')) continue;
    const rel = path.posix.join(EVALUATIONS_DIR, evalEntry.name);
    const raw = await readFile(toFsPath(dir, rel), 'utf8');
    const parsed = JSON.parse(raw) as { run?: Run };
    if (parsed.run && typeof parsed.run === 'object') {
      evaluations.push(parsed.run);
      loadedFiles.set(rel, raw);
    }
  }

  runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  evaluations.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { migratedFromLegacy: false, projects, runs, evaluations, loadedFiles };
}

function resetCacheIfDirChanged(cache: SyncCache, dir: string) {
  if (cache.dir !== dir) {
    cache.dir = dir;
    cache.files.clear();
  }
}

/** 增量写单个文件：若内容与上次落盘一致则跳过。 */
export async function writeScopedFile(dir: string, cache: SyncCache, rel: string, payload: string): Promise<void> {
  resetCacheIfDirChanged(cache, dir);
  if (cache.files.get(rel) === payload) return;
  await atomicWriteJson(toFsPath(dir, rel), payload);
  cache.files.set(rel, payload);
}

/** 增量删除单个分片文件（不存在时静默忽略）。 */
export async function removeScopedFile(dir: string, cache: SyncCache, rel: string): Promise<void> {
  resetCacheIfDirChanged(cache, dir);
  await unlink(toFsPath(dir, rel)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  cache.files.delete(rel);
}

/** 全量差量同步：只写内容变更的分片文件，并物理清理已删除或超配额裁剪的项目目录与会话文件。 */
export async function syncFullState(
  dir: string,
  cache: SyncCache,
  snapshot: { projects: Project[]; runs: Run[]; evaluations: Run[] },
): Promise<void> {
  resetCacheIfDirChanged(cache, dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const desiredFiles = new Map<string, string>();
  const activeProjectIds = new Set<string>();
  const activeRunFilesByProject = new Map<string, Set<string>>();

  for (const project of snapshot.projects) {
    const pid = safeSegment(project.id);
    activeProjectIds.add(pid);
    desiredFiles.set(projectRelPath(pid), serializeProject(project));
  }
  for (const run of snapshot.runs) {
    const pid = safeSegment(run.projectId);
    const rid = safeSegment(run.id);
    if (!activeProjectIds.has(pid)) continue;
    const rel = runRelPath(pid, rid);
    desiredFiles.set(rel, serializeRun(run));
    let set = activeRunFilesByProject.get(pid);
    if (!set) { set = new Set(); activeRunFilesByProject.set(pid, set); }
    set.add(`${rid}.json`);
  }
  const activeEvalFiles = new Set<string>();
  for (const evaluation of snapshot.evaluations) {
    const eid = safeSegment(evaluation.id);
    const rel = evaluationRelPath(eid);
    desiredFiles.set(rel, serializeRun(evaluation));
    activeEvalFiles.add(`${eid}.json`);
  }

  for (const [rel, payload] of desiredFiles) {
    if (cache.files.get(rel) === payload) continue;
    await atomicWriteJson(toFsPath(dir, rel), payload);
    cache.files.set(rel, payload);
  }

  const projectsRoot = path.join(dir, PROJECTS_DIR);
  const projectEntries = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of projectEntries) {
    if (!entry.isDirectory()) continue;
    if (!activeProjectIds.has(entry.name)) {
      await rm(path.join(projectsRoot, entry.name), { recursive: true, force: true });
      const prefix = `${PROJECTS_DIR}/${entry.name}/`;
      for (const key of [...cache.files.keys()]) if (key.startsWith(prefix)) cache.files.delete(key);
      continue;
    }
    const runsRoot = path.join(projectsRoot, entry.name, RUNS_DIR);
    const runEntries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
    const kept = activeRunFilesByProject.get(entry.name);
    for (const runEntry of runEntries) {
      if (!runEntry.isFile() || !runEntry.name.endsWith('.json')) continue;
      if (kept?.has(runEntry.name)) continue;
      await unlink(path.join(runsRoot, runEntry.name)).catch(() => undefined);
      cache.files.delete(path.posix.join(PROJECTS_DIR, entry.name, RUNS_DIR, runEntry.name));
    }
  }

  const evalsRoot = path.join(dir, EVALUATIONS_DIR);
  const evalEntries = await readdir(evalsRoot, { withFileTypes: true }).catch(() => []);
  for (const evalEntry of evalEntries) {
    if (!evalEntry.isFile() || !evalEntry.name.endsWith('.json')) continue;
    if (activeEvalFiles.has(evalEntry.name)) continue;
    await unlink(path.join(evalsRoot, evalEntry.name)).catch(() => undefined);
    cache.files.delete(path.posix.join(EVALUATIONS_DIR, evalEntry.name));
  }
}
