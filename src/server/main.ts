import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import express from 'express';
import type { AgentEngineId } from '../shared/contracts.js';
import type { DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './connectors.js';
import { createSecrets } from './secrets.js';
import { assetBuffer, isSeaMode } from './assets.js';
import { createApiToken, isAuthorized } from './auth.js';
import { listenWithFallback, startupErrorMessage } from './listen.js';
import { log } from './log.js';
import { createProjectLock, LockConflictError } from './projectLock.js';
import { CodeAIDiagnosticAgent } from './codeaiAgent.js';
import { RunEventBus } from './runEvents.js';
import { createStore } from './store.js';
import { bootstrapDir, resolveDataDir } from './storage.js';
import { TestEnvironmentService } from './testEnvironment.js';
import { ModelConfigService } from './modelConfig.js';
import type { RouteDeps, StorageState } from './routes/deps.js';
import { registerLabRoutes } from './routes/lab.js';
import { migrateDockerViaResources } from './resourceMigration.js';
import { configureWorktreeDir } from './repoWorktree.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerProjectMemoryRoutes } from './routes/projectMemories.js';
import { registerProjectSkillRoutes } from './routes/projectSkills.js';
import { registerDataCatalogRoutes } from './routes/dataCatalog.js';
import { registerSkillDraftRoutes } from './routes/skillDraft.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerSystemRoutes } from './routes/system.js';

const here = (() => {
  try { const url = import.meta.url; if (url) return path.dirname(fileURLToPath(url)); } catch { /* bundled cjs */ }
  return process.cwd();
})();
let dataDir = process.env.CODEAI_OPS_HOME || bootstrapDir();
const port = Number(process.env.CODEAI_OPS_PORT || 38771);
const defaultEngine: AgentEngineId = process.env.CODEAI_OPS_AGENT_ENGINE === 'claude' ? 'claude' : 'codeai';
const storageState: StorageState = {
  source: process.env.CODEAI_OPS_HOME ? 'env' : 'default',
  envLocked: !!process.env.CODEAI_OPS_HOME,
};
let secrets: SecretStore = createSecrets(dataDir);
let providedSecrets = false;
const secretsRef: SecretStore = {
  get: id => secrets.get(id),
  set: (id, value) => secrets.set(id, value),
  delete: id => secrets.delete(id),
};
const controllers = new Map<string, AbortController>();
const activeRuns = new Set<Promise<void>>();
let configuredAgent: DiagnosticAgentPort | undefined;
let sharedCodeaiAgent: CodeAIDiagnosticAgent | undefined;
const app = express();
let environment: TestEnvironmentService;
let modelConfig: ModelConfigService;
const store = createStore({ getDataDir: () => dataDir, isTestProject: id => environment.isTestProject(id) });
const { projects, runs } = store;
const persist = store.persist;
/** 数据目录变更后重绑依赖目录的服务；外部注入的 secrets 不随目录切换。 */
function bindDataDir(dir: string) {
  dataDir = dir;
  sharedCodeaiAgent = undefined;
  configureWorktreeDir(() => path.join(dataDir, 'worktrees'));
  if (!providedSecrets) secrets = createSecrets(dir);
  environment = new TestEnvironmentService(path.join(dir, 'test-environment'), secretsRef, projects);
  modelConfig = new ModelConfigService(dir, secretsRef);
}
bindDataDir(dataDir);
const runEvents = new RunEventBus();
const projectLock = createProjectLock(
  projectId => [...controllers.keys()].some(id => runs.get(id)?.projectId === projectId),
  () => controllers.size > 0,
);

app.disable('x-powered-by');
let apiToken: string | false = createApiToken();
app.use('/api', (req, res, next) => {
  if (apiToken === false || isAuthorized(req.headers.authorization, apiToken)) { next(); return; }
  res.setHeader('WWW-Authenticate', 'Bearer');
  res.status(401).json({ error: '未授权：请携带有效的访问令牌（启动终端打印的 Access token）' });
});
app.use(express.json({ limit: '2mb' }));

const deps: RouteDeps = {
  app, store, persist, secrets: secretsRef,
  dataDir: () => dataDir,
  environment: () => environment,
  modelConfig: () => modelConfig,
  controllers, activeRuns, projectLock, runEvents,
  storage: storageState,
  rebindDataDir: bindDataDir,
  defaultEngine,
  configuredAgent: () => configuredAgent,
  codeaiAgent: () => (sharedCodeaiAgent ??= new CodeAIDiagnosticAgent(path.join(dataDir, 'agent-runtime'), modelConfig)),
};
registerSystemRoutes(deps);
registerProjectRoutes(deps);
registerProjectMemoryRoutes(deps);
registerProjectSkillRoutes(deps);
registerDataCatalogRoutes(deps);
registerSkillDraftRoutes(deps);
if (process.env.CODEAI_OPS_ENABLE_LAB === '1') registerLabRoutes(deps);
registerRunRoutes(deps);

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) return;
  if (err instanceof LockConflictError) { res.status(409).json({ error: err.message }); return; }
  const status = err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number' ? (err as { status: number }).status : 500;
  const detail = err instanceof Error ? err.message : String(err);
  if (status >= 500) log('error', 'http.unhandled', { status, detail });
  res.status(status).json({ error: status >= 500 ? '服务器内部错误，请稍后重试' : detail });
});

const html = `<!doctype html><html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ops Desk</title></head><body><div id="root"></div><script type="module" src="/src/client/main.tsx"></script></body></html>`;
const ASSET_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
app.get('/', async (_req, res) => {
  const page = await assetBuffer('web/index.html');
  res.type('html').send(page ? page.toString('utf8') : html);
});
app.get('/assets/:name', async (req, res) => {
  if (!/^[A-Za-z0-9._-]+$/.test(req.params.name)) { res.status(404).end(); return; }
  const file = await assetBuffer(`web/assets/${req.params.name}`);
  if (!file) { res.status(404).end(); return; }
  res.setHeader('Content-Type', ASSET_MIME[path.extname(req.params.name).toLowerCase()] ?? 'application/octet-stream');
  res.send(file);
});
if (!isSeaMode() && process.env.NODE_ENV !== 'production') app.use('/src', express.static(path.join(here, '../client')));

async function restore() {
  await store.flush().catch(() => undefined);
  const resolved = await resolveDataDir();
  bindDataDir(resolved.dir);
  storageState.source = resolved.source;
  storageState.envLocked = resolved.envLocked;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await store.restore();
  await migrateDockerViaResources(projects.values(), secretsRef, persist);
  await environment.restore();
}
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
  configuredAgent = options.agent;
  if (options.secrets) { secrets = options.secrets; providedSecrets = true; }
  if (options.restoreState !== false) {
    try { await restore(); }
    catch (error) {
      throw new Error(`恢复数据失败（数据目录：${dataDir}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  if (!options.listen) return { app, port, projects, runs, secrets, flush: store.flush };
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
  return { app, port: actualPort, server, projects, runs, secrets, flush: store.flush };
}
async function bootstrap() {
  if (process.env.NODE_ENV === 'test') return;
  const runtime = await startServer({ listen: true });
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const controller of controllers.values()) controller.abort();
    runtime.server?.close();
    if (activeRuns.size) {
      await Promise.race([Promise.allSettled([...activeRuns]), new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    await store.flush().catch(() => undefined);
    await persist().catch(() => undefined);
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
