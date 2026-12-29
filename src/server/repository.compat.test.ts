import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);

async function withOldGitShim<T>(run: (tmp: string) => Promise<T>) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ops-git-old-'));
  const realGit = (await exec('sh', ['-c', 'command -v git'])).stdout.trim();
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  const shim = path.join(bin, 'git');
  await writeFile(shim, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "git version 1.8.3.1"; exit 0; fi',
    'if [ "$1" = "worktree" ]; then echo "git: \'worktree\' is not a git command." >&2; exit 1; fi',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    -C|--no-optional-locks|--untracked) echo "error: unknown option: $arg" >&2; exit 129;;',
    '    \':(\'*) echo "fatal: Invalid pathspec magic" >&2; exit 128;;',
    '  esac',
    'done',
    `exec "${realGit}" "$@"`,
    '',
  ].join('\n'));
  await chmod(shim, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous ?? ''}`;
  try { return await run(tmp); }
  finally { process.env.PATH = previous; await rm(tmp, { recursive: true, force: true }); }
}

test('repoRoot works with git 1.8.3.1 (no -C, no --no-optional-locks)', { skip: process.platform === 'win32' }, async () => {
  await withOldGitShim(async tmp => {
    const repo = path.join(tmp, 'repo');
    await mkdir(repo);
    await exec('git', ['init', '-q'], { cwd: repo });
    const { repoRoot } = await import('./repository.js');
    assert.equal(await repoRoot(repo), await realpath(repo));
  });
});

test('searchSource works with git 1.8.3.1 (JS glob filter and untracked scan)', { skip: process.platform === 'win32' }, async () => {
  await withOldGitShim(async tmp => {
    const repo = path.join(tmp, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, 'other'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'payment.mjs'), 'const a = 1;\nexport function payment(env) {\n  return env.PAYMENTS_SIGNING_KEY;\n}\n');
    await writeFile(path.join(repo, 'other', 'app.ts'), 'export const PAYMENTS_SIGNING_KEY = 1;\n');
    await exec('git', ['init', '-q'], { cwd: repo });
    await exec('git', ['add', '.'], { cwd: repo });
    await writeFile(path.join(repo, 'src', 'fresh.ts'), 'export const freshUntracked = true;\n');
    const { searchSource } = await import('./repository.js');
    const signal = new AbortController().signal;
    const scoped = await searchSource(repo, 'PAYMENTS_SIGNING_KEY', signal, { pathGlob: 'src/*.mjs' });
    assert.match(scoped, /src\/payment\.mjs/);
    assert.doesNotMatch(scoped, /other\/app\.ts/);
    const untracked = await searchSource(repo, 'freshUntracked', signal);
    assert.match(untracked, /src\/fresh\.ts:1:/);
    const regex = await searchSource(repo, 'payment\\(env\\)', signal, { regex: true });
    assert.match(regex, /src\/payment\.mjs:2:/);
    const none = await searchSource(repo, 'zzz-not-present', signal);
    assert.match(none, /No matches for "zzz-not-present" in \d+ readable source files\./);
    await assert.rejects(searchSource(repo, '(', signal, { regex: true }), /Invalid search pattern/);
  });
});

test('listSource filters gitignored build directories and unreadable files with git 1.8.3.1', { skip: process.platform === 'win32' }, async () => {
  await withOldGitShim(async tmp => {
    const repo = path.join(tmp, 'repo');
    await mkdir(path.join(repo, 'src', 'main', 'resources'), { recursive: true });
    await mkdir(path.join(repo, 'target', 'classes'), { recursive: true });
    await writeFile(path.join(repo, '.gitignore'), 'target/\n');
    await writeFile(path.join(repo, 'src', 'main', 'resources', 'seckill.lua'), 'return 1\n');
    await writeFile(path.join(repo, 'src', 'main', 'resources', 'logo.png'), 'png');
    await writeFile(path.join(repo, 'target', 'classes', 'seckill.lua'), 'return 0\n');
    await exec('git', ['init', '-q'], { cwd: repo });
    await exec('git', ['add', '.gitignore', 'src/main/resources/seckill.lua', 'src/main/resources/logo.png'], { cwd: repo });
    const { listSource } = await import('./repository.js');
    const signal = new AbortController().signal;
    const rootListing = JSON.parse(await listSource(repo, '', signal)) as { entries: string[] };
    assert.deepEqual(rootListing.entries, ['src/']);
    const resources = JSON.parse(await listSource(repo, 'src/main/resources', signal)) as { entries: string[] };
    assert.deepEqual(resources.entries, ['seckill.lua']);
  });
});

test('worktreeForCommit falls back to shared clone with git 1.8.3.1', { skip: process.platform === 'win32' }, async () => {
  await withOldGitShim(async tmp => {
    const repo = path.join(tmp, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.js'), 'export const v = 1;\n');
    await exec('git', ['init', '-q'], { cwd: repo });
    await exec('git', ['add', '.'], { cwd: repo });
    await exec('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init'], { cwd: repo });
    const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
    const { configureWorktreeDir, removeWorktrees, worktreeForCommit } = await import('./repoWorktree.js');
    const { readSource, searchSource } = await import('./repository.js');
    configureWorktreeDir(() => path.join(tmp, 'worktrees'));
    const signal = new AbortController().signal;
    const dir = await worktreeForCommit(repo, head.slice(0, 7), signal);
    assert.equal(await worktreeForCommit(repo, head, signal), dir);
    assert.match(await readSource(dir, 'src/app.js', signal), /v = 1/);
    assert.match(await searchSource(dir, 'v = 1', signal), /src\/app\.js/);
    await removeWorktrees(repo);
    await assert.rejects(access(dir));
  });
});

test('repoRoot reports a missing git command', { skip: process.platform === 'win32' }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ops-git-missing-'));
  const previous = process.env.PATH;
  process.env.PATH = tmp;
  try {
    const { repoRoot } = await import('./repository.js');
    await assert.rejects(repoRoot(tmp), /未找到 git 命令/);
  } finally { process.env.PATH = previous; await rm(tmp, { recursive: true, force: true }); }
});
