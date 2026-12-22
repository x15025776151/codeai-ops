import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSecrets } from './secrets.js';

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
