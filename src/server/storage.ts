import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import type { StorageSource } from '../shared/storage.js';
import { log } from './log.js';

/** 固定存放 location.json 指针的默认目录（环境变量 CODEAI_OPS_HOME 未指定时沿用）。 */
export function bootstrapDir() {
  return path.join(process.env.HOME || process.env.USERPROFILE || '.', '.codeai-ops');
}

/** Codebase Memory 索引库、配置与日志在数据目录中的位置。 */
export function codebaseMemoryDir(dataDir: string) {
  return path.join(dataDir, 'codebase-memory');
}

export async function readLocationPointer(bootstrap: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(path.join(bootstrap, 'location.json'), 'utf8')) as { dataDir?: unknown };
    if (typeof raw?.dataDir === 'string' && raw.dataDir && path.isAbsolute(raw.dataDir) && !raw.dataDir.includes('\0')) return raw.dataDir;
  } catch { /* no pointer */ }
  return undefined;
}

export async function writeLocationPointer(bootstrap: string, dataDir: string) {
  await mkdir(bootstrap, { recursive: true, mode: 0o700 });
  const temp = path.join(bootstrap, `location.${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ dataDir, updatedAt: new Date().toISOString() }, null, 2));
    await handle.sync();
  } finally { await handle.close(); }
  await rename(temp, path.join(bootstrap, 'location.json'));
}

export async function resolveDataDir(): Promise<{ dir: string; defaultDir: string; source: StorageSource; envLocked: boolean }> {
  const defaultDir = bootstrapDir();
  const envHome = process.env.CODEAI_OPS_HOME;
  if (envHome) return { dir: envHome, defaultDir, source: 'env', envLocked: true };
  const pointer = await readLocationPointer(defaultDir);
  if (pointer) {
    const exists = await stat(pointer).then(entry => entry.isDirectory(), () => false);
    if (exists) return { dir: pointer, defaultDir, source: pointer === defaultDir ? 'default' : 'pointer', envLocked: false };
    log('warn', 'storage.pointer.missing', { dataDir: pointer });
  }
  return { dir: defaultDir, defaultDir, source: 'default', envLocked: false };
}

export async function validateTarget(from: string, to: string): Promise<string> {
  if (!path.isAbsolute(to) || to.includes('\0')) throw new Error('新目录必须是绝对路径');
  const source = path.resolve(from);
  const target = path.resolve(to);
  if (target === source || target.startsWith(source + path.sep)) throw new Error('新目录不能是当前数据目录或其子目录');
  const existing = await stat(target).then(entry => entry, () => undefined);
  if (existing) {
    if (!existing.isDirectory()) throw new Error('目标路径不是目录');
    if ((await readdir(target)).length > 0) throw new Error('目标目录必须为空目录');
  }
  return target;
}

async function listFiles(root: string, rel = ''): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  for (const entry of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const relPath = rel ? path.join(rel, entry.name) : entry.name;
    if (!rel && entry.name === 'location.json') continue;
    if (entry.isDirectory()) {
      for (const [key, size] of await listFiles(root, relPath)) result.set(key, size);
    } else {
      result.set(relPath, (await stat(path.join(root, relPath))).size);
    }
  }
  return result;
}

/** 复制数据目录到新位置并按相对路径 + 大小校验；失败时仅清理本次写入的内容、不误删用户预先存在的空目录。 */
export async function copyAndVerify(from: string, to: string): Promise<number> {
  const existedBefore = await stat(to).then(entry => entry.isDirectory(), () => false);
  try {
    await mkdir(to, { recursive: true, mode: 0o700 });
    await cp(from, to, { recursive: true, filter: src => !(path.dirname(src) === from && path.basename(src) === 'location.json') });
    const source = await listFiles(from);
    const copied = await listFiles(to);
    if (source.size !== copied.size || ![...source].every(([rel, size]) => copied.get(rel) === size)) throw new Error('迁移校验失败：新目录内容与源数据不一致');
    return source.size;
  } catch (error) {
    if (existedBefore) {
      const entries = await readdir(to).catch(() => []);
      for (const name of entries) await rm(path.join(to, name), { recursive: true, force: true }).catch(() => undefined);
    } else {
      await rm(to, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}
