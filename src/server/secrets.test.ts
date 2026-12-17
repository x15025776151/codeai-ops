import assert from 'node:assert/strict';
import { mkdtemp, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileSecretStore } from './secrets.js';

test('fileSecretStore persists set/get/delete and keeps owner-only permissions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-secrets-'));
  const file = path.join(dir, 'secrets.json');
  const store = fileSecretStore(file);
  await store.set('resource-1', 'secret-value');
  assert.equal(await store.get('resource-1'), 'secret-value');
  assert.equal(await fileSecretStore(file).get('resource-1'), 'secret-value');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  await store.delete('resource-1');
  await assert.rejects(() => store.get('resource-1'));
  await store.delete('not-exist');
});
