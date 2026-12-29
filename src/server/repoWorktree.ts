import { createHash } from 'node:crypto';
import { mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gitAtLeast, resolveCommit, runGit } from './repository.js';
import { currentRunScope } from './runScope.js';

const pending = new Map<string, Promise<string>>();
let worktreeBaseDir = () => path.join(os.tmpdir(), 'codeai-ops-worktrees');

/** 由装配根注入 worktree 根目录（位于数据目录下）。 */
export function configureWorktreeDir(getter: () => string) {
  worktreeBaseDir = getter;
}

function repositoryHash(root: string) {
  return createHash('sha256').update(root).digest('hex').slice(0, 12);
}

function normalize(value: string) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

async function hasCheckedOutCommit(dir: string, full: string) {
  try { return (await runGit(dir, ['rev-parse', 'HEAD'], undefined, { timeout: 5000 })).trim() === full; } catch { return false; }
}

async function registeredWorktrees(root: string, signal?: AbortSignal) {
  const list = await runGit(root, ['worktree', 'list', '--porcelain'], signal, { timeout: 10_000 });
  return list.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length));
}

/** 规范化路径（跟随符号链接）用于比较 git 记录的 worktree 路径，如 macOS /var → /private/var。 */
async function canonical(value: string) {
  try { return normalize(await realpath(value)); } catch { return normalize(path.resolve(value)); }
}

/** 若指定 commit 的 worktree 已存在则返回其目录，否则返回 undefined（不触发磁盘写入）。 */
export async function existingWorktreeForCommit(root: string, commit: string, signal?: AbortSignal, directory?: string): Promise<string | undefined> {
  const full = await resolveCommit(root, commit, signal);
  const base = directory ?? worktreeBaseDir();
  const dir = path.join(base, repositoryHash(root), full);
  if (!(await gitAtLeast(2, 5))) {
    return (await hasCheckedOutCommit(dir, full)) ? dir : undefined;
  }
  const target = await canonical(dir);
  return (await Promise.all((await registeredWorktrees(root, signal)).map(canonical))).includes(target) ? dir : undefined;
}

/** 为仓库的指定 commit 创建（或复用）只读 detached worktree，返回目录路径；不触碰用户工作区。 */
export async function worktreeForCommit(root: string, commit: string, signal?: AbortSignal, directory?: string): Promise<string> {
  const scope = !directory ? currentRunScope() : undefined;
  if (scope) {
    signal?.throwIfAborted();
    return scope.getWorktreeDir(root, commit, () => resolveWorktreeDir(root, commit, scope.signal, directory));
  }
  return resolveWorktreeDir(root, commit, signal, directory);
}

async function resolveWorktreeDir(root: string, commit: string, signal?: AbortSignal, directory?: string): Promise<string> {
  const full = await resolveCommit(root, commit, signal);
  const base = directory ?? worktreeBaseDir();
  const dir = path.join(base, repositoryHash(root), full);
  const existing = pending.get(dir);
  if (existing) return existing;
  const task = (async () => {
    if (!(await gitAtLeast(2, 5))) {
      // git < 2.5 无 worktree 子命令：本地共享对象 clone 出只读快照，目录仍可 rev-parse / git grep。
      if (await hasCheckedOutCommit(dir, full)) return dir;
      await rm(dir, { recursive: true, force: true });
      await mkdir(path.dirname(dir), { recursive: true });
      await runGit(root, ['clone', '--shared', '--no-checkout', '--quiet', root, dir], signal, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      await runGit(dir, ['checkout', '--detach', '--force', full], signal, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      return dir;
    }
    const target = await canonical(dir);
    if ((await Promise.all((await registeredWorktrees(root, signal)).map(canonical))).includes(target)) return dir;
    await mkdir(path.dirname(dir), { recursive: true });
    await runGit(root, ['worktree', 'add', '--detach', dir, full], signal, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    return dir;
  })().finally(() => { pending.delete(dir); });
  pending.set(dir, task);
  return task;
}

/** 删除仓库在本 worktree 根目录下登记的所有 worktree（仓库/commit 变更或删除时调用）。 */
export async function removeWorktrees(root: string, directory?: string) {
  const base = path.join(directory ?? worktreeBaseDir(), repositoryHash(root));
  if (!(await gitAtLeast(2, 5).catch(() => false))) {
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  const canonicalBase = await canonical(base);
  const prefix = `${canonicalBase}/`;
  try {
    const listed = await registeredWorktrees(root);
    const dirs = (await Promise.all(listed.map(async dir => ({ dir, resolved: await canonical(dir) }))))
      .filter(({ resolved }) => resolved === canonicalBase || resolved.startsWith(prefix))
      .map(({ dir }) => dir);
    for (const dir of dirs) await runGit(root, ['worktree', 'remove', '--force', dir], undefined, { timeout: 10_000 }).catch(() => undefined);
    if (dirs.length) await runGit(root, ['worktree', 'prune'], undefined, { timeout: 10_000 }).catch(() => undefined);
  } catch { /* repository unavailable or removed */ }
}
