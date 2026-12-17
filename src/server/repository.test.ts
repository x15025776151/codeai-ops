import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffSource, isSource, readSource, searchSource } from './repository.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
  for (const path of ['../.env', '.env', 'config/passwords.yml', 'node_modules/pkg/a.js', 'vendor/key.pem', 'src/../../etc/passwd', 'src\\main.ts']) assert.equal(isSource(path), false, path);
  for (const path of ['src/main.ts', 'src/config/example.yml', 'pom.xml', 'compose.yaml', 'docs/runbook.md']) assert.equal(isSource(path), true, path);
});

test('repository evidence reads file contents and finds source snippets', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-repository-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'payment.mjs'), "export function payment(env) { if (!env.PAYMENTS_SIGNING_KEY) throw Error('missing'); }\n");
    await git(root, 'init'); await git(root, 'add', '.');
    const content = await readSource(root, 'src/payment.mjs', new AbortController().signal);
    assert.match(content, /PAYMENTS_SIGNING_KEY/);
    assert.match((await searchSource(root, 'PAYMENTS_SIGNING_KEY', new AbortController().signal)).join('\n'), /src\/payment\.mjs/);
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
    const head = await gitOut(root, 'rev-parse', 'HEAD');
    assert.equal(await diffSource(root, head, signal), '生产 commit 与 HEAD 之间没有差异');
    await assert.rejects(diffSource(root, 'abcdef1234567', signal), /不存在于仓库历史中/);
    await assert.rejects(diffSource(root, 'not-a-sha', signal), /7–40/);
    await assert.rejects(diffSource(root, base, signal, '../etc/passwd'), /不在可读取/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
