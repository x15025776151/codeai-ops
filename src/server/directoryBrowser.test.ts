import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listDirectory } from './directoryBrowser.js';

test('listDirectory lists subdirectories with absolute paths and parent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-dir-'));
  try {
    await mkdir(path.join(root, 'zeta'));
    await mkdir(path.join(root, 'alpha', 'nested'), { recursive: true });
    await writeFile(path.join(root, 'file.txt'), 'x');
    const listing = await listDirectory(root);
    assert.equal(listing.path, path.resolve(root));
    assert.equal(listing.parent, path.dirname(path.resolve(root)));
    assert.deepEqual(listing.directories.map(entry => entry.name), ['alpha', 'zeta']);
    assert.equal(listing.directories[0].path, path.join(path.resolve(root), 'alpha'));
    assert.ok(listing.roots.length > 0);
    const nested = await listDirectory(path.join(root, 'alpha'));
    assert.deepEqual(nested.directories.map(entry => entry.name), ['nested']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('listDirectory defaults to the home directory and has a null parent at the root', async () => {
  const home = await listDirectory();
  assert.equal(home.path, path.resolve(os.homedir()));
  const rootListing = await listDirectory(path.parse(path.resolve(os.homedir())).root);
  assert.equal(rootListing.parent, null);
});

test('listDirectory rejects missing directories', async () => {
  await assert.rejects(listDirectory(path.join(os.tmpdir(), 'ops-missing-dir-should-not-exist-xyz')));
});
