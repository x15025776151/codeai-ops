import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { encryptingSecretStore } from './secrets.js';

/** 测试默认不触碰真实系统钥匙串，需要时由用例显式注入 legacy reader。 */
const createSecrets = (dir: string) => encryptingSecretStore(dir, async () => undefined);

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'ops-secrets-'));
}

test('secrets are stored encrypted and decrypt back to the original value', async () => {
  const dir = await tempDir();
  const store = createSecrets(dir);
  await store.set('resource-1', 'secret-value');
  const raw = await readFile(path.join(dir, 'secrets.json'), 'utf8');
  assert.doesNotMatch(raw, /secret-value/);
  const parsed = JSON.parse(raw) as { version: number; entries: Record<string, { iv: string; tag: string; data: string }> };
  assert.equal(parsed.version, 2);
  assert.ok(parsed.entries['resource-1'].iv && parsed.entries['resource-1'].tag && parsed.entries['resource-1'].data);
  assert.equal(await store.get('resource-1'), 'secret-value');
  if (process.platform !== 'win32') {
    assert.equal((await stat(path.join(dir, 'secrets.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(dir, 'secret.key'))).mode & 0o777, 0o600);
  }
});

test('a fresh store instance on the same data directory can decrypt and delete', async () => {
  const dir = await tempDir();
  await createSecrets(dir).set('resource-1', 'value-1');
  const reopened = createSecrets(dir);
  assert.equal(await reopened.get('resource-1'), 'value-1');
  await reopened.delete('resource-1');
  await assert.rejects(() => reopened.get('resource-1'), /Secret not found/);
  await reopened.delete('not-exist');
});

test('setting the same id twice returns the latest value', async () => {
  const dir = await tempDir();
  const store = createSecrets(dir);
  await store.set('resource-1', 'value-1');
  await store.set('resource-1', 'value-2');
  assert.equal(await store.get('resource-1'), 'value-2');
});

test('legacy plaintext secrets.json stays readable and migrates to encrypted format on write', async () => {
  const dir = await tempDir();
  await writeFile(path.join(dir, 'secrets.json'), JSON.stringify({ 'legacy-1': 'plain-value' }));
  const store = createSecrets(dir);
  assert.equal(await store.get('legacy-1'), 'plain-value');
  await store.set('new-1', 'new-value');
  const raw = await readFile(path.join(dir, 'secrets.json'), 'utf8');
  assert.doesNotMatch(raw, /plain-value/);
  assert.doesNotMatch(raw, /new-value/);
  assert.equal(await store.get('legacy-1'), 'plain-value');
  assert.equal(await store.get('new-1'), 'new-value');
});

test('missing secret.key with encrypted entries fails loudly instead of dropping credentials', async () => {
  const dir = await tempDir();
  await createSecrets(dir).set('resource-1', 'value-1');
  await rm(path.join(dir, 'secret.key'));
  const store = createSecrets(dir);
  await assert.rejects(() => store.get('resource-1'), /凭据密钥缺失/);
  await assert.rejects(() => store.set('resource-1', 'value-2'), /凭据密钥缺失/);
  await assert.rejects(() => store.set('resource-2', 'value-2'), /凭据密钥缺失/);
});

test('concurrent sets keep every entry', async () => {
  const dir = await tempDir();
  const store = createSecrets(dir);
  await Promise.all([1, 2, 3, 4, 5].map(i => store.set(`id-${i}`, `value-${i}`)));
  for (const i of [1, 2, 3, 4, 5]) assert.equal(await store.get(`id-${i}`), `value-${i}`);
});

test('ciphertext moved to another id fails to decrypt', async () => {
  const dir = await tempDir();
  const store = createSecrets(dir);
  await store.set('id-a', 'value-a');
  const file = JSON.parse(await readFile(path.join(dir, 'secrets.json'), 'utf8')) as { version: number; entries: Record<string, unknown> };
  file.entries['id-b'] = file.entries['id-a'];
  await writeFile(path.join(dir, 'secrets.json'), JSON.stringify(file));
  assert.equal(await store.get('id-a'), 'value-a');
  await assert.rejects(() => store.get('id-b'), /无法解密/);
});

test('get() falls back to the legacy system secret and persists it encrypted', async () => {
  const dir = await tempDir();
  const store = encryptingSecretStore(dir, async (_d, id) => id === 'old-id' ? 'legacy-pw' : undefined);
  assert.equal(await store.get('old-id'), 'legacy-pw');
  const raw = await readFile(path.join(dir, 'secrets.json'), 'utf8');
  assert.doesNotMatch(raw, /legacy-pw/);
  const parsed = JSON.parse(raw) as { version: number; entries: Record<string, { iv: string; tag: string; data: string }> };
  assert.equal(parsed.version, 2);
  assert.ok(parsed.entries['old-id'].iv && parsed.entries['old-id'].tag && parsed.entries['old-id'].data);
  // 迁移结果用真实 Reader 的 store 也可读
  assert.equal(await encryptingSecretStore(dir, async () => undefined).get('old-id'), 'legacy-pw');
});

test('get() throws Secret not found when the legacy reader also misses', async () => {
  const dir = await tempDir();
  const store = encryptingSecretStore(dir, async () => undefined);
  await assert.rejects(() => store.get('ghost-id'), /Secret not found/);
});

test('existing entry does not consult the legacy reader', async () => {
  const dir = await tempDir();
  let calls = 0;
  const store = encryptingSecretStore(dir, async () => { calls++; return 'legacy'; });
  await store.set('id-1', 'saved-value');
  calls = 0;
  assert.equal(await store.get('id-1'), 'saved-value');
  assert.equal(calls, 0);
});

test('decrypt failure does not fall back to the legacy reader', async () => {
  const dir = await tempDir();
  let calls = 0;
  const store = encryptingSecretStore(dir, async () => { calls++; return 'legacy'; });
  await store.set('id-1', 'saved-value');
  await rm(path.join(dir, 'secret.key'));
  calls = 0;
  await assert.rejects(() => store.get('id-1'), /凭据密钥缺失/);
  assert.equal(calls, 0);
});
