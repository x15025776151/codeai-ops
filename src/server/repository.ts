import type { Dirent } from 'node:fs';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { currentRunScope } from './runScope.js';

const exec = promisify(execFile);

type GitFailure = Error & { code?: number | string; stdout?: string };

/** 把 git 子进程错误归一化为可读错误：缺失命令 / stderr 首行 / 其余保留原样（保留 code、stdout 供 grep 退出码 1 与 maxBuffer 判断）。 */
function gitFailure(error: unknown): Error {
  const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; code?: number | string };
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return error instanceof Error ? error : new Error(String(error));
  if (failure.code === 'ENOENT') return new Error('未找到 git 命令，请先安装 git 并确保在 PATH 中可用');
  const stderrLines = typeof failure.stderr === 'string' ? failure.stderr.split('\n').map(line => line.trim()).filter(Boolean) : [];
  const stderr = stderrLines.find(line => /^(?:fatal|error):/i.test(line)) ?? stderrLines[0];
  if (!stderr) return error instanceof Error ? error : new Error(String(error));
  const wrapped = new Error(stderr) as GitFailure;
  wrapped.code = failure.code;
  wrapped.stdout = failure.stdout;
  return wrapped;
}

let versionProbe: Promise<{ major: number; minor: number }> | undefined;
function gitVersion() {
  versionProbe ??= exec('git', ['--version'], { timeout: 5000, windowsHide: true }).then(
    ({ stdout }) => {
      const match = /git version (\d+)\.(\d+)/.exec(stdout);
      if (!match) throw new Error(`无法识别 git 版本: ${stdout.trim()}`);
      return { major: Number(match[1]), minor: Number(match[2]) };
    },
    error => { versionProbe = undefined; throw error; },
  );
  return versionProbe;
}

/** 当前 git 是否满足最低版本；缺失或无法识别时抛出 gitFailure 归一化后的错误。 */
export async function gitAtLeast(major: number, minor: number) {
  let version: { major: number; minor: number };
  try { version = await gitVersion(); } catch (error) { throw gitFailure(error); }
  return version.major > major || (version.major === major && version.minor >= minor);
}

async function git(root: string, args: string[], signal?: AbortSignal, options: { timeout?: number; maxBuffer?: number } = {}) {
  let version: { major: number; minor: number };
  try { version = await gitVersion(); } catch (error) { throw gitFailure(error); }
  // --no-optional-locks 需 git 2.15+；用 cwd 替代 -C（-C 需 git 1.8.5+），兼容 CentOS 7 自带的 git 1.8.3。
  const flags = version.major > 2 || (version.major === 2 && version.minor >= 15) ? ['--no-optional-locks'] : [];
  try {
    const { stdout } = await exec('git', [...flags, ...args], { cwd: root, timeout: options.timeout ?? 5000, maxBuffer: options.maxBuffer ?? 1024 * 1024, signal, windowsHide: true });
    return stdout;
  } catch (error) {
    throw gitFailure(error);
  }
}

export async function repoRoot(input: string) {
  if (!path.isAbsolute(input)) throw new Error('请选择本机 Git 仓库的绝对路径');
  let canonical: string;
  try { canonical = await realpath(input); } catch { throw new Error(`目录不存在或无法访问: ${input}`); }
  const top = (await git(canonical, ['rev-parse', '--show-toplevel'])).trimEnd();
  try { return await realpath(top); } catch { throw new Error(`无法解析仓库根目录: ${top}`); }
}
export async function repoHead(root: string, signal?: AbortSignal) {
  return (await git(root, ['rev-parse', 'HEAD'], signal)).trim();
}
export const runGit = git;
export async function resolveCommit(root: string, commit: string, signal?: AbortSignal) {
  if (!/^[0-9a-fA-F]{7,40}$/.test(commit)) throw new Error('生产 commit 必须是 7–40 位十六进制 SHA');
  try {
    return (await git(root, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], signal)).trim();
  } catch {
    throw new Error(`生产 commit ${commit} 不存在于本地仓库历史中（如为远端提交请先 git fetch）`);
  }
}
export async function resolveRepositoryCommits(root: string, commits: Record<string, string> | undefined, signal?: AbortSignal) {
  if (!commits) return undefined;
  const resolved: Record<string, string> = {};
  for (const [environment, commit] of Object.entries(commits)) {
    if (!commit) continue;
    try { resolved[environment] = await resolveCommit(root, commit, signal); }
    catch (error) { throw new Error(`资源组「${environment}」的${error instanceof Error ? error.message : String(error)}`); }
  }
  return Object.keys(resolved).length ? resolved : undefined;
}
const SOURCE_EXTENSIONS = new Set([
  // JavaScript / TypeScript / Web
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts',
  'vue', 'svelte', 'astro', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'styl',
  // JVM / Backend / Systems / Scripting
  'java', 'kt', 'kts', 'scala', 'sc', 'groovy', 'gvy', 'clj', 'cljs', 'cljc', 'edn', 'sbt', 'gradle',
  'go', 'mod', 'rs', 'py', 'pyi', 'pyx', 'rb', 'rake', 'php', 'phtml', 'cs', 'csx', 'fs', 'fsx', 'vb', 'razor', 'cshtml',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'm', 'mm', 'swift', 'dart', 'ex', 'exs', 'erl', 'hrl', 'pl', 'pm', 'r', 'zig',
  'lua', 'sh', 'bash', 'zsh', 'ksh', 'fish', 'bat', 'cmd', 'ps1', 'psm1', 'awk', 'sed',
  // Config / Infra / Build / Systemd
  'xml', 'yml', 'yaml', 'toml', 'json', 'jsonc', 'json5', 'hocon',
  'properties', 'conf', 'cfg', 'ini', 'cnf', 'nginx', 'vcl', 'haproxy', 'rules',
  'service', 'socket', 'timer', 'mount', 'target',
  'tf', 'hcl', 'nomad', 'cue', 'nix',
  'csproj', 'fsproj', 'vbproj', 'sln', 'props', 'targets', 'mk', 'cmake', 'bzl', 'bazel', 'star', 'dockerfile', 'gemspec', 'podspec', 'pom', 'plist', 'factories', 'imports',
  // Data / Schema / IDL / Templates / Docs
  'sql', 'cql', 'hql', 'cypher', 'prisma',
  'proto', 'thrift', 'graphql', 'gql', 'graphqls', 'avsc', 'avdl', 'fbs', 'xsd', 'wsdl', 'xsl', 'xslt', 'rego', 'jq',
  'ftl', 'vm', 'jsp', 'jspx', 'ejs', 'hbs', 'mustache', 'tmpl', 'tpl', 'gotmpl', 'j2', 'jinja', 'jinja2', 'erb', 'twig', 'njk', 'pug',
  'md', 'mdx', 'txt', 'rst', 'adoc', 'asciidoc',
]);
const SPECIAL_SOURCE_NAME = /^(?:(?:Dockerfile|Containerfile|Makefile|Jenkinsfile)(?:\.[a-z0-9_-]+)?|GNUmakefile|Vagrantfile|Procfile|Caddyfile|Gemfile|Rakefile|Justfile|Brewfile|Tiltfile|Earthfile|BUILD|WORKSPACE|CODEOWNERS)$/i;
const sensitive = /(?:^|\/)(?:\.[^/]+|node_modules|vendor)(?:\/|$)|(?:secret|credential|passwd|private.?key|lock\.json)/i;
const SECRET_PART = /(?:password|passwd|secret|credential|private.?key|\.env)/i;
function isAllowedSourcePath(file: string): boolean {
  const base = file.slice(file.lastIndexOf('/') + 1);
  if (SPECIAL_SOURCE_NAME.test(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return SOURCE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}
/** 返回路径不可读的原因；可读时返回 undefined。 */
export function sourceIssue(file: string): string | undefined {
  if (file.includes('\\')) return '路径不能包含反斜杠';
  if (file.startsWith('/') || /^[a-zA-Z]:/.test(file)) return '必须是仓库根目录下的相对路径';
  if (file.split('/').some(part => part === '..' || part === '' || part === '.')) return '不能包含 .. 或空路径段';
  if (!isAllowedSourcePath(file)) return '文件扩展名不在可读取源码白名单内';
  if (sensitive.test(file) || file.split('/').some(part => SECRET_PART.test(part))) return '命中敏感路径规则';
  return undefined;
}
export function isSource(file: string) {
  return sourceIssue(file) === undefined;
}
const SOURCE_LIMIT = 32 * 1024;
const SCAN_LIMIT = 4 * 1024 * 1024;
const DIFF_LIMIT = 32 * 1024;
const SEARCH_LIMIT = 16 * 1024;
const LIST_LIMIT = 300;
const LIST_DEPTH_MAX = 3;
const LIST_TOTAL_LIMIT = 1200;
const LAYOUT_LIMIT = 40;
const FILES_LIMIT = 200;
/** 解析 repo_read 参数：`path`、`path:start-end` 或 `path:start:end`（start 起、end 止，均为 1 起始行号）。 */
export function parseSourceArgument(argument: string) {
  const match = /^([^:]+):(\d+)(?:[-:](\d+))?$/.exec(argument);
  if (!match) return { relative: argument };
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  if (!Number.isSafeInteger(start) || start < 1 || end < start) throw new Error('行区间必须形如 path:start-end 或 path:start:end（从 1 起、end ≥ start）');
  return { relative: match[1], range: { start, end } };
}
export function truncateText(text: string, maxBytes = SOURCE_LIMIT, notice = '[OUTPUT TRUNCATED]') {
  const buffer = Buffer.from(text);
  const budget = Math.max(0, maxBytes - Buffer.byteLength(`\n${notice}`));
  return buffer.length <= maxBytes ? text : `${buffer.subarray(0, budget).toString('utf8')}\n${notice}`;
}
function pathIssue(relative: string) {
  if (relative.includes('\\')) return '路径不能包含反斜杠';
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative)) return '必须是仓库根目录下的相对路径';
  if (relative.split('/').some(part => part === '..' || part === '' || part === '.' || SECRET_PART.test(part))) return '不能包含 .. 或命中敏感规则';
  return undefined;
}
/** 归一化仓库路径参数：去掉开头的 "./" 与末尾的 "/"，单独的 "." 视为仓库根（空串）。 */
export function normalizeRepoArgument(raw: string) {
  const trimmed = raw.trim().replace(/\/+$/, '').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return trimmed === '.' ? '' : trimmed;
}
function directoryIssue(relative: string) {
  const issue = pathIssue(relative);
  if (issue) return issue;
  if (relative.split('/').some(part => part.startsWith('.') || part === 'node_modules' || part === 'vendor')) return '不能访问隐藏目录、node_modules 或 vendor';
  return undefined;
}
let rgProbe: Promise<boolean> | undefined;
function hasRipgrep(): Promise<boolean> {
  if (process.env.CODEAI_OPS_DISABLE_RG === '1') return Promise.resolve(false);
  rgProbe ??= exec('rg', ['--version'], { timeout: 3000, windowsHide: true }).then(() => true, () => false);
  return rgProbe;
}

/** 列出仓库内所有可读源码相对路径；在单轮诊断作用域内按仓库根复用，避免重复 fork git。 */
async function readableRepoFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  const load = async (loadSignal?: AbortSignal) => {
    const listed = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], loadSignal, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    return listed.split('\0').filter(file => Boolean(file) && isSource(file));
  };
  const scope = currentRunScope();
  if (!scope) return load(signal);
  signal?.throwIfAborted();
  return scope.getReadableFiles(root, () => load(scope.signal));
}

async function nearbyPaths(root: string, relative: string) {
  const files = await readableRepoFiles(root);
  const target = relative.toLowerCase();
  const base = target.split('/').pop() ?? target;
  return files
    .filter(file => { const lower = file.toLowerCase(); return lower === target || lower.endsWith(`/${target}`) || lower.endsWith(`/${base}`); })
    .sort((a, b) => a.length - b.length)
    .slice(0, 5);
}
async function resolveSource(root: string, relative: string) {
  const issue = sourceIssue(relative);
  if (issue) throw new Error(`路径不在可读取的源码范围内: ${relative}（${issue}）`);
  const canonicalRoot = await realpath(root);
  const candidate = path.join(canonicalRoot, relative);
  let resolved: string;
  try { resolved = await realpath(candidate); }
  catch {
    const nearby = await nearbyPaths(canonicalRoot, relative).catch(() => []);
    throw new Error(`文件不存在: ${relative}${nearby.length ? `；相近路径: ${nearby.join(', ')}` : ''}`);
  }
  const local = path.relative(canonicalRoot, resolved);
  if (local.split(path.sep).join('/') !== relative) throw new Error('文件不在仓库读取范围内');
  const info = await lstat(resolved);
  if (info.isDirectory()) throw new Error(`路径是目录，不是文件: ${relative}（请用 repo_list 查看目录内容）`);
  if (!info.isFile()) throw new Error('文件不在仓库读取范围内');
  return resolved;
}
async function readBounded(resolved: string, maxBytes: number) {
  const file = await open(resolved, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return truncateText(buffer.subarray(0, bytesRead).toString('utf8'), maxBytes);
  } finally { await file.close(); }
}
async function readLines(resolved: string, range: { start: number; end: number }) {
  const file = await open(resolved, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder();
    const lines: string[] = [];
    let position = 0;
    let lineNo = 1;
    let carry = '';
    let eof = false;
    const collect = (text: string) => {
      const parts = (carry + text).split('\n');
      carry = parts.pop() ?? '';
      for (const line of parts) {
        if (lineNo >= range.start && lineNo <= range.end) lines.push(line);
        lineNo++;
        if (lineNo > range.end) return true;
      }
      return false;
    };
    let done = false;
    while (!done && position < SCAN_LIMIT) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) { eof = true; break; }
      position += bytesRead;
      done = collect(decoder.decode(chunk.subarray(0, bytesRead), { stream: true }));
    }
    if (!done && eof) {
      carry += decoder.decode();
      if (carry && lineNo >= range.start && lineNo <= range.end) lines.push(carry);
    }
    if (!lines.length) throw new Error(`行区间超出文件范围: ${range.start}-${range.end}`);
    return truncateText(lines.join('\n'));
  } finally { await file.close(); }
}
export async function readSource(root: string, argument: string, _signal: AbortSignal) {
  const parsed = parseSourceArgument(argument);
  const relative = normalizeRepoArgument(parsed.relative);
  const range = parsed.range;
  const resolved = await resolveSource(root, relative);
  if (range) return `${relative} (lines ${range.start}-${range.end})\n${await readLines(resolved, range)}`;
  return `${relative}\n${await readBounded(resolved, SOURCE_LIMIT)}`;
}
/** 过滤 git diff / git show patch 输出中的非白名单/敏感文件分块，避免 .env 或密钥文件经 diff 泄漏。 */
function filterGitPatch(raw: string): string {
  const marker = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const matches = [...raw.matchAll(marker)];
  if (!matches.length) return raw;
  const prefix = raw.slice(0, matches[0].index);
  const chunks: string[] = [];
  if (prefix) chunks.push(prefix);
  for (let index = 0; index < matches.length; index++) {
    const start = matches[index].index!;
    const end = index + 1 < matches.length ? matches[index + 1].index! : raw.length;
    const fileA = matches[index][1];
    const fileB = matches[index][2];
    if (isSource(fileA) && isSource(fileB)) {
      chunks.push(raw.slice(start, end));
    } else {
      chunks.push(`diff --git a/${fileA} b/${fileB}\n[redacted non-source or sensitive file]\n`);
    }
  }
  return chunks.join('');
}

export async function diffSource(root: string, productionCommit: string, signal: AbortSignal, pathFilter?: string) {
  if (!/^[0-9a-fA-F]{7,40}$/.test(productionCommit)) throw new Error('生产 commit 必须是 7–40 位十六进制 SHA');
  const filter = normalizeRepoArgument(pathFilter ?? '') || undefined;
  if (filter) {
    const issue = directoryIssue(filter);
    if (issue) throw new Error(`diff 路径不在可读取的仓库源码范围内: ${filter}（${issue}）`);
  }
  try { await git(root, ['rev-parse', '--verify', '--quiet', `${productionCommit}^{commit}`], signal); }
  catch { throw new Error(`生产 commit ${productionCommit} 不存在于仓库历史中`); }
  const pathArgs = filter ? ['--', filter] : [];
  const options = { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 };
  const stat = (await git(root, ['diff', '--no-color', '--stat', productionCommit, 'HEAD', ...pathArgs], signal, options)).trim();
  if (!stat) return '生产 commit 与 HEAD 之间没有差异';
  const diff = await git(root, ['diff', '--no-color', productionCommit, 'HEAD', ...pathArgs], signal, options).catch(error => {
    if (/maxBuffer/i.test(error instanceof Error ? error.message : String(error))) return '[DIFF TRUNCATED: output too large, use a path filter]';
    throw error;
  });
  return truncateText(`${stat}\n\n${filterGitPatch(diff)}`, DIFF_LIMIT);
}
/** 获取被 .gitignore 忽略的目录/文件路径集合（兼容 git 1.8.3.1）；非 Git 目录时降级为空集合，单轮诊断内复用。 */
async function gitIgnoredPaths(root: string, signal: AbortSignal): Promise<Set<string>> {
  const load = async (loadSignal: AbortSignal) => {
    try {
      const out = await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], loadSignal, { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
      return new Set(out.split('\0').filter(Boolean));
    } catch {
      loadSignal.throwIfAborted();
      return new Set<string>();
    }
  };
  const scope = currentRunScope();
  if (!scope) return load(signal);
  signal.throwIfAborted();
  return scope.getIgnoredPaths(root, () => load(scope.signal));
}

function isGitIgnored(relativePath: string, isDir: boolean, ignored: Set<string>): boolean {
  if (!ignored.size) return false;
  if (isDir ? ignored.has(`${relativePath}/`) : ignored.has(relativePath)) return true;
  let cursor = relativePath.indexOf('/');
  while (cursor !== -1) {
    if (ignored.has(`${relativePath.slice(0, cursor)}/`)) return true;
    cursor = relativePath.indexOf('/', cursor + 1);
  }
  return false;
}

function visibleEntries(entries: Dirent[], dirRel: string, ignored: Set<string>) {
  // 目录列举的可见性规则：跳过符号链接、隐藏项、依赖与 vendor、敏感名、.gitignore 忽略项与不可读非源码文件；目录排在文件前。
  return entries
    .filter(entry => {
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'vendor' || SECRET_PART.test(entry.name)) return false;
      const isDir = entry.isDirectory();
      if (!isDir && !entry.isFile()) return false;
      const relPath = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (isGitIgnored(relPath, isDir, ignored)) return false;
      if (!isDir && !isSource(relPath)) return false;
      return true;
    })
    .sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name));
}

type ListTreeNode = { name: string; type: 'dir' | 'file'; children?: ListTreeNode[]; truncated?: boolean };

/** 递归展开目录树：每层 capped at LIST_LIMIT，全局节点预算在 budget.left 里扣减。 */
async function listTree(resolved: string, dirRel: string, depth: number, budget: { left: number }, ignored: Set<string>): Promise<{ entries: ListTreeNode[]; truncated: boolean }> {
  const visible = visibleEntries(await readdir(resolved, { withFileTypes: true }), dirRel, ignored);
  let truncated = visible.length > LIST_LIMIT;
  const nodes: ListTreeNode[] = [];
  for (const entry of visible.slice(0, LIST_LIMIT)) {
    if (budget.left <= 0) { truncated = true; break; }
    budget.left--;
    const isDir = entry.isDirectory();
    if (isDir && depth > 1) {
      const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      const children = await listTree(path.join(resolved, entry.name), childRel, depth - 1, budget, ignored);
      nodes.push({ name: `${entry.name}/`, type: 'dir', children: children.entries, ...(children.truncated ? { truncated: true } : {}) });
    } else {
      nodes.push({ name: isDir ? `${entry.name}/` : entry.name, type: isDir ? 'dir' : 'file' });
    }
  }
  return { entries: nodes, truncated };
}

export async function listSource(root: string, argument: string, signal: AbortSignal, options: { depth?: number } = {}): Promise<string> {
  signal.throwIfAborted();
  const relative = normalizeRepoArgument(argument);
  if (relative) {
    const issue = directoryIssue(relative);
    if (issue) throw new Error(`目录路径不可读取: ${relative}（${issue}）；请传相对仓库根目录的路径（如 src/server），省略参数即可列出仓库根目录`);
  }
  const canonicalRoot = await realpath(root);
  let resolved: string;
  try { resolved = await realpath(relative ? path.join(canonicalRoot, relative) : canonicalRoot); }
  catch { throw new Error(`目录不存在: ${relative || '.'}`); }
  if (path.relative(canonicalRoot, resolved).split(path.sep).join('/') !== relative) throw new Error('目录不在仓库读取范围内');
  if (!(await lstat(resolved)).isDirectory()) throw new Error(`不是目录: ${relative}`);
  const depth = Math.min(LIST_DEPTH_MAX, Math.max(1, Math.trunc(options.depth ?? 1)));
  const ignored = await gitIgnoredPaths(canonicalRoot, signal);
  if (depth === 1) {
    const visible = visibleEntries(await readdir(resolved, { withFileTypes: true }), relative, ignored);
    const names = visible.map(entry => entry.isDirectory() ? `${entry.name}/` : entry.name);
    return JSON.stringify({ path: relative || '.', total: names.length, truncated: names.length > LIST_LIMIT, entries: names.slice(0, LIST_LIMIT) });
  }
  const tree = await listTree(resolved, relative, depth, { left: LIST_TOTAL_LIMIT }, ignored);
  return JSON.stringify({
    path: relative || '.', depth, total: tree.entries.length, truncated: tree.truncated, entries: tree.entries,
    ...(tree.truncated ? { note: 'Output truncated; use listDepth 1 on a subdirectory or repo_search to narrow.' } : {}),
  });
}

/** inventory 的仓库布局摘要：根目录顶层条目（过滤规则与 repo_list 一致），超过 40 项截断。 */
export async function repoLayout(root: string, signal: AbortSignal): Promise<{ top: string[]; truncated: boolean }> {
  const listing = JSON.parse(await listSource(root, '', signal)) as { entries?: unknown };
  const names = Array.isArray(listing.entries) ? listing.entries.filter((item): item is string => typeof item === 'string') : [];
  return { top: names.slice(0, LAYOUT_LIMIT), truncated: names.length > LAYOUT_LIMIT };
}
function globToRegExp(glob: string, caseInsensitive = false) {
  const normalized = glob.replace(/^\.?\//, '').replace(/\/+$/, '');
  let out = '';
  for (let index = 0; index < normalized.length; index++) {
    const ch = normalized[index];
    if (ch === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') { out += '(?:.*/)?'; index += 2; }
        else { out += '.*'; index += 1; }
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}(?:/.*)?$`, caseInsensitive ? 'i' : '');
}
function compilePathGlob(glob: string, caseInsensitive = false): (file: string) => boolean {
  const pattern = glob.replace(/^\.?\//, '').replace(/\/+$/, '');
  const direct = globToRegExp(pattern, caseInsensitive);
  const nested = !pattern.includes('/') ? globToRegExp(`**/${pattern}`, caseInsensitive) : undefined;
  return file => direct.test(file) || (nested ? nested.test(file) : false);
}
function matchesPathGlob(glob: string, file: string) {
  return compilePathGlob(glob)(file);
}
/** 基于 git ls-files 按文件名/路径 glob 毫秒级定位可读源码文件（大小写不敏感，最多返回 200 条）。 */
export async function findFiles(root: string, pattern: string, signal: AbortSignal): Promise<string> {
  if (pattern.length > 300 || /[\r\n]/.test(pattern)) throw new Error('文件名匹配模式必须为单行且不超过 300 字符');
  const glob = normalizeRepoArgument(pattern);
  if (glob) {
    const issue = directoryIssue(glob);
    if (issue) throw new Error(`文件名匹配模式不可读取: ${glob}（${issue}）`);
  }
  const readable = await readableRepoFiles(root, signal);
  const matcher = glob ? compilePathGlob(glob, true) : undefined;
  const matched = (matcher ? readable.filter(matcher) : readable).sort((a, b) => a.localeCompare(b));
  const truncated = matched.length > FILES_LIMIT;
  return JSON.stringify({
    pattern: glob || '*',
    total: matched.length,
    truncated,
    files: matched.slice(0, FILES_LIMIT),
    ...(matched.length === 0 ? { scanned: readable.length, note: 'No matching files; try a broader glob like "*keyword*".' } : {}),
    ...(truncated ? { note: `Showing first ${FILES_LIMIT} of ${matched.length} files; narrow the glob pattern.` } : {}),
  });
}
/** git < 1.8.4 没有 grep --untracked：用 ls-files 列出未跟踪源码文件后在 JS 中匹配，输出与 git grep 相同的 file:line:text / file-line-text 格式。 */
async function grepUntracked(root: string, pattern: string, options: { regex?: boolean; contextLines: number; pathGlob?: string }, signal: AbortSignal) {
  let matcher: (line: string) => boolean;
  if (options.regex) {
    let compiled: RegExp;
    try { compiled = new RegExp(pattern, 'i'); } catch { throw new Error(`Invalid search pattern or path filter: ${pattern}`); }
    matcher = line => compiled.test(line);
  } else {
    const needle = pattern.toLowerCase();
    matcher = line => line.toLowerCase().includes(needle);
  }
  const canonicalRoot = await realpath(root);
  const listed = await git(root, ['ls-files', '-z', '--others', '--exclude-standard'], signal);
  const files = listed.split('\0').filter(file => isSource(file) && (!options.pathGlob || matchesPathGlob(options.pathGlob, file)));
  const out: string[] = [];
  let total = 0;
  for (const file of files) {
    signal.throwIfAborted();
    const candidate = path.join(canonicalRoot, file);
    const linkInfo = await lstat(candidate).catch(() => undefined);
    if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isFile() || linkInfo.size > SCAN_LIMIT) continue;
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved || path.relative(canonicalRoot, resolved).split(path.sep).join('/') !== file) continue;
    const buffer = await readFile(resolved).catch(() => undefined);
    if (!buffer || buffer.includes(0)) continue;
    const lines = buffer.toString('utf8').split(/\r?\n/);
    const matched = new Set<number>();
    lines.forEach((line, index) => { if (matcher(line)) matched.add(index); });
    if (!matched.size) continue;
    const emit = new Set<number>();
    for (const index of matched) {
      for (let cursor = Math.max(0, index - options.contextLines); cursor <= Math.min(lines.length - 1, index + options.contextLines); cursor++) emit.add(cursor);
    }
    for (const index of [...emit].sort((a, b) => a - b)) {
      const separator = matched.has(index) ? ':' : '-';
      const entry = `${file}${separator}${index + 1}${separator}${lines[index]}`;
      out.push(entry);
      total += entry.length;
      if (total > 2 * 1024 * 1024) return out.join('\n');
    }
  }
  return out.join('\n');
}
async function grepOutput(root: string, args: string[], signal: AbortSignal, options: { timeout?: number; maxBuffer?: number }) {
  try { return await git(root, args, signal, options); }
  catch (error) {
    const failure = error as { code?: number; stdout?: string };
    if (failure.code === 1) return failure.stdout ?? '';
    throw error;
  }
}
async function rgSearch(root: string, pattern: string, options: { pathGlob?: string; regex?: boolean; contextLines: number }, signal: AbortSignal): Promise<string> {
  const args = [
    '--no-heading', '--with-filename', '--line-number', '--color=never',
    '--ignore-case', '--no-messages', '--max-filesize', '4M',
    '--glob', '!.*', '--glob', '!**/.*/**', '--glob', '!**/node_modules/**', '--glob', '!**/vendor/**',
  ];
  if (options.pathGlob) {
    args.push('--glob', options.pathGlob);
    if (!options.pathGlob.includes('*') && !options.pathGlob.includes('?')) {
      args.push('--glob', `${options.pathGlob}/**`);
    }
  }
  if (!options.regex) args.push('-F');
  if (options.contextLines > 0) args.push('-C', String(options.contextLines));
  args.push('-e', pattern, '--', '.');
  try {
    const { stdout } = await exec('rg', args, { cwd: root, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, signal, windowsHide: true });
    return stdout;
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    if (failure.code === 1) return failure.stdout ?? '';
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    const detail = typeof failure.stderr === 'string' ? failure.stderr.split('\n').map(line => line.trim()).find(Boolean) : undefined;
    throw new Error(detail || (error instanceof Error ? error.message : String(error)));
  }
}

export async function searchSource(root: string, pattern: string, signal: AbortSignal, options: { pathGlob?: string; regex?: boolean; contextLines?: number } = {}): Promise<string> {
  if (!pattern.trim() || pattern.length > 200 || /[\r\n]/.test(pattern)) throw new Error('请输入单行搜索词');
  const pathGlob = normalizeRepoArgument(options.pathGlob ?? '') || undefined;
  if (pathGlob) {
    const issue = directoryIssue(pathGlob);
    if (issue) throw new Error(`路径过滤不可读取: ${pathGlob}（${issue}）`);
  }
  const contextLines = Math.min(3, Math.max(0, Math.trunc(options.contextLines ?? 0)));
  const useRg = await hasRipgrep();
  let output: string;
  let filterByGlob = false;
  if (useRg) {
    filterByGlob = Boolean(pathGlob);
    try {
      output = await rgSearch(root, pattern, { pathGlob, regex: options.regex, contextLines }, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/maxBuffer/i.test(message)) return '[OUTPUT TRUNCATED: too many matches, narrow the pattern or set pathGlob]';
      const detail = message.split('\n').map(line => line.trim()).find(Boolean) ?? message;
      throw new Error(`Invalid search pattern or path filter: ${detail.slice(0, 300)}`);
    }
  } else {
    const modernPaths = await gitAtLeast(1, 9);
    filterByGlob = !modernPaths && Boolean(pathGlob);
    const args = ['grep', '--no-color', '-n', '-I', '-i'];
    if (modernPaths) args.push('--untracked');
    args.push('--full-name', options.regex ? '-E' : '-F');
    if (contextLines > 0) args.push('-C', String(contextLines));
    args.push('-e', pattern, '--');
    if (modernPaths) {
      if (pathGlob) args.push(`:(glob)${pathGlob}`);
      args.push(':(exclude,glob).*', ':(exclude,glob)**/.*/**', ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/vendor/**');
    }
    try {
      output = await grepOutput(root, args, signal, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
      if (!modernPaths) {
        const untracked = await grepUntracked(root, pattern, { regex: options.regex, contextLines, pathGlob }, signal);
        if (untracked) output = output ? `${output}\n${untracked}` : untracked;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/maxBuffer/i.test(message)) return '[OUTPUT TRUNCATED: too many matches, narrow the pattern or set pathGlob]';
      const detail = message.split('\n').map(line => line.trim()).find(Boolean) ?? message;
      throw new Error(`Invalid search pattern or path filter: ${detail.slice(0, 300)}`);
    }
  }
  const lines = output.split('\n')
    .map(line => (useRg ? line.replace(/^\.\//, '') : line))
    .filter(line => {
      const match = /^(.*?)([:-])\d+\2/.exec(line);
      if (!match) return false;
      if (filterByGlob && pathGlob && !matchesPathGlob(pathGlob, match[1])) return false;
      return isSource(match[1]);
    });
  if (!lines.length) {
    const readable = (await readableRepoFiles(root, signal)).length;
    return `No matches for "${pattern}" in ${readable} readable source files.`;
  }
  return truncateText(lines.join('\n'), SEARCH_LIMIT, '[OUTPUT TRUNCATED: narrow the pattern or set pathGlob]');
}
export async function logSource(root: string, argument: string, signal: AbortSignal): Promise<string> {
  const relative = normalizeRepoArgument(argument);
  if (relative) {
    const issue = pathIssue(relative);
    if (issue) throw new Error(`路径过滤不可读取: ${relative}（${issue}）`);
  }
  const args = ['log', '--no-color', '--date=short', '--format=%h %ad %an %s', '-n', '20'];
  if (relative) args.push('--', relative);
  const output = (await git(root, args, signal, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })).trim();
  if (!output) return `No commits found${relative ? ` for ${relative}` : ''}.`;
  return truncateText(output, SOURCE_LIMIT);
}
export async function showSource(root: string, argument: string, signal: AbortSignal): Promise<string> {
  const match = /^([0-9a-fA-F]{7,40})(?::(.+))?$/.exec(argument.trim());
  if (!match) throw new Error('repo_show 参数必须为 7–40 位提交 SHA 或 SHA:文件路径');
  const sha = match[1];
  const relative = match[2];
  try { await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], signal); }
  catch { throw new Error(`提交 ${sha} 不存在于仓库历史中`); }
  const options = { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 };
  if (relative) {
    const issue = sourceIssue(relative);
    if (issue) throw new Error(`路径不在可读取的源码范围内: ${relative}（${issue}）`);
    let content: string;
    try { content = await git(root, ['show', '--no-color', `${sha}:${relative}`], signal, options); }
    catch { throw new Error(`对象不存在于提交中: ${sha}:${relative}`); }
    return truncateText(content);
  }
  const output = await git(root, ['show', '--no-color', '--format=fuller', '--stat', '--patch', sha], signal, options);
  return truncateText(filterGitPatch(output));
}
export async function blameSource(root: string, argument: string, signal: AbortSignal): Promise<string> {
  const parsed = parseSourceArgument(argument.trim());
  const relative = normalizeRepoArgument(parsed.relative);
  const range = parsed.range;
  await resolveSource(root, relative);
  const args = ['blame'];
  if (range) args.push('-L', `${range.start},${range.end}`);
  args.push('--', relative);
  return truncateText(await git(root, args, signal, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }));
}
