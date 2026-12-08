import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSource, readSource, searchSource } from './repository.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve() : reject(new Error('git failed')));
});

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
