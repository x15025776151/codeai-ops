import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blameSource, diffSource, findFiles, isSource, listSource, logSource, readSource, repoHead, repoLayout, resolveCommit, resolveRepositoryCommits, searchSource, showSource } from './repository.js';
import { withRunScope } from './runScope.js';
import { configureWorktreeDir, existingWorktreeForCommit, removeWorktrees, worktreeForCommit } from './repoWorktree.js';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
});
const gitOut = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', ['-C', cwd, ...args])).stdout.trim();

test('repository evidence paths are limited to tracked project sources', () => {
  for (const file of [
    '../.env', '.env', 'config/passwords.yml', 'node_modules/pkg/a.js', 'vendor/key.pem',
    'src/../../etc/passwd', 'src\\main.ts', 'certs/server.pem', 'certs/client.key',
    'infra/prod.tfvars', 'infra/terraform.tfstate', 'target/classes/App.class',
    'target/app.jar', 'src/logo.png', 'package-lock.json', 'config/secret.lua', 'deploy/Dockerfile.secret',
  ]) assert.equal(isSource(file), false, file);
  for (const file of [
    'src/main.ts', 'src/config/example.yml', 'pom.xml', 'compose.yaml', 'docs/runbook.md',
    'src/main/resources/seckill.lua', 'scripts/start.sh', 'src/App.kt', 'build.gradle.kts',
    'etc/mysql/my.cnf', 'proto/order.proto', 'web/App.vue', 'infra/main.tf',
    'deploy/Dockerfile.prod', 'Jenkinsfile', 'META-INF/spring.factories',
  ]) assert.equal(isSource(file), true, file);
});

test('repository evidence reads file contents and finds source snippets', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repository-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'payment.mjs'), "export function payment(env) { if (!env.PAYMENTS_SIGNING_KEY) throw Error('missing'); }\n");
    await git(root, 'init'); await git(root, 'add', '.');
    const content = await readSource(root, 'src/payment.mjs', new AbortController().signal);
    assert.match(content, /PAYMENTS_SIGNING_KEY/);
    assert.match(await searchSource(root, 'PAYMENTS_SIGNING_KEY', new AbortController().signal), /src\/payment\.mjs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository read supports line ranges with clear bounds errors', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-range-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    const body = Array.from({ length: 200 }, (_, index) => `line-${index + 1}`).join('\n');
    await writeFile(path.join(root, 'src', 'lines.txt'), `${body}\n`);
    await git(root, 'init'); await git(root, 'add', '.');
    const signal = new AbortController().signal;
    const range = await readSource(root, 'src/lines.txt:10-12', signal);
    assert.match(range, /src\/lines\.txt \(lines 10-12\)/);
    assert.match(range, /line-10\nline-11\nline-12/);
    assert.doesNotMatch(range, /line-9\b/);
    const single = await readSource(root, 'src/lines.txt:3', signal);
    assert.match(single, /line-3/);
    assert.doesNotMatch(single, /line-4\b/);
    await assert.rejects(readSource(root, 'src/lines.txt:999-1000', signal), /行区间超出文件范围/);
    await assert.rejects(readSource(root, 'src/lines.txt:5-2', signal), /行区间/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository read allows untracked working-tree source files and still rejects out-of-scope paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-untracked-'));
  try {
    await mkdir(path.join(root, 'charts'), { recursive: true });
    await mkdir(path.join(root, '.hidden'), { recursive: true });
    await writeFile(path.join(root, 'charts', 'values-yellow-dev.yaml'), `${Array.from({ length: 260 }, (_, index) => `line-${index + 1}: v`).join('\n')}\n`);
    await writeFile(path.join(root, '.hidden', 'a.yaml'), 'x: 1\n');
    await git(root, 'init'); await git(root, 'add', '.gitignore').catch(() => {});
    const signal = new AbortController().signal;
    const range = await readSource(root, 'charts/values-yellow-dev.yaml:205-207', signal);
    assert.match(range, /charts\/values-yellow-dev\.yaml \(lines 205-207\)/);
    assert.match(range, /line-205: v\nline-206: v\nline-207: v/);
    await assert.rejects(readSource(root, '.hidden/a.yaml', signal), /不在可读取的源码范围/);
    await assert.rejects(readSource(root, 'charts/missing.yaml', signal), /文件不存在/);
    await assert.rejects(readSource(root, '../outside.yaml', signal), /不在可读取的源码范围/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository diff compares the production commit with HEAD and supports a path filter', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-diff-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'app.js'), 'export const v = 1;\n');
    await git(root, 'init'); await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const base = await gitOut(root, 'rev-parse', 'HEAD');
    await writeFile(path.join(root, 'src', 'app.js'), 'export const v = 2;\n');
    await writeFile(path.join(root, 'src', 'other.js'), 'export const other = true;\n');
    await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'change');
    const signal = new AbortController().signal;
    const full = await diffSource(root, base, signal);
    assert.match(full, /src\/app\.js/);
    assert.match(full, /-export const v = 1;/);
    assert.match(full, /\+export const v = 2;/);
    assert.match(full, /src\/other\.js/);
    const scoped = await diffSource(root, base, signal, 'src/app.js');
    assert.match(scoped, /src\/app\.js/);
    assert.doesNotMatch(scoped, /src\/other\.js/);
    const byDirectory = await diffSource(root, base, signal, 'src/');
    assert.match(byDirectory, /src\/app\.js/);
    assert.match(byDirectory, /src\/other\.js/);
    const head = await gitOut(root, 'rev-parse', 'HEAD');
    assert.equal(await diffSource(root, head, signal), '生产 commit 与 HEAD 之间没有差异');
    await assert.rejects(diffSource(root, 'abcdef1234567', signal), /不存在于仓库历史中/);
    await assert.rejects(diffSource(root, 'not-a-sha', signal), /7–40/);
    await assert.rejects(diffSource(root, base, signal, '../etc/passwd'), /不在可读取.*（.+）/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository read accepts path:start:end, explains rejections and suggests nearby paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-read-hints-'));
  try {
    await mkdir(path.join(root, 'src', 'notes.md'), { recursive: true });
    const body = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join('\n');
    await writeFile(path.join(root, 'src', 'lines.txt'), `${body}\n`);
    await writeFile(path.join(root, '.env'), 'SECRET=1\n');
    await git(root, 'init'); await git(root, 'add', '.');
    const signal = new AbortController().signal;
    const colon = await readSource(root, 'src/lines.txt:3:4', signal);
    assert.match(colon, /src\/lines\.txt \(lines 3-4\)/);
    assert.match(colon, /line-3\nline-4/);
    await assert.rejects(readSource(root, 'src/lines.txt:5:2', signal), /path:start-end 或 path:start:end/);
    await assert.rejects(readSource(root, 'src/missing/lines.txt', signal), /文件不存在.*相近路径: src\/lines\.txt/);
    await assert.rejects(readSource(root, 'src/notes.md', signal), /路径是目录.*repo_list/);
    await assert.rejects(readSource(root, '.env', signal), /不在可读取的源码范围.*（.+）/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository list expands multiple levels with listDepth and keeps depth 1 output unchanged', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-list-depth-'));
  try {
    await mkdir(path.join(root, 'src', 'server', 'routes'), { recursive: true });
    await mkdir(path.join(root, '.hidden'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, 'src', 'app.ts'), 'export const a = 1;\n');
    await writeFile(path.join(root, 'src', 'server', 'main.ts'), 'export const b = 2;\n');
    await writeFile(path.join(root, 'README.md'), '# hi\n');
    const signal = new AbortController().signal;
    const flat = JSON.parse(await listSource(root, '', signal, { depth: 1 })) as { entries: unknown[] };
    assert.deepEqual(flat.entries, JSON.parse(await listSource(root, '', signal)).entries);
    assert.ok(flat.entries.every(entry => typeof entry === 'string'));
    const tree = JSON.parse(await listSource(root, '', signal, { depth: 2 })) as { depth: number; entries: Array<{ name: string; type: string; children?: Array<{ name: string; type: string }> }> };
    assert.equal(tree.depth, 2);
    assert.deepEqual(tree.entries.map(entry => entry.name), ['src/', 'README.md']);
    const src = tree.entries.find(entry => entry.name === 'src/');
    assert.equal(src?.type, 'dir');
    assert.deepEqual(src?.children?.map(child => child.name), ['server/', 'app.ts']);
    assert.equal(tree.entries[1].type, 'file');
    assert.equal(tree.entries[1].children, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository list caps directory entries and repoLayout summarizes the root', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-list-cap-'));
  try {
    await mkdir(path.join(root, 'many'), { recursive: true });
    for (let index = 0; index < 301; index++) await writeFile(path.join(root, 'many', `f${String(index).padStart(3, '0')}.txt`), 'x\n');
    const signal = new AbortController().signal;
    const capped = JSON.parse(await listSource(root, 'many', signal, { depth: 2 })) as { truncated: boolean; entries: unknown[]; note?: string };
    assert.equal(capped.truncated, true);
    assert.equal(capped.entries.length, 300);
    assert.match(capped.note ?? '', /truncated/i);
    const layout = await repoLayout(root, signal);
    assert.deepEqual(layout.top, ['many/']);
    assert.equal(layout.truncated, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository list browses directories and hides sensitive entries', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-list-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, '.hidden'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, 'src', 'app.ts'), 'export const a = 1;\n');
    await writeFile(path.join(root, 'secrets.yaml'), 'key: x\n');
    await writeFile(path.join(root, 'README.md'), '# hi\n');
    await git(root, 'init');
    const signal = new AbortController().signal;
    const rootListing = JSON.parse(await listSource(root, '', signal)) as { path: string; entries: string[]; truncated: boolean };
    assert.equal(rootListing.path, '.');
    assert.ok(rootListing.entries.includes('src/'));
    assert.ok(rootListing.entries.includes('README.md'));
    assert.ok(!rootListing.entries.some(entry => entry.includes('hidden') || entry.includes('node_modules') || entry.includes('secrets')));
    const srcListing = JSON.parse(await listSource(root, 'src/', signal)) as { entries: string[] };
    assert.deepEqual(srcListing.entries, ['app.ts']);
    for (const rootAlias of ['.', './', './src/']) {
      const listing = JSON.parse(await listSource(root, rootAlias, signal)) as { entries: string[] };
      assert.deepEqual(listing.entries, rootAlias === './src/' ? ['app.ts'] : rootListing.entries);
    }
    assert.match(await searchSource(root, 'hi', signal, { pathGlob: './*.md' }), /README\.md/);
    await assert.rejects(listSource(root, '../', signal), /目录路径不可读取.*相对仓库根目录/);
    await assert.rejects(listSource(root, 'missing', signal), /目录不存在/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository search supports regex, path globs, context lines, untracked files and explicit truncation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-search-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'other'), { recursive: true });
    await writeFile(path.join(root, 'src', 'payment.mjs'), "const a = 1;\nexport function payment(env) {\n  return env.PAYMENTS_SIGNING_KEY;\n}\n");
    await writeFile(path.join(root, 'other', 'app.ts'), 'export const PAYMENTS_SIGNING_KEY = 1;\n');
    await git(root, 'init'); await git(root, 'add', '.');
    await writeFile(path.join(root, 'src', 'fresh.ts'), 'export const freshUntracked = true;\n');
    const signal = new AbortController().signal;
    const regex = await searchSource(root, 'payment\\(env\\)', signal, { regex: true });
    assert.match(regex, /src\/payment\.mjs:2:/);
    const scoped = await searchSource(root, 'PAYMENTS_SIGNING_KEY', signal, { pathGlob: 'src/*.mjs' });
    assert.match(scoped, /src\/payment\.mjs/);
    assert.doesNotMatch(scoped, /other\/app\.ts/);
    const untracked = await searchSource(root, 'freshUntracked', signal);
    assert.match(untracked, /src\/fresh\.ts:1:/);
    await assert.rejects(searchSource(root, '(', signal, { regex: true }), /Invalid search pattern/);
    const none = await searchSource(root, 'zzz-not-present', signal);
    assert.match(none, /No matches for "zzz-not-present" in \d+ readable source files\./);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository log, show and blame expose read-only git history', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-gitview-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'app.js'), 'export const v = 1;\n');
    await git(root, 'init'); await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'first commit');
    await writeFile(path.join(root, 'src', 'other.js'), 'export const other = true;\n');
    await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'second commit');
    const sha = await gitOut(root, 'rev-parse', 'HEAD');
    const signal = new AbortController().signal;
    const log = await logSource(root, '', signal);
    assert.match(log, /second commit/);
    assert.match(log, /first commit/);
    const filtered = await logSource(root, 'src/other.js', signal);
    assert.match(filtered, /second commit/);
    assert.doesNotMatch(filtered, /first commit/);
    const show = await showSource(root, sha, signal);
    assert.match(show, /src\/other\.js/);
    const file = await showSource(root, `${sha}:src/other.js`, signal);
    assert.match(file, /export const other = true;/);
    await assert.rejects(showSource(root, 'abcdef1234567', signal), /不存在于仓库历史中/);
    await assert.rejects(showSource(root, `${sha}:../etc/passwd`, signal), /不在可读取的源码范围/);
    await assert.rejects(showSource(root, 'not-a-sha', signal), /SHA/);
    const blame = await blameSource(root, 'src/app.js', signal);
    assert.match(blame, /export const v = 1;/);
    const range = await blameSource(root, 'src/app.js:1-1', signal);
    assert.match(range, /^[0-9a-f^]+\s.*\(Test/s);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repoHead returns the current HEAD commit SHA', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-head-'));
  try {
    await writeFile(path.join(root, 'app.js'), 'export const v = 1;');
    await git(root, 'init'); await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const head = await repoHead(root);
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.equal(head, await gitOut(root, 'rev-parse', 'HEAD'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resolveCommit accepts an existing commit, normalizes to full sha and rejects missing ones', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-resolve-commit-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'app.js'), 'export const v = 1;\n');
    await git(root, 'init'); await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const head = await gitOut(root, 'rev-parse', 'HEAD');
    assert.equal(await resolveCommit(root, head.slice(0, 7)), head);
    await assert.rejects(resolveCommit(root, 'not-a-sha'), /7–40/);
    await assert.rejects(resolveCommit(root, 'abcdef1'), /不存在于本地仓库历史中/);
    assert.deepEqual(await resolveRepositoryCommits(root, { default: head.slice(0, 7) }), { default: head });
    assert.equal(await resolveRepositoryCommits(root, undefined), undefined);
    await assert.rejects(resolveRepositoryCommits(root, { prod: 'abcdef1' }), /资源组「prod」.*不存在/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('worktreeForCommit checks out the given commit read-only and reuses it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-worktree-'));
  try {
    const repo = path.join(root, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.js'), 'export const v = 1;\n');
    await git(repo, 'init'); await git(repo, 'add', '.');
    await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v1');
    const v1 = await gitOut(repo, 'rev-parse', 'HEAD');
    await writeFile(path.join(repo, 'src', 'app.js'), 'export const v = 2;\n');
    await git(repo, 'add', '.');
    await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v2');
    configureWorktreeDir(() => path.join(root, 'worktrees'));
    const signal = new AbortController().signal;
    const dir = await worktreeForCommit(repo, v1.slice(0, 7), signal);
    assert.equal(await worktreeForCommit(repo, v1, signal), dir);
    assert.match(await readSource(dir, 'src/app.js', signal), /v = 1/);
    assert.match(await searchSource(dir, 'v = 1', signal), /src\/app\.js/);
    assert.match(await readSource(repo, 'src/app.js', signal), /v = 2/);
    await removeWorktrees(repo);
    await assert.rejects(readSource(dir, 'src/app.js', signal), /文件不存在|ENOENT/);
    assert.doesNotMatch(await gitOut(repo, 'worktree', 'list'), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('worktreeForCommit self-heals orphaned non-empty directory and broken registered worktree, and removeWorktrees cleans orphans', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-worktree-heal-'));
  try {
    const repo = path.join(root, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.js'), 'export const v = 1;\n');
    await git(repo, 'init'); await git(repo, 'add', '.');
    await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v1');
    const v1 = await gitOut(repo, 'rev-parse', 'HEAD');
    await writeFile(path.join(repo, 'src', 'app.js'), 'export const v = 2;\n');
    await git(repo, 'add', '.');
    await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v2');
    const worktreesRoot = path.join(root, 'worktrees');
    configureWorktreeDir(() => worktreesRoot);
    const signal = new AbortController().signal;

    // 1. 先正常创建一次获取目标路径，再卸载并制造“未登记但非空”的孤立目录（模拟上次检出中断或数据迁移残留）
    const dir = await worktreeForCommit(repo, v1, signal);
    await removeWorktrees(repo);
    await mkdir(path.join(dir, 'stale'), { recursive: true });
    await writeFile(path.join(dir, 'stale', 'leftover.txt'), 'orphan\n');
    assert.equal(await existingWorktreeForCommit(repo, v1, signal), undefined);

    const healed = await worktreeForCommit(repo, v1, signal);
    assert.equal(healed, dir);
    assert.match(await readSource(healed, 'src/app.js', signal), /v = 1/);
    assert.equal(await existingWorktreeForCommit(repo, v1, signal), dir);

    // 2. 破坏已登记 worktree（删除其目录使其变为 prunable），验证 existingWorktreeForCommit 返回 undefined 且 worktreeForCommit 可重建
    await rm(dir, { recursive: true, force: true });
    assert.equal(await existingWorktreeForCommit(repo, v1, signal), undefined);
    const rebuilt = await worktreeForCommit(repo, v1, signal);
    assert.equal(rebuilt, dir);
    assert.match(await readSource(rebuilt, 'src/app.js', signal), /v = 1/);

    // 3. 在同仓库 worktree 根目录下放置额外孤立目录，removeWorktrees 应一并清理
    const orphanSibling = path.join(path.dirname(dir), 'deadbeef00000000000000000000000000000000');
    await mkdir(orphanSibling, { recursive: true });
    await writeFile(path.join(orphanSibling, 'junk.txt'), 'junk');
    await removeWorktrees(repo);
    await assert.rejects(access(dir));
    await assert.rejects(access(orphanSibling));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('findFiles matches tracked and untracked readable sources by glob and filters sensitive paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-files-'));
  try {
    await mkdir(path.join(root, 'src', 'services'), { recursive: true });
    await mkdir(path.join(root, 'src', 'routes'), { recursive: true });
    await mkdir(path.join(root, '.hidden'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, 'src', 'services', 'OrderService.ts'), 'export {};\n');
    await writeFile(path.join(root, 'src', 'routes', 'orders.ts'), 'export {};\n');
    await writeFile(path.join(root, 'src', 'routes', 'payments.go'), 'package routes\n');
    await writeFile(path.join(root, '.env'), 'SECRET=1\n');
    await writeFile(path.join(root, '.hidden', 'order.ts'), 'export {};\n');
    await writeFile(path.join(root, 'node_modules', 'pkg', 'order.js'), 'module.exports={};\n');
    await writeFile(path.join(root, 'src', 'logo.png'), 'not-source');
    await git(root, 'init');
    await git(root, 'add', 'src/services/OrderService.ts', 'src/routes/payments.go', '.env', '.hidden/order.ts', 'node_modules/pkg/order.js', 'src/logo.png');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    // src/routes/orders.ts 留作未跟踪文件，验证 --others 覆盖
    const signal = new AbortController().signal;

    const byName = JSON.parse(await findFiles(root, '*order*.ts', signal)) as { pattern: string; total: number; truncated: boolean; files: string[] };
    assert.equal(byName.pattern, '*order*.ts');
    assert.equal(byName.total, 2);
    assert.equal(byName.truncated, false);
    assert.deepEqual(byName.files, ['src/routes/orders.ts', 'src/services/OrderService.ts']);

    const bySubtree = JSON.parse(await findFiles(root, 'src/routes/*.go', signal)) as { files: string[] };
    assert.deepEqual(bySubtree.files, ['src/routes/payments.go']);

    const all = JSON.parse(await findFiles(root, '', signal)) as { pattern: string; files: string[] };
    assert.equal(all.pattern, '*');
    assert.deepEqual(all.files, ['src/routes/orders.ts', 'src/routes/payments.go', 'src/services/OrderService.ts']);

    const empty = JSON.parse(await findFiles(root, '*nonexistent*.rs', signal)) as { total: number; scanned: number; note: string };
    assert.equal(empty.total, 0);
    assert.equal(empty.scanned, 3);
    assert.match(empty.note, /No matching files/);

    await assert.rejects(findFiles(root, '../etc/*', signal), /不可读取/);
    await assert.rejects(findFiles(root, '/etc/passwd', signal), /不可读取/);
    await assert.rejects(findFiles(root, '.env', signal), /不可读取/);
    await assert.rejects(findFiles(root, 'node_modules/*', signal), /不可读取/);
    await assert.rejects(findFiles(root, 'a\nb', signal), /单行/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('findFiles caps output at 200 files and reports truncation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-files-cap-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await Promise.all(Array.from({ length: 205 }, (_, index) => writeFile(path.join(root, 'src', `mod-${String(index).padStart(3, '0')}.ts`), 'export {};\n')));
    await git(root, 'init'); await git(root, 'add', '.');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const result = JSON.parse(await findFiles(root, '*.ts', new AbortController().signal)) as { total: number; truncated: boolean; files: string[]; note?: string };
    assert.equal(result.total, 205);
    assert.equal(result.truncated, true);
    assert.equal(result.files.length, 200);
    assert.match(result.note ?? '', /200/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repository tools support lua scripts and skip gitignored build outputs and unreadable files in listings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repo-maven-lua-'));
  try {
    await mkdir(path.join(root, 'src', 'main', 'resources'), { recursive: true });
    await mkdir(path.join(root, 'target', 'classes'), { recursive: true });
    await writeFile(path.join(root, '.gitignore'), 'target/\n*.class\n');
    await writeFile(path.join(root, 'pom.xml'), '<project/>\n');
    await writeFile(path.join(root, 'package-lock.json'), '{}\n');
    await writeFile(path.join(root, 'src', 'main', 'resources', 'seckill.lua'), "local stock = tonumber(redis.call('get', KEYS[1]))\nreturn stock\n");
    await writeFile(path.join(root, 'src', 'main', 'resources', 'logo.png'), 'not-source');
    await writeFile(path.join(root, 'target', 'classes', 'seckill.lua'), 'stale copy\n');
    await writeFile(path.join(root, 'target', 'classes', 'App.class'), 'bytecode');
    await git(root, 'init');
    await git(root, 'add', '.gitignore', 'pom.xml', 'package-lock.json', 'src/main/resources/seckill.lua', 'src/main/resources/logo.png');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');
    const signal = new AbortController().signal;

    const layout = await repoLayout(root, signal);
    assert.deepEqual(layout.top, ['src/', 'pom.xml']);

    const tree = JSON.parse(await listSource(root, '', signal, { depth: 3 })) as { entries: Array<{ name: string; children?: unknown[] }> };
    assert.deepEqual(tree.entries.map(entry => entry.name), ['src/', 'pom.xml']);

    const resources = JSON.parse(await listSource(root, 'src/main/resources', signal)) as { entries: string[] };
    assert.deepEqual(resources.entries, ['seckill.lua']);

    const ignoredTarget = JSON.parse(await listSource(root, 'target', signal)) as { entries: string[] };
    assert.deepEqual(ignoredTarget.entries, []);

    const ignoredClasses = JSON.parse(await listSource(root, 'target/classes', signal)) as { entries: string[] };
    assert.deepEqual(ignoredClasses.entries, []);

    const files = JSON.parse(await findFiles(root, '*seckill*', signal)) as { files: string[] };
    assert.deepEqual(files.files, ['src/main/resources/seckill.lua']);

    const search = await searchSource(root, 'redis.call', signal);
    assert.match(search, /src\/main\/resources\/seckill\.lua:1:/);

    const content = await readSource(root, 'src/main/resources/seckill.lua', signal);
    assert.match(content, /redis\.call\('get', KEYS\[1\]\)/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('searchSource produces identical filtered results with rg enabled and with CODEAI_OPS_DISABLE_RG=1 fallback, and RunScope caches repo metadata', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-rg-parity-'));
  const prev = process.env.CODEAI_OPS_DISABLE_RG;
  try {
    await git(root, 'init');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'app.ts'), 'const token = "ORDER_TIMEOUT_SIGNAL";\nconst next = 2;\n');
    await writeFile(path.join(root, '.env'), 'SECRET=ORDER_TIMEOUT_SIGNAL\n');
    await writeFile(path.join(root, 'secret_key.txt'), 'ORDER_TIMEOUT_SIGNAL\n');
    await git(root, 'add', 'src/app.ts');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init');

    const signal = new AbortController().signal;
    delete process.env.CODEAI_OPS_DISABLE_RG;
    const withRg = await searchSource(root, 'ORDER_TIMEOUT_SIGNAL', signal, { pathGlob: 'src/*.ts', contextLines: 1 });
    process.env.CODEAI_OPS_DISABLE_RG = '1';
    const withGitGrep = await searchSource(root, 'ORDER_TIMEOUT_SIGNAL', signal, { pathGlob: 'src/*.ts', contextLines: 1 });

    assert.equal(withRg, withGitGrep);
    assert.match(withRg, /^src\/app\.ts:1:/m);
    assert.doesNotMatch(withRg, /\.env|secret_key/);

    await withRunScope(signal, async () => {
      const files1 = await findFiles(root, '*.ts', signal);
      const files2 = await findFiles(root, '*.ts', signal);
      assert.equal(files1, files2);
      const list1 = await listSource(root, 'src', signal);
      const list2 = await listSource(root, 'src', signal);
      assert.equal(list1, list2);
    });
  } finally {
    if (prev === undefined) delete process.env.CODEAI_OPS_DISABLE_RG;
    else process.env.CODEAI_OPS_DISABLE_RG = prev;
    await rm(root, { recursive: true, force: true });
  }
});
