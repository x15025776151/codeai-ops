import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import { createApiToken, isAuthorized } from './auth.js';

const TOKEN = 'test-access-token-0123456789abcdefghijkl';
let appServer: Server;
let url: string;

before(async () => {
  process.env.CODEAI_OPS_HOME = await mkdtemp(path.join(os.tmpdir(), 'ops-auth-'));
  process.env.NODE_ENV = 'test';
  const { startServer } = await import('./main.js');
  const runtime = await startServer({ restoreState: false, token: TOKEN });
  appServer = runtime.app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => appServer.once('listening', resolve));
  const address = appServer.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  url = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => appServer.close(() => resolve()));
  delete process.env.CODEAI_OPS_HOME;
  delete process.env.NODE_ENV;
});

test('auth helpers generate high-entropy tokens and compare bearer headers', () => {
  const first = createApiToken();
  const second = createApiToken();
  assert.notEqual(first, second);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(isAuthorized(undefined, 'secret'), false);
  assert.equal(isAuthorized('Bearer wrong', 'secret'), false);
  assert.equal(isAuthorized('secret', 'wrong'), false);
  assert.equal(isAuthorized('Bearer secret', 'secret'), true);
});

test('all API routes reject missing or wrong tokens and accept the valid one', async () => {
  for (const route of ['/api/v1/health', '/api/v1/projects', '/api/v1/auth/verify', '/api/v1/runs/missing/export.md', '/api/v1/runs/missing/events', '/api/v1/runs/missing/shares']) {
    const anonymous = await fetch(`${url}${route}`);
    assert.equal(anonymous.status, 401, `anonymous ${route}`);
    assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer');
    const wrong = await fetch(`${url}${route}`, { headers: { Authorization: 'Bearer wrong-token-wrong-token-wrong-token' } });
    assert.equal(wrong.status, 401, `wrong token ${route}`);
  }
  const verified = await fetch(`${url}/api/v1/auth/verify`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(verified.status, 200);
  const health = await fetch(`${url}/api/v1/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(health.status, 200);
});

test('static app shell and share entry stay public while public share API stays isolated', async () => {
  const page = await fetch(`${url}/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('<div id="root">'));

  const sharePage = await fetch(`${url}/share/sample-public-token-123456`);
  assert.equal(sharePage.status, 200);
  assert.ok((await sharePage.text()).includes('<div id="root">'));

  const missingShare = await fetch(`${url}/api/public/shares/missing-token-123456`);
  assert.equal(missingShare.status, 404);
});
