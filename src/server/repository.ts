import { lstat, open, realpath } from 'node:fs/promises';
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
export function isSource(file: string) {
  if (file.includes('\\') || file.split('/').some(part => part === '..' || part === '' || part === '.') || !allowed.test(file) || sensitive.test(file)) return false;
  return !file.split('/').some(part => /(?:password|passwd|secret|credential|private.?key|\.env)/i.test(part));
}
const SOURCE_LIMIT = 32 * 1024;
const SCAN_LIMIT = 4 * 1024 * 1024;
const DIFF_LIMIT = 32 * 1024;
/** 解析 repo_read 参数：`path` 或 `path:start-end`（start 起、end 止，均为 1 起始行号）。 */
export function parseSourceArgument(argument: string) {
  const match = /^(.+):(\d+)(?:-(\d+))?$/.exec(argument);
  if (!match) return { relative: argument };
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  if (!Number.isSafeInteger(start) || start < 1 || end < start) throw new Error('行区间必须形如 path:start-end（从 1 起、end ≥ start）');
  return { relative: match[1], range: { start, end } };
}
function truncateText(text: string, maxBytes = SOURCE_LIMIT) {
  const buffer = Buffer.from(text);
  return buffer.length <= maxBytes ? text : `${buffer.subarray(0, maxBytes - 24).toString('utf8')}\n[OUTPUT TRUNCATED]`;
}
async function tracked(root: string, signal?: AbortSignal) {
  return (await git(root, ['ls-files', '-z', '--cached'], signal)).split('\0').filter(isSource);
}
async function resolveSource(root: string, relative: string) {
  if (!isSource(relative)) throw new Error(`路径不在可读取的源码范围内: ${relative}`);
  const canonicalRoot = await realpath(root);
  const candidate = path.join(canonicalRoot, relative);
  let resolved: string;
  try { resolved = await realpath(candidate); }
  catch { throw new Error(`文件不存在: ${relative}`); }
  const local = path.relative(canonicalRoot, resolved);
  if (local.split(path.sep).join('/') !== relative || !(await lstat(resolved)).isFile()) throw new Error('文件不在仓库读取范围内');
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
export async function readSource(root: string, argument: string, signal: AbortSignal) {
  const { relative, range } = parseSourceArgument(argument);
  const resolved = await resolveSource(root, relative);
  if (range) return `${relative} (lines ${range.start}-${range.end})\n${await readLines(resolved, range)}`;
  return `${relative}\n${await readBounded(resolved, SOURCE_LIMIT)}`;
}
export async function diffSource(root: string, productionCommit: string, signal: AbortSignal, pathFilter?: string) {
  if (!/^[0-9a-fA-F]{7,40}$/.test(productionCommit)) throw new Error('生产 commit 必须是 7–40 位十六进制 SHA');
  if (pathFilter !== undefined && !isSource(pathFilter)) throw new Error('diff 路径不在可读取的仓库源码范围内');
  try { await git(root, ['rev-parse', '--verify', '--quiet', `${productionCommit}^{commit}`], signal); }
  catch { throw new Error(`生产 commit ${productionCommit} 不存在于仓库历史中`); }
  const pathArgs = pathFilter ? ['--', pathFilter] : [];
  const options = { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 };
  const stat = (await git(root, ['diff', '--no-color', '--stat', productionCommit, 'HEAD', ...pathArgs], signal, options)).trim();
  if (!stat) return '生产 commit 与 HEAD 之间没有差异';
  const diff = await git(root, ['diff', '--no-color', productionCommit, 'HEAD', ...pathArgs], signal, options).catch(error => {
    if (/maxBuffer/i.test(error instanceof Error ? error.message : String(error))) return '[DIFF TRUNCATED: output too large, use a path filter]';
    throw error;
  });
  return truncateText(`${stat}\n\n${diff}`, DIFF_LIMIT);
}
export async function searchSource(root: string, needle: string, signal: AbortSignal) {
  if (!needle.trim() || needle.length > 120 || /[\r\n]/.test(needle)) throw new Error('请输入单行搜索词');
  const files = (await tracked(root, signal)).slice(0, 1000);
  const hits: string[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    const content = await readFile(root, file).catch(() => '');
    for (const [line, text] of content.split('\n').entries()) {
      if (text.toLowerCase().includes(needle.toLowerCase())) hits.push(`${file}:${line + 1}: ${text.slice(0, 300)}`);
      if (hits.length >= 20) return hits;
    }
  }
  return hits;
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
