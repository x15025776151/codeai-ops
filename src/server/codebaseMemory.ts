import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { CbmStatus, CbmTaskSnapshot } from '../shared/contracts.js';
import { assetBuffer, isSeaMode } from './assets.js';
import { log } from './log.js';
import { isSource, truncateText } from './repository.js';
import { codebaseMemoryDir } from './storage.js';

const exec = promisify(execFile);
const gunzipAsync = promisify(gunzip);
const BINARY = process.platform === 'win32' ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp';
const BUNDLED_KEY = `resources/codebase/${BINARY}`;
const LIST_TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 120_000;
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
  tasks.clear();
  bundledExtraction = undefined;
}

async function executable(file: string) {
  try { await access(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK); return true; }
  catch { return false; }
}

/** CBM 私有目录必须是当前用户拥有的 0700；mkdir 的 mode 不会修正已存在的目录。 */
async function ensurePrivateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  await chmod(dir, 0o700).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`无法将 Codebase Memory 目录设为 0700：${dir}（${message}）。请确认该目录归当前用户所有：chown -R $(id -u):$(id -g) ${dir}`, { cause: error });
  });
  const mode = (await stat(dir)).mode & 0o7777;
  if (mode !== 0o700) throw new Error(`Codebase Memory 目录权限应为 0700，但 ${dir} 当前为 0${mode.toString(8)}（可能受 ACL 或文件系统限制）`);
}

/** CBM daemon 要求私有目录整条祖先链都不可被组/其他用户写入；只修复当前用户拥有的祖先，sticky 共享目录（如 /tmp）豁免。 */
async function ensureSafeAncestors(dir: string) {
  if (process.platform === 'win32') return;
  const resolved = await realpath(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let current = path.dirname(resolved);
  for (;;) {
    const info = await stat(current);
    const mode = info.mode & 0o7777;
    const sharedSticky = (mode & 0o1000) !== 0;
    if ((mode & 0o022) !== 0 && !sharedSticky) {
      if (uid === undefined || info.uid !== uid) {
        throw new Error(
          `Codebase Memory 上级目录权限不安全：${current}（mode 0${mode.toString(8)}，属主 uid ${info.uid}）。` +
          `要求祖先目录不可被组/其他用户写入，请执行：chmod g-w,o-w ${current}，或将数据目录改到权限受控的位置（如当前用户 0700 目录）`,
        );
      }
      const next = mode & ~0o022;
      await chmod(current, next);
      const after = (await stat(current)).mode & 0o7777;
      if ((after & 0o022) !== 0) {
        throw new Error(`无法修复 Codebase Memory 上级目录权限：${current} 当前为 0${after.toString(8)}，期望去除组/其他写位`);
      }
      log('info', 'cbm.ancestor.mode.repaired', { path: current, from: `0${mode.toString(8)}`, to: `0${after.toString(8)}` });
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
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
    const digestPath = `${target}.sha256`;
    bundledExtraction = {
      dataDir,
      promise: (async () => {
        const compressed = await assetBuffer(`${BUNDLED_KEY}.gz`);
        if (!compressed) return undefined;
        const expectedDigest = createHash('sha256').update(compressed).digest('hex');
        try {
          const [info, recorded] = await Promise.all([stat(target), readFile(digestPath, 'utf8')]);
          if (info.isFile() && info.size > 0 && recorded.trim() === expectedDigest) return target;
        } catch { /* extract below */ }
        const content = await gunzipAsync(compressed);
        await ensurePrivateDir(path.dirname(target));
        const temp = `${target}.${randomUUID()}.tmp`;
        try {
          await writeFile(temp, content, { mode: 0o755 });
          if (process.platform !== 'win32') await chmod(temp, 0o755);
          await rename(temp, target);
          await writeFile(digestPath, `${expectedDigest}\n`, { mode: 0o600 });
        } catch (error) {
          await unlink(temp).catch(() => undefined);
          throw error;
        }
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
  await ensurePrivateDir(cacheDir);
  await ensurePrivateDir(runtimeDir);
  await ensureSafeAncestors(cacheDir);
  return { ...process.env, CBM_CACHE_DIR: cacheDir, CBM_RUNTIME_DIR: runtimeDir };
}

type CbmFailure = {
  stdout?: string; stderr?: string; message?: string;
  code?: number | string | null; signal?: string | null; killed?: boolean;
};

/** 把 execFile 失败整理成可诊断文本：超时秒数、退出码/信号、stderr 尾部行。 */
export function describeCbmFailure(failure: CbmFailure, timeoutMs: number): { timedOut: boolean; detail: string } {
  const timedOut = failure.killed === true || failure.signal === 'SIGTERM' || failure.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(failure.message ?? '');
  const lines = [failure.stderr?.trim(), failure.stdout?.trim()].filter(Boolean).join('\n')
    .split('\n').filter(line => line.trim()).slice(-12).join('\n').slice(-1200);
  const status = timedOut
    ? `超时 ${Math.round(timeoutMs / 1000)}s 后被终止${failure.signal ? `（${failure.signal}）` : ''}`
    : [failure.code !== undefined && failure.code !== null ? `exit code ${failure.code}` : '', failure.signal ? `signal ${failure.signal}` : ''].filter(Boolean).join('，');
  const body = lines || (timedOut ? '' : (failure.message ?? '').trim());
  return { timedOut, detail: [status, body].filter(Boolean).join('\n') };
}

async function runCbm(command: string, args: string[], signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  const env = await cbmEnv();
  try {
    const { stdout } = await exec(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env, ...(signal ? { signal } : {}) });
    return stdout;
  } catch (error) {
    if (signal?.aborted) throw error;
    const failure = error as CbmFailure;
    const output = [failure.stderr?.trim(), failure.stdout?.trim()].filter(Boolean).join('\n') || (failure.message ?? '').trim();
    const { timedOut, detail: base } = describeCbmFailure(failure, timeoutMs);
    let detail = base;
    if (/could not load saved runtime settings/.test(detail)) {
      detail += `\nCodebase Memory 要求 ${env.CBM_CACHE_DIR} 及其所有上级目录由当前用户或 root 拥有、不可被组/其他用户写入（无 group/other write 位）、无 allow-ACL（符号链接也会被拒绝），且该私有目录为 0700`;
    }
    if (output) log('warn', 'cbm.command.failed', { command, args, timeoutMs, timedOut, detail: output.slice(-4000) });
    throw new Error(timedOut ? `Codebase Memory 调用超时（${Math.round(timeoutMs / 1000)}s）${detail ? `：${detail}` : ''}` : `Codebase Memory 调用失败${detail ? `：${detail}` : ''}`);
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

async function runTool(root: string, tool: string, flags: string[], signal: AbortSignal): Promise<{ data: unknown; projectName: string }> {
  const command = await resolveCbmCommand();
  if (!command.command) throw new Error(`${command.message}；请改用 repo_list / repo_search / repo_read。`);
  const project = await findRepositoryProject(command.command, root, signal);
  if (!project) throw new Error('仓库尚未建立 Codebase Memory 索引，请先在仓库管理中点击「建立索引」；或改用 repo_list / repo_search / repo_read。');
  const stdout = await runCbm(command.command, ['cli', '--quiet', tool, '--format=json', `--project=${project.name}`, ...flags], signal, QUERY_TIMEOUT_MS);
  return { data: sanitizeCbmResult(parseEnvelopeUnexpected(parseCbmJson(stdout))), projectName: project.name };
}

const FILE_TREE_DEPTH = 3;
const FILE_TREE_LIMIT = 400;
const HOTSPOT_LIMIT = 20;
const ENTRY_POINT_LIMIT = 30;
const TRACE_SYMBOL_LIMIT = 60;
const TRACE_NEXT = 'For any symbol, use repo_symbols to get its file and lines, then repo_read the definition; use repo_trace with direction=inbound to find callers.';

/** 递归剥离 QN 前缀（`<项目名>.`），让符号名与模块名可直接阅读。 */
function stripProjectPrefix(value: unknown, prefix: string): unknown {
  if (typeof value === 'string') return value.startsWith(prefix) ? value.slice(prefix.length) : value;
  if (Array.isArray(value)) return value.map(item => stripProjectPrefix(item, prefix));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, stripProjectPrefix(entry, prefix)]));
  }
  return value;
}

function capTableRows(table: unknown, limit: number): boolean {
  if (!table || typeof table !== 'object') return false;
  const rows = (table as { rows?: unknown }).rows;
  if (!Array.isArray(rows) || rows.length <= limit) return false;
  (table as { rows: unknown[] }).rows = rows.slice(0, limit);
  return true;
}

/** 架构概览压缩：剥 QN 前缀、file_tree 只留前 3 层、hotspots/entry_points 截 top-N，并标注裁剪位置。 */
export function compactArchitecture(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const record = raw as Record<string, unknown>;
  const value = (typeof record.project === 'string' ? stripProjectPrefix(record, `${record.project}.`) : record) as Record<string, unknown>;
  delete value.aspects_hint;
  const truncated: string[] = [];
  const tree = value.file_tree as { rows?: unknown } | undefined;
  if (tree && Array.isArray(tree.rows)) {
    const shallow = tree.rows.filter(row => Array.isArray(row) && typeof row[0] === 'string' && row[0].split('/').length <= FILE_TREE_DEPTH);
    if (shallow.length !== tree.rows.length) truncated.push(`file_tree depth<=${FILE_TREE_DEPTH}`);
    if (shallow.length > FILE_TREE_LIMIT) truncated.push(`file_tree rows<=${FILE_TREE_LIMIT}`);
    tree.rows = shallow.slice(0, FILE_TREE_LIMIT);
  }
  if (capTableRows(value.hotspots, HOTSPOT_LIMIT)) truncated.push(`hotspots<=${HOTSPOT_LIMIT}`);
  if (capTableRows(value.entry_points, ENTRY_POINT_LIMIT)) truncated.push(`entry_points<=${ENTRY_POINT_LIMIT}`);
  if (truncated.length) value.truncated_note = `Truncated: ${truncated.join(', ')}. Narrow with repo_architecture argument=<dir prefix> and a specific aspect, or use repo_search.`;
  return value;
}

/** 把 callees/callers 的 groups（或平铺 rows）折叠成按模块分组的 symbol 列表。 */
function traceModules(side: unknown, prefix: string): Array<{ module: string; symbols: string[] }> | undefined {
  if (!side || typeof side !== 'object') return undefined;
  const record = side as { groups?: unknown; rows?: unknown };
  const byModule = new Map<string, string[]>();
  const add = (module: string, name: unknown) => {
    if (typeof name !== 'string') return;
    const key = module.startsWith(prefix) ? module.slice(prefix.length) : module;
    const list = byModule.get(key) ?? [];
    list.push(name);
    byModule.set(key, list);
  };
  if (Array.isArray(record.groups)) {
    for (const group of record.groups) {
      if (!group || typeof group !== 'object') continue;
      const qnPrefix = typeof (group as { qn_prefix?: unknown }).qn_prefix === 'string' ? (group as { qn_prefix: string }).qn_prefix : '';
      const rows = (group as { rows?: unknown }).rows;
      for (const row of Array.isArray(rows) ? rows : []) if (Array.isArray(row)) add(qnPrefix, row[0]);
    }
  } else if (Array.isArray(record.rows)) {
    for (const row of record.rows) if (Array.isArray(row)) add('', row[0]);
  }
  return [...byModule.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([module, symbols]) => ({ module: module || '(root)', symbols }));
}

/** trace 摘要：按模块分组的 top-N symbol 列表 + 下一步指引，替代原始 QN dump。 */
export function formatTraceSummary(raw: unknown, projectPrefix: string): string {
  if (!raw || typeof raw !== 'object') return JSON.stringify(raw ?? null);
  const record = raw as Record<string, unknown>;
  const result: Record<string, unknown> = {
    function: record.function, direction: record.direction,
    ...(record.self_recursive !== undefined ? { self_recursive: record.self_recursive } : {}),
    ...(record.recursive !== undefined ? { recursive: record.recursive } : {}),
  };
  let omitted = 0;
  for (const side of ['callees', 'callers'] as const) {
    const modules = traceModules(record[side], projectPrefix);
    if (!modules) continue;
    let left = TRACE_SYMBOL_LIMIT;
    const capped: typeof modules = [];
    for (const group of modules) {
      if (left <= 0) { omitted += group.symbols.length; continue; }
      const symbols = group.symbols.slice(0, left);
      omitted += group.symbols.length - symbols.length;
      left -= symbols.length;
      capped.push({ module: group.module, symbols });
    }
    result[side] = capped;
    result[side === 'callees' ? 'callees_total' : 'callers_total'] = record[side === 'callees' ? 'callees_total' : 'callers_total'];
  }
  if (omitted) {
    result.omitted = omitted;
    result.note = `omitted ${omitted} symbols; narrow direction or depth, or use repo_symbols to list candidates, then repo_trace on the exact name`;
  }
  result.next = TRACE_NEXT;
  return JSON.stringify(result);
}

export async function searchSymbols(root: string, pattern: string, signal: AbortSignal) {
  const namePattern = pattern.trim();
  if (!namePattern || namePattern.length > 200 || /[\r\n]/.test(namePattern)) throw new Error('repo_symbols 需要单行符号名称或正则（最多 200 字符）');
  return formatResult((await runTool(root, 'search_graph', [`--name-pattern=${namePattern}`], signal)).data);
}

export async function traceFunction(root: string, symbol: string, options: { direction?: 'inbound' | 'outbound' | 'both'; depth?: number }, signal: AbortSignal) {
  const functionName = symbol.trim();
  if (!functionName || functionName.length > 200 || /[\r\n]/.test(functionName)) throw new Error('repo_trace 需要精确的符号名称（先用 repo_symbols 查找）');
  const direction = options.direction ?? 'both';
  const depth = Math.min(5, Math.max(1, Math.trunc(options.depth ?? 2)));
  const { data, projectName } = await runTool(root, 'trace_path', [`--function-name=${functionName}`, `--direction=${direction}`, `--depth=${depth}`], signal);
  return truncateText(formatTraceSummary(data, `${projectName}.`), OUTPUT_LIMIT, '[OUTPUT TRUNCATED: narrow the query]');
}

/** repo_architecture 的目录前缀参数：仓库内相对路径，拒绝 .. / 绝对路径 / 反斜杠。 */
function architecturePath(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!value) return undefined;
  if (value.startsWith('/') || value.includes('\\') || value.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('repo_architecture 的 argument 必须是仓库内相对目录前缀，如 server/src/websocket');
  }
  return value;
}

export async function architectureOverview(root: string, signal: AbortSignal, options: { aspect?: string; path?: string } = {}) {
  const flags: string[] = [];
  if (options.aspect && options.aspect !== 'overview') flags.push(`--aspects=${options.aspect}`);
  const dir = architecturePath(options.path);
  if (dir) flags.push(`--path=${dir}`);
  const { data } = await runTool(root, 'get_architecture', flags, signal);
  return formatResult(compactArchitecture(data));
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
