import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureExtractedClaudeCli } from './claudeRuntime.js';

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
