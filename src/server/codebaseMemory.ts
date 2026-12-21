import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, mkdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { CbmStatus, CbmTaskSnapshot } from '../shared/contracts.js';
import { assetBuffer, isSeaMode } from './assets.js';
import { isSource, truncateText } from './repository.js';
import { codebaseMemoryDir } from './storage.js';

const exec = promisify(execFile);
const gunzipAsync = promisify(gunzip);
const BINARY = process.platform === 'win32' ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp';
const BUNDLED_KEY = `resources/codebase/${BINARY}`;
const LIST_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = 20_000;
const INDEX_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_LIMIT = 16 * 1024;

export type CbmCommand = { command: string; source?: 'env' | 'bundled' | 'path'; message?: string };
export type CbmProject = { name: string; root_path: string; nodes?: number; edges?: number; size_bytes?: number };
const tasks = new Map<string, CbmTaskSnapshot>();
let cbmDataDir = () => path.join(os.homedir(), '.codeai-ops');
let bundledExtraction: { dataDir: string; promise: Promise<string | undefined> } | undefined;

/** 由装配根注入数据目录根路径；CBM 索引库落在 `<数据目录>/codebase-memory`，内嵌二进制释放到 `<数据目录>/runtime`。 */
export function configureCbmDataDir(getter: () => string) {
  cbmDataDir = getter;
}

async function executable(file: string) {
  try { await access(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK); return true; }
  catch { return false; }
}

/** 内嵌 CBM：单文件二进制从 SEA 资产解压释放到数据目录；开发模式读取 resources/codebase（可用 CBM_BUNDLED_DIR 覆盖）。 */
async function bundledBinary(): Promise<string | undefined> {
  if (!isSeaMode()) {
    const dir = process.env.CBM_BUNDLED_DIR?.trim()
      ? path.resolve(process.env.CBM_BUNDLED_DIR.trim())
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', 'resources/codebase');
    const candidate = path.join(dir, BINARY);
    return await executable(candidate) ? candidate : undefined;
  }
  const dataDir = cbmDataDir();
  if (bundledExtraction?.dataDir !== dataDir) {
    const target = path.join(dataDir, 'runtime', BINARY);
    bundledExtraction = {
      dataDir,
      promise: (async () => {
        try {
          const info = await stat(target);
          if (info.isFile() && info.size > 0) return target;
        } catch { /* extract below */ }
        const compressed = await assetBuffer(`${BUNDLED_KEY}.gz`);
        if (!compressed) return undefined;
        const content = await gunzipAsync(compressed);
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { mode: 0o755 });
        if (process.platform !== 'win32') await chmod(target, 0o755);
        return target;
      })().catch(() => undefined),
    };
  }
  return bundledExtraction.promise;
}

/** CBM 二进制：`CBM_PATH` → 内嵌二进制 → 系统 PATH 上的 `codebase-memory-mcp`。 */
export async function resolveCbmCommand(): Promise<CbmCommand> {
  const explicit = process.env.CBM_PATH?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    try {
      const info = await stat(resolved);
      const file = info.isDirectory() ? path.join(resolved, BINARY) : resolved;
      if (await executable(file)) return { command: file, source: 'env' };
    } catch { /* fall through to bundled binary */ }
  }
  const bundled = await bundledBinary();
  if (bundled) return { command: bundled, source: 'bundled' };
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, BINARY);
    if (await executable(candidate)) return { command: candidate, source: 'path' };
  }
  return { command: '', message: '未找到 codebase-memory-mcp：请将二进制加入 PATH 或设置 CBM_PATH' };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** CBM 子进程环境：把索引库/配置/日志与 daemon 协调目录都收拢到数据目录下。 */
async function cbmEnv(): Promise<NodeJS.ProcessEnv> {
  const cacheDir = codebaseMemoryDir(cbmDataDir());
  const runtimeDir = path.join(cacheDir, 'runtime');
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  return { ...process.env, CBM_CACHE_DIR: cacheDir, CBM_RUNTIME_DIR: runtimeDir };
}

async function runCbm(command: string, args: string[], signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await exec(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: await cbmEnv(), ...(signal ? { signal } : {}) });
    return stdout;
  } catch (error) {
    if (signal?.aborted) throw error;
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const detail = (failure.stderr || failure.stdout || failure.message || '').trim().split('\n').slice(-3).join(' ').slice(0, 300);
    throw new Error(`Codebase Memory 调用失败${detail ? `：${detail}` : ''}`);
  }
}

function tryParse(text: string): unknown {
  try {
    const value = JSON.parse(text) as unknown;
    const content = value && typeof value === 'object' ? (value as { content?: Array<{ type?: string; text?: string }> }).content : undefined;
    if (Array.isArray(content)) {
      const part = content.find(item => item?.type === 'text' && typeof item.text === 'string');
      if (part?.text) return JSON.parse(part.text);
    }
    return value;
  } catch { return undefined; }
}

/** CBM CLI 输出可能是 raw JSON 或 MCP envelope；容错混入日志行时取最后一个可解析的 JSON 行。 */
export function parseCbmJson(stdout: string): unknown {
  const direct = tryParse(stdout.trim());
  if (direct !== undefined) return direct;
  for (const line of stdout.split('\n').reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    const parsed = tryParse(trimmed);
    if (parsed !== undefined) return parsed;
  }
  throw new Error('Codebase Memory 返回了无法解析的输出');
}

export function normalizeRoot(value: string) {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function findCbmProject(projects: CbmProject[], root: string): CbmProject | undefined {
  const target = normalizeRoot(root);
  return projects.find(project => typeof project.root_path === 'string' && normalizeRoot(project.root_path) === target);
}

const DROP = Symbol('drop');
const PATH_KEY = /^(?:file_path|filePath|relative_path|relativePath|file)$/;

function allowedPath(entry: string) {
  return isSource(entry.replace(/\\/g, '/').replace(/^\.\//, ''));
}

function cleanValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanValue).filter(item => item !== DROP);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string' && PATH_KEY.test(key) && entry.trim() && !allowedPath(entry)) return DROP;
  }
  const cols = Array.isArray(record.cols) ? record.cols : undefined;
  const pathCols = cols ? cols.map((col, index) => typeof col === 'string' && PATH_KEY.test(col) ? index : -1).filter(index => index >= 0) : [];
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'rows' && Array.isArray(entry) && pathCols.length) {
      cleaned[key] = entry.filter(row => Array.isArray(row) && pathCols.every(index => typeof row[index] !== 'string' || !row[index].trim() || allowedPath(row[index] as string)));
      continue;
    }
    const next = cleanValue(entry);
    if (next !== DROP) cleaned[key] = next;
  }
  return cleaned;
}

/** 过滤掉文件路径不在可读源码范围内的结果条目（隐藏目录 / node_modules / vendor / 敏感文件）。 */
export function sanitizeCbmResult(value: unknown): unknown {
  const cleaned = cleanValue(value);
  return cleaned === DROP ? null : cleaned;
}

function parseEnvelopeUnexpected(parsed: unknown) {
  if (parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string') {
    throw new Error(`Codebase Memory: ${(parsed as { error: string }).error}`);
  }
  return parsed;
}

async function findRepositoryProject(command: string, root: string, signal?: AbortSignal): Promise<CbmProject | undefined> {
  const stdout = await runCbm(command, ['cli', '--quiet', 'list_projects', '--format=json', '--detail=stats'], signal, LIST_TIMEOUT_MS);
  const parsed = parseEnvelopeUnexpected(parseCbmJson(stdout)) as { projects?: CbmProject[] };
  return findCbmProject(parsed.projects ?? [], root);
}

function formatResult(value: unknown) {
  return truncateText(JSON.stringify(value ?? null), OUTPUT_LIMIT, '[OUTPUT TRUNCATED: narrow the query]');
}

async function runTool(root: string, tool: string, flags: string[], signal: AbortSignal): Promise<unknown> {
  const command = await resolveCbmCommand();
  if (!command.command) throw new Error(`${command.message}；请改用 repo_list / repo_search / repo_read。`);
  const project = await findRepositoryProject(command.command, root, signal);
  if (!project) throw new Error('仓库尚未建立 Codebase Memory 索引，请先在仓库管理中点击「建立索引」；或改用 repo_list / repo_search / repo_read。');
  const stdout = await runCbm(command.command, ['cli', '--quiet', tool, '--format=json', `--project=${project.name}`, ...flags], signal, QUERY_TIMEOUT_MS);
  return sanitizeCbmResult(parseEnvelopeUnexpected(parseCbmJson(stdout)));
}

export async function searchSymbols(root: string, pattern: string, signal: AbortSignal) {
  const namePattern = pattern.trim();
  if (!namePattern || namePattern.length > 200 || /[\r\n]/.test(namePattern)) throw new Error('repo_symbols 需要单行符号名称或正则（最多 200 字符）');
  return formatResult(await runTool(root, 'search_graph', [`--name-pattern=${namePattern}`], signal));
}

export async function traceFunction(root: string, symbol: string, options: { direction?: 'inbound' | 'outbound' | 'both'; depth?: number }, signal: AbortSignal) {
  const functionName = symbol.trim();
  if (!functionName || functionName.length > 200 || /[\r\n]/.test(functionName)) throw new Error('repo_trace 需要精确的符号名称（先用 repo_symbols 查找）');
  const direction = options.direction ?? 'both';
  const depth = Math.min(5, Math.max(1, Math.trunc(options.depth ?? 2)));
  return formatResult(await runTool(root, 'trace_path', [`--function-name=${functionName}`, `--direction=${direction}`, `--depth=${depth}`], signal));
}

export async function architectureOverview(root: string, signal: AbortSignal) {
  return formatResult(await runTool(root, 'get_architecture', [], signal));
}

export async function cbmStatus(root: string, signal?: AbortSignal): Promise<CbmStatus> {
  const command = await resolveCbmCommand();
  const task = tasks.get(root);
  const base = { ...(task ? { task: { ...task } } : {}) };
  if (!command.command) return { available: false, indexed: false, ...base, message: command.message };
  try {
    const project = await findRepositoryProject(command.command, root, signal);
    return {
      available: true, source: command.source, indexed: !!project, ...base,
      ...(project?.nodes !== undefined ? { nodeCount: project.nodes } : {}),
      ...(project?.edges !== undefined ? { edgeCount: project.edges } : {}),
    };
  } catch (error) {
    return { available: true, source: command.source, indexed: false, ...base, message: errorMessage(error) };
  }
}

/** 后台建立/重建索引；任务状态保存在进程内，供状态接口轮询。 */
export async function startCbmIndex(root: string): Promise<CbmStatus> {
  const command = await resolveCbmCommand();
  if (!command.command) throw new Error(command.message);
  if (tasks.get(root)?.state !== 'running') {
    const task: CbmTaskSnapshot = { state: 'running', startedAt: new Date().toISOString() };
    tasks.set(root, task);
    void runCbm(command.command, ['cli', '--quiet', 'index_repository', `--repo-path=${root}`], undefined, INDEX_TIMEOUT_MS)
      .then(() => { task.state = 'success'; task.finishedAt = new Date().toISOString(); })
      .catch(error => { task.state = 'error'; task.finishedAt = new Date().toISOString(); task.message = errorMessage(error); });
  }
  return cbmStatus(root);
}
