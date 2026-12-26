import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ensureExtractedClaudeCli, ensureExtractedClaudeJsCli } from './claudeRuntime.js';

const tempDirs: string[] = [];
async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-'));
  tempDirs.push(dir);
  return dir;
}
after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
});

function targetOf(dataDir: string): string {
  return path.join(dataDir, 'runtime', process.platform === 'win32' ? 'claude.exe' : 'claude');
}

test('首次释放写入文件与摘要', async () => {
  const dataDir = await makeDataDir();
  const result = await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => Buffer.from('v1'));
  assert.equal(result, targetOf(dataDir));
  assert.equal(await readFile(result, 'utf8'), 'v1');
  assert.equal(await readFile(`${result}.sha256`, 'utf8'), 'digest-1');
});

test('摘要一致时不重新加载内嵌内容', async () => {
  const dataDir = await makeDataDir();
  const first = await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => Buffer.from('v1'));
  assert.ok(first);
  const second = await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => {
    throw new Error('should not reload');
  });
  assert.equal(second, targetOf(dataDir));
  assert.equal(await readFile(second, 'utf8'), 'v1');
});

test('摘要变化时覆盖旧文件', async () => {
  const dataDir = await makeDataDir();
  await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => Buffer.from('v1'));
  const updated = await ensureExtractedClaudeCli(dataDir, 'digest-2', async () => Buffer.from('v2'));
  assert.equal(updated, targetOf(dataDir));
  assert.equal(await readFile(updated, 'utf8'), 'v2');
  assert.equal(await readFile(`${updated}.sha256`, 'utf8'), 'digest-2');
});

test('无内嵌内容时返回 undefined', async () => {
  const dataDir = await makeDataDir();
  const result = await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => undefined);
  assert.equal(result, undefined);
});

test('旧数据目录无摘要标记时重新释放', async () => {
  const dataDir = await makeDataDir();
  const target = targetOf(dataDir);
  await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => Buffer.from('v1'));
  await writeFile(target, 'legacy');
  await rm(`${target}.sha256`);
  const result = await ensureExtractedClaudeCli(dataDir, 'digest-1', async () => Buffer.from('v1'));
  assert.equal(result, target);
  assert.equal(await readFile(target, 'utf8'), 'v1');
  assert.equal(await readFile(`${target}.sha256`, 'utf8'), 'digest-1');
});

test('JS 版 CLI 释放 Node、cli.js 与包装脚本', async () => {
  const dataDir = await makeDataDir();
  const result = await ensureExtractedClaudeJsCli(
    dataDir, 'digest-js',
    async () => gzipSync(Buffer.from('node-binary')),
    async () => gzipSync(Buffer.from('console.log(1);')),
  );
  assert.equal(result, targetOf(dataDir));
  assert.equal(await readFile(result, 'utf8'), '#!/bin/sh\nexec "$(dirname "$0")/claude-node" "$(dirname "$0")/claude-cli.js" "$@"\n');
  assert.equal(await readFile(path.join(dataDir, 'runtime', 'claude-node'), 'utf8'), 'node-binary');
  assert.equal(await readFile(path.join(dataDir, 'runtime', 'claude-cli.js'), 'utf8'), 'console.log(1);');
  assert.equal(await readFile(`${result}.sha256`, 'utf8'), 'digest-js');
});

test('JS 版 CLI 摘要一致时不重新加载内嵌内容', async () => {
  const dataDir = await makeDataDir();
  await ensureExtractedClaudeJsCli(dataDir, 'digest-js', async () => gzipSync(Buffer.from('n')), async () => gzipSync(Buffer.from('c')));
  const again = await ensureExtractedClaudeJsCli(dataDir, 'digest-js', async () => {
    throw new Error('should not reload');
  }, async () => {
    throw new Error('should not reload');
  });
  assert.equal(again, targetOf(dataDir));
});

test('JS 版 CLI 摘要变化时覆盖旧文件', async () => {
  const dataDir = await makeDataDir();
  await ensureExtractedClaudeJsCli(dataDir, 'digest-1', async () => gzipSync(Buffer.from('n1')), async () => gzipSync(Buffer.from('c1')));
  await ensureExtractedClaudeJsCli(dataDir, 'digest-2', async () => gzipSync(Buffer.from('n2')), async () => gzipSync(Buffer.from('c2')));
  assert.equal(await readFile(path.join(dataDir, 'runtime', 'claude-node'), 'utf8'), 'n2');
  assert.equal(await readFile(path.join(dataDir, 'runtime', 'claude-cli.js'), 'utf8'), 'c2');
  assert.equal(await readFile(`${targetOf(dataDir)}.sha256`, 'utf8'), 'digest-2');
});

test('JS 版 CLI 缺少内嵌内容时返回 undefined', async () => {
  const dataDir = await makeDataDir();
  const result = await ensureExtractedClaudeJsCli(dataDir, 'digest-js', async () => undefined, async () => gzipSync(Buffer.from('c')));
  assert.equal(result, undefined);
});

test('并发释放同一摘要只执行一次', async () => {
  const dataDir = await makeDataDir();
  let loads = 0;
  const load = async () => { loads++; return Buffer.from('v1'); };
  const [first, second] = await Promise.all([
    ensureExtractedClaudeCli(dataDir, 'digest-shared', load),
    ensureExtractedClaudeCli(dataDir, 'digest-shared', load),
  ]);
  assert.equal(first, targetOf(dataDir));
  assert.equal(second, first);
  assert.equal(loads, 1);
  assert.equal(await readFile(first!, 'utf8'), 'v1');
});
