import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
async function git(root: string, args: string[], signal?: AbortSignal) {
  const { stdout } = await exec('git', ['--no-optional-locks', '-C', root, ...args], { timeout: 5000, maxBuffer: 1024 * 1024, signal, windowsHide: true });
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
async function tracked(root: string, signal?: AbortSignal) {
  return (await git(root, ['ls-files', '-z', '--cached'], signal)).split('\0').filter(isSource);
}
async function readFile(root: string, relative: string) {
  const canonicalRoot = await realpath(root);
  const candidate = path.join(canonicalRoot, relative);
  const resolved = await realpath(candidate);
  const local = path.relative(canonicalRoot, resolved);
  if (local.split(path.sep).join('/') !== relative || !isSource(relative) || !(await lstat(resolved)).isFile()) throw new Error('文件不在仓库读取范围内');
  const file = await open(resolved, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}
export async function readSource(root: string, relative: string, signal: AbortSignal) {
  if (!(await tracked(root, signal)).includes(relative)) throw new Error('只允许读取仓库内已跟踪的源码');
  return `${relative}\n${await readFile(root, relative)}`;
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
