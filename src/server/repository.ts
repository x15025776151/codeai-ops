import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
async function git(root: string, args: string[], signal?: AbortSignal, options: { timeout?: number; maxBuffer?: number } = {}) {
  const { stdout } = await exec('git', ['--no-optional-locks', '-C', root, ...args], { timeout: options.timeout ?? 5000, maxBuffer: options.maxBuffer ?? 1024 * 1024, signal, windowsHide: true });
  return stdout;
}
export async function repoRoot(input: string) {
  if (!path.isAbsolute(input)) throw new Error('请选择本机 Git 仓库的绝对路径');
  return realpath((await git(await realpath(input), ['rev-parse', '--show-toplevel'])).trimEnd());
}
const allowed = /(?:\.(?:[cm]?[jt]sx?|py|go|java|rb|rs|php|cs|xml|ya?ml|toml|json|md|properties|conf|service|sql|txt|mod|gradle|csproj)|(?:^|\/)(?:Dockerfile|Makefile))$/i;
const sensitive = /(?:^|\/)(?:\.[^/]+|node_modules|vendor)(?:\/|$)|(?:secret|credential|passwd|private.?key|lock\.json)/i;
const SECRET_PART = /(?:password|passwd|secret|credential|private.?key|\.env)/i;
/** 返回路径不可读的原因；可读时返回 undefined。 */
export function sourceIssue(file: string): string | undefined {
  if (file.includes('\\')) return '路径不能包含反斜杠';
  if (file.startsWith('/') || /^[a-zA-Z]:/.test(file)) return '必须是仓库根目录下的相对路径';
  if (file.split('/').some(part => part === '..' || part === '' || part === '.')) return '不能包含 .. 或空路径段';
  if (!allowed.test(file)) return '文件扩展名不在可读取源码白名单内';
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
/** 解析 repo_read 参数：`path`、`path:start-end` 或 `path:start:end`（start 起、end 止，均为 1 起始行号）。 */
export function parseSourceArgument(argument: string) {
  const match = /^([^:]+):(\d+)(?:[-:](\d+))?$/.exec(argument);
  if (!match) return { relative: argument };
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  if (!Number.isSafeInteger(start) || start < 1 || end < start) throw new Error('行区间必须形如 path:start-end 或 path:start:end（从 1 起、end ≥ start）');
  return { relative: match[1], range: { start, end } };
}
function truncateText(text: string, maxBytes = SOURCE_LIMIT, notice = '[OUTPUT TRUNCATED]') {
  const buffer = Buffer.from(text);
  const budget = Math.max(0, maxBytes - Buffer.byteLength(`\n${notice}`));
  return buffer.length <= maxBytes ? text : `${buffer.subarray(0, budget).toString('utf8')}\n${notice}`;
}
async function tracked(root: string, signal?: AbortSignal) {
  return (await git(root, ['ls-files', '-z', '--cached'], signal)).split('\0').filter(isSource);
}
function pathIssue(relative: string) {
  if (relative.includes('\\')) return '路径不能包含反斜杠';
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative)) return '必须是仓库根目录下的相对路径';
  if (relative.split('/').some(part => part === '..' || part === '' || part === '.' || SECRET_PART.test(part))) return '不能包含 .. 或命中敏感规则';
  return undefined;
}
function directoryIssue(relative: string) {
  const issue = pathIssue(relative);
  if (issue) return issue;
  if (relative.split('/').some(part => part.startsWith('.') || part === 'node_modules' || part === 'vendor')) return '不能访问隐藏目录、node_modules 或 vendor';
  return undefined;
}
async function nearbyPaths(root: string, relative: string) {
  const files = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).split('\0').filter(isSource);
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
async function readFile(root: string, relative: string) {
  const resolved = await resolveSource(root, relative);
  const file = await open(resolved, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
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
  const { relative, range } = parseSourceArgument(argument);
  const resolved = await resolveSource(root, relative);
  if (range) return `${relative} (lines ${range.start}-${range.end})\n${await readLines(resolved, range)}`;
  return `${relative}\n${await readBounded(resolved, SOURCE_LIMIT)}`;
}
export async function diffSource(root: string, productionCommit: string, signal: AbortSignal, pathFilter?: string) {
  if (!/^[0-9a-fA-F]{7,40}$/.test(productionCommit)) throw new Error('生产 commit 必须是 7–40 位十六进制 SHA');
  const filter = pathFilter?.trim().replace(/\/+$/, '') || undefined;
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
  return truncateText(`${stat}\n\n${diff}`, DIFF_LIMIT);
}
export async function listSource(root: string, argument: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const relative = argument.trim().replace(/\/+$/, '');
  if (relative) {
    const issue = directoryIssue(relative);
    if (issue) throw new Error(`目录路径不可读取: ${relative}（${issue}）`);
  }
  const canonicalRoot = await realpath(root);
  let resolved: string;
  try { resolved = await realpath(relative ? path.join(canonicalRoot, relative) : canonicalRoot); }
  catch { throw new Error(`目录不存在: ${relative || '.'}`); }
  if (path.relative(canonicalRoot, resolved).split(path.sep).join('/') !== relative) throw new Error('目录不在仓库读取范围内');
  if (!(await lstat(resolved)).isDirectory()) throw new Error(`不是目录: ${relative}`);
  const entries = await readdir(resolved, { withFileTypes: true });
  const visible = entries.filter(entry => !entry.isSymbolicLink() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'vendor' && !SECRET_PART.test(entry.name));
  visible.sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name));
  const names = visible.map(entry => entry.isDirectory() ? `${entry.name}/` : entry.name);
  return JSON.stringify({ path: relative || '.', total: names.length, truncated: names.length > LIST_LIMIT, entries: names.slice(0, LIST_LIMIT) });
}
async function grepOutput(root: string, args: string[], signal: AbortSignal, options: { timeout?: number; maxBuffer?: number }) {
  try { return await git(root, args, signal, options); }
  catch (error) {
    const failure = error as { code?: number; stdout?: string };
    if (failure.code === 1) return failure.stdout ?? '';
    throw error;
  }
}
export async function searchSource(root: string, pattern: string, signal: AbortSignal, options: { pathGlob?: string; regex?: boolean; contextLines?: number } = {}): Promise<string> {
  if (!pattern.trim() || pattern.length > 200 || /[\r\n]/.test(pattern)) throw new Error('请输入单行搜索词');
  const pathGlob = options.pathGlob?.trim() || undefined;
  if (pathGlob) {
    const issue = directoryIssue(pathGlob);
    if (issue) throw new Error(`路径过滤不可读取: ${pathGlob}（${issue}）`);
  }
  const contextLines = Math.min(3, Math.max(0, Math.trunc(options.contextLines ?? 0)));
  const args = ['grep', '--no-color', '-n', '-I', '-i', '--untracked', '--full-name', options.regex ? '-E' : '-F'];
  if (contextLines > 0) args.push('-C', String(contextLines));
  args.push('-e', pattern, '--');
  if (pathGlob) args.push(`:(glob)${pathGlob}`);
  args.push(':(exclude,glob).*', ':(exclude,glob)**/.*/**', ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/vendor/**');
  let output: string;
  try {
    output = await grepOutput(root, args, signal, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/maxBuffer/i.test(message)) return '[OUTPUT TRUNCATED: too many matches, narrow the pattern or set pathGlob]';
    const detail = message.split('\n').map(line => line.trim()).find(Boolean) ?? message;
    throw new Error(`Invalid search pattern or path filter: ${detail.slice(0, 300)}`);
  }
  const lines = output.split('\n').filter(line => {
    const match = /^(.*?)([:-])\d+\2/.exec(line);
    return match ? isSource(match[1]) : false;
  });
  if (!lines.length) {
    const readable = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal)).split('\0').filter(isSource).length;
    return `No matches for "${pattern}" in ${readable} readable source files.`;
  }
  return truncateText(lines.join('\n'), SEARCH_LIMIT, '[OUTPUT TRUNCATED: narrow the pattern or set pathGlob]');
}
export async function logSource(root: string, argument: string, signal: AbortSignal): Promise<string> {
  const relative = argument.trim().replace(/\/+$/, '');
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
  return truncateText(output);
}
export async function blameSource(root: string, argument: string, signal: AbortSignal): Promise<string> {
  const { relative, range } = parseSourceArgument(argument.trim());
  await resolveSource(root, relative);
  const args = ['blame'];
  if (range) args.push('-L', `${range.start},${range.end}`);
  args.push('--', relative);
  return truncateText(await git(root, args, signal, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }));
}
export async function scanRepo(root: string, signal?: AbortSignal) {
  const [files, commit] = await Promise.all([tracked(root, signal), git(root, ['rev-parse', 'HEAD'], signal)]);
  const stacks: Array<[string, RegExp]> = [['Node.js', /(^|\/)package\.json$/], ['Java/JVM', /(^|\/)(pom\.xml|build\.gradle)$/], ['Python', /(^|\/)(pyproject\.toml|requirements\.txt)$/], ['Go', /(^|\/)go\.mod$/], ['Rust', /(^|\/)Cargo\.toml$/], ['.NET', /\.csproj$/]];
  const candidates = files.filter(p => /dockerfile|compose|deploy|nginx|logback|log4j|\.service$|application\..*ya?ml/i.test(p)).slice(0, 35);
  const services = new Set<string>();
  for (const candidate of candidates) {
    const content = await readFile(root, candidate).catch(() => '');
    for (const [kind, pattern] of [['mysql', /mysql|mariadb/i], ['postgresql', /postgres/i], ['redis', /redis/i]] as const) if (pattern.test(content)) services.add(kind);
  }
  const serviceNames = { mysql: 'mysql', postgresql: 'postgres', redis: 'redis' } as const;
  const servicePorts = { mysql: 3306, postgresql: 5432, redis: 6379 } as const;
  const suggestions = [...services].map(kind => ({ kind, name: serviceNames[kind as keyof typeof serviceNames], host: serviceNames[kind as keyof typeof serviceNames], port: servicePorts[kind as keyof typeof servicePorts] }));
  return { commit: commit.trim(), stacks: stacks.filter(([, pattern]) => files.some(f => pattern.test(f))).map(([stack]) => stack), candidates, services: [...services], suggestions };
}
