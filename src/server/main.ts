import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import express from 'express';
import type { DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './connectors.js';
import { assetBuffer, isSeaMode } from './assets.js';
import { createApiToken, isAuthorized } from './auth.js';
import { createOpsKernel } from './kernel.js';
import { listenWithFallback, startupErrorMessage } from './listen.js';
import { log } from './log.js';

const here = (() => {
  try { const url = import.meta.url; if (url) return path.dirname(fileURLToPath(url)); } catch { /* bundled cjs */ }
  return process.cwd();
})();
const port = Number(process.env.CODEAI_OPS_PORT || 38771);
const kernel = createOpsKernel();
const app = express();

app.disable('x-powered-by');
let apiToken: string | false = createApiToken();
app.use('/api/public', kernel.publicRouter);
app.use('/api', (req, res, next) => {
  if (apiToken === false || isAuthorized(req.headers.authorization, apiToken)) { next(); return; }
  res.setHeader('WWW-Authenticate', 'Bearer');
  res.status(401).json({ error: '未授权：请携带有效的访问令牌（启动终端打印的 Access token）' });
});
app.use('/api', kernel.router);

const html = `<!doctype html><html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ops Desk</title></head><body><div id="root"></div><script type="module" src="/src/client/main.tsx"></script></body></html>`;
const ASSET_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
const sendAppShell = async (_req: express.Request, res: express.Response) => {
  const page = await assetBuffer('web/index.html');
  res.type('html').send(page ? page.toString('utf8') : html);
};
app.get('/', sendAppShell);
app.get('/share/:token', sendAppShell);
app.get('/assets/:name', async (req, res) => {
  if (!/^[A-Za-z0-9._-]+$/.test(req.params.name)) { res.status(404).end(); return; }
  const file = await assetBuffer(`web/assets/${req.params.name}`);
  if (!file) { res.status(404).end(); return; }
  res.setHeader('Content-Type', ASSET_MIME[path.extname(req.params.name).toLowerCase()] ?? 'application/octet-stream');
  res.send(file);
});
if (!isSeaMode() && process.env.NODE_ENV !== 'production') app.use('/src', express.static(path.join(here, '../client')));

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((entry): entry is os.NetworkInterfaceInfo => !!entry && entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry.address);
}
function openBrowser(url: string) {
  if (process.env.CODEAI_OPS_NO_OPEN === '1' || !isSeaMode()) return;
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* opening a browser is best effort */ }
}

export async function startServer(options: { listen?: boolean; restoreState?: boolean; agent?: DiagnosticAgentPort; secrets?: SecretStore; token?: string | false } = {}) {
  if (options.token !== undefined) apiToken = options.token; // undefined 保持当前值，避免重复调用 startServer 的测试被重置
  kernel.configureRuntime({ agent: options.agent, secrets: options.secrets });
  if (options.restoreState !== false) {
    try { await kernel.restore(); }
    catch (error) {
      throw new Error(`恢复数据失败（数据目录：${kernel.dataDir()}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const { projects, runs, secrets, flush } = kernel;
  if (!options.listen) return { app, port, projects, runs, secrets, flush };
  const host = process.env.CODEAI_OPS_HOST || '0.0.0.0';
  const { server, port: actualPort } = await listenWithFallback(app, { host, startPort: port, allowIncrement: !process.env.CODEAI_OPS_PORT });
  if (actualPort !== port) log('warn', 'server.port.fallback', { requested: port, actual: actualPort });
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 10_000;
  console.log(`Ops Desk on http://127.0.0.1:${actualPort}`);
  if (host !== '127.0.0.1' && host !== 'localhost') {
    for (const ip of lanAddresses()) console.log(`  LAN: http://${ip}:${actualPort}`);
  }
  if (apiToken !== false) console.log(`Access token: ${apiToken}`);
  openBrowser(`http://127.0.0.1:${actualPort}`);
  return { app, port: actualPort, server, projects, runs, secrets, flush };
}

async function bootstrap() {
  if (process.env.NODE_ENV === 'test') return;
  const runtime = await startServer({ listen: true });
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    runtime.server?.close();
    await kernel.shutdown();
    process.exit(0);
  }
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

void bootstrap().catch((error: unknown) => {
  const err = error as (NodeJS.ErrnoException & { port?: number });
  const host = process.env.CODEAI_OPS_HOST || '0.0.0.0';
  const message = startupErrorMessage(err, host, typeof err?.port === 'number' ? err.port : port);
  log('error', 'server.startup.failed', { code: err?.code, message });
  process.stderr.write(`${message}\n`, () => process.exit(1));
});
