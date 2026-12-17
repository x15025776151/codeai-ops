import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binName = `ops-desk-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;
const binPath = path.join(root, 'release', binName);
const temp = mkdtempSync(path.join(os.tmpdir(), 'ops-binary-smoke-'));
const repo = path.join(temp, 'repo');
mkdirSync(repo);

const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
git('init');
writeFileSync(path.join(repo, 'index.js'), 'export const ok = true;\n');
git('add', '.');
git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.com', 'commit', '-m', 'init');

const port = 40000 + (process.pid % 10000);
const base = `http://127.0.0.1:${port}`;
const child = spawn(binPath, [], {
  env: { ...process.env, CODEAI_OPS_HOME: path.join(temp, 'data'), CODEAI_OPS_PORT: String(port), CODEAI_OPS_HOST: '127.0.0.1', CODEAI_OPS_NO_OPEN: '1', NODE_ENV: 'production' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
let token = '';
child.stdout.on('data', data => { logs += data.toString(); });
child.stderr.on('data', data => { logs += data.toString(); });

async function request(method, route, body, { auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${route}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 100; attempt++) {
    token = /Access token:\s*(\S+)/.exec(logs)?.[1] ?? token;
    if (token) {
      try {
        const response = await fetch(`${base}/api/v1/health`, { headers: { Authorization: `Bearer ${token}` } });
        if (response.ok) return;
      } catch { /* not ready */ }
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`Server did not become healthy.\n${logs}`);
}

const check = (condition, message) => { if (!condition) throw new Error(message); };

try {
  await waitForHealth();

  const anonymousApi = await request('GET', '/api/v1/agent-engine', undefined, { auth: false });
  check(anonymousApi.status === 401, `anonymous API request should be 401 (got ${anonymousApi.status})`);

  const page = await request('GET', '/', undefined, { auth: false });
  check(page.status === 200 && page.text.includes('<div id="root">'), `GET / failed (${page.status})`);

  const script = /src="(\/assets\/[^"]+\.js)"/.exec(page.text)?.[1];
  check(!!script, 'No hashed JS asset referenced by index.html');
  const asset = await request('GET', script, undefined, { auth: false });
  check(asset.status === 200 && (asset.headers.get('content-type') ?? '').includes('javascript'), `GET ${script} failed (${asset.status})`);

  const engine = JSON.parse((await request('GET', '/api/v1/agent-engine')).text).data;
  check(engine.default === 'codeai', `default engine is ${engine.default}`);

  const projectResponse = await request('POST', '/api/v1/projects', { name: 'smoke', repositories: [{ name: 'smoke', path: repo }] });
  check(projectResponse.status === 201, `POST /projects failed (${projectResponse.status}): ${projectResponse.text}`);

  const exported = await request('POST', '/api/v1/env/export', { includeModelConfig: true, includeSecrets: false });
  check(exported.status === 200, `env export failed (${exported.status}): ${exported.text}`);
  const bundle = JSON.parse(exported.text).data;
  check(bundle.format === 'codeai-ops-env' && bundle.projects.length === 1, 'unexpected env bundle');

  const validated = await request('POST', '/api/v1/env/import/validate', { bundle });
  check(validated.status === 200, `env validate failed (${validated.status}): ${validated.text}`);
  const summary = JSON.parse(validated.text).data;
  check(summary.projects[0].repositories[0].exists === true, 'repo path should exist');

  console.log('Binary smoke test passed:', binPath);
} finally {
  child.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 300));
  if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(temp, { recursive: true, force: true });
}
