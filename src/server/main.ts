import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import express from 'express';
import { projectInput, resourceRequest, resourceValidationRequest, runInput, type Project, type Resource, type Run, type RunStatus } from '../shared/contracts.js';
import { modelConfigInput } from '../shared/modelConfig.js';
import { claudeAgent } from './agent.js';
import { CodeAIDiagnosticAgent } from './codeaiAgent.js';
import { diagnose, appendEvent, eventTime } from './diagnosis.js';
import { repoRoot } from './repository.js';
import { osSecrets } from './secrets.js';
import { validateResource, type SecretStore } from './connectors.js';
import { excerpt } from './redaction.js';
import { TestEnvironmentService } from './testEnvironment.js';
import { ModelConfigService } from './modelConfig.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(process.env.CODEAI_OPS_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.codeai-ops'));
const port = Number(process.env.CODEAI_OPS_PORT || 38771);
const agentEngine = process.env.CODEAI_OPS_AGENT_ENGINE === 'codeai' ? 'codeai' : 'claude';
const agentHome = path.join(dataDir, 'agent-runtime');
const expectedToken = process.env.CODEAI_OPS_TOKEN || randomBytes(32).toString('base64url');
const secrets = osSecrets(path.join(here, '../..'), dataDir);
const projects = new Map<string, Project>();
const runs = new Map<string, Run>();
const evaluations = new Map<string, Run>();
const controllers = new Map<string, AbortController>();
const subscribers = new Map<string, Set<express.Response>>();
const app = express();
const execFileAsync = promisify(execFile);
const environment = new TestEnvironmentService(path.join(dataDir, 'test-environment'), secrets, projects);
const modelConfig = new ModelConfigService(dataDir, secrets);
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
app.get('/api/v1/health', (_req, res) => res.json({ status: 'ok', version: '1.0.0' }));
function auth(request: express.Request, response: express.Response, next: express.NextFunction) {
  const supplied = request.header('authorization')?.replace(/^Bearer\s+/i, '') || '';
  const left = Buffer.from(supplied);
  const right = Buffer.from(expectedToken);
  if (left.length !== right.length || !timingSafeEqual(left, right)) { response.status(401).json({ error: 'Unauthorized' }); return; }
  next();
}
app.use('/api/v1', auth);
app.post('/api/v1/projects/pick-directory', async (_req, res) => {
  try {
    let selectedPath = '';
    if (process.platform === 'darwin') {
      const result = await execFileAsync('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择 Git 仓库目录")'], { timeout: 120_000, maxBuffer: 16_384 });
      selectedPath = result.stdout.trim().replace(/\/$/, '');
    } else if (process.platform === 'win32') {
      const script = 'Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = "选择 Git 仓库目录"; if ($dialog.ShowDialog() -eq "OK") { $dialog.SelectedPath }';
      const result = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 120_000, maxBuffer: 16_384, windowsHide: true });
      selectedPath = result.stdout.trim();
    } else {
      const result = await execFileAsync('zenity', ['--file-selection', '--directory', '--title=选择 Git 仓库目录'], { timeout: 120_000, maxBuffer: 16_384 });
      selectedPath = result.stdout.trim();
    }
    if (!selectedPath) { res.status(204).end(); return; }
    res.json({ data: { path: selectedPath } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { res.status(500).json({ error: '目录选择器返回内容过长' }); return; }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { res.status(501).json({ error: '当前系统未安装可用的目录选择器，请手动填写仓库绝对路径' }); return; }
    res.status(204).end();
  }
});
app.get('/api/v1/model-config', async (_req, res) => res.json({ data: (await modelConfig.read()).config }));
app.put('/api/v1/model-config', async (req, res) => {
  try {
    const input = modelConfigInput.parse(req.body);
    if (!input.apiKey && !(await modelConfig.read()).config.keyConfigured) { res.status(400).json({ error: 'API Key is required for the first save' }); return; }
    const { apiKey, ...stored } = input;
    res.json({ data: await modelConfig.save(stored, apiKey) });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
});
app.post('/api/v1/model-config/test', async (req, res) => {
  try { res.json({ data: await modelConfig.test(req.body) }); }
  catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Model connection test failed' }); }
});
function publish(run: Run, fields: Parameters<typeof appendEvent>[1]) {
  const event = appendEvent(run, fields);
  for (const client of subscribers.get(run.id) ?? []) client.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
function publicProject(project: Project) {
  return { ...project, resources: project.resources.map(resource => { const { id, kind, name, host, port, username } = resource; return { id, kind, name, host, port, username, ...(resource.kind === 'ssh' ? { fingerprint: resource.fingerprint, logs: resource.logs, units: resource.units } : resource.kind === 'mysql' || resource.kind === 'postgresql' ? { via: resource.via, database: resource.database, views: resource.views } : { via: resource.via }) }; }) };
}
function validatePath(value: string) {
  if (!path.isAbsolute(value) || value.includes('\0')) throw new Error('Path must be absolute');
  return value;
}
app.get('/api/v1/projects', (_req, res) => res.json({ data: [...projects.values()].filter(project => !environment.isTestProject(project.id)).map(publicProject) }));
app.post('/api/v1/projects', async (req, res) => {
  try {
    const input = projectInput.parse(req.body);
    const root = await repoRoot(validatePath(input.path));
    if ([...projects.values()].some(project => project.path === root)) { res.status(409).json({ error: 'Repository already exists' }); return; }
    const project: Project = { id: randomUUID(), ...input, path: root, resources: [] };
    projects.set(project.id, project);
    await persist();
    res.status(201).json({ data: publicProject(project) });
  } catch { res.status(400).json({ error: 'Select a readable local Git repository' }); }
});
app.delete('/api/v1/projects/:id', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project || environment.isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
  for (const resource of project.resources) await secrets.delete(resource.id).catch(() => undefined);
  projects.delete(project.id);
  await persist();
  res.status(204).end();
});
app.post('/api/v1/projects/:id/scan', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  try {
    const { scanRepo } = await import('./repository.js');
    res.json({ data: await scanRepo(project.path, AbortSignal.timeout(10_000)) });
  } catch { res.status(400).json({ error: 'Repository scan failed' }); }
});
app.post('/api/v1/projects/:id/resources/validate', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  try {
    const { config, secret } = resourceValidationRequest.parse(req.body);
    if (config.kind !== 'ssh' && !project.resources.some(resource => resource.kind === 'ssh' && resource.id === config.via)) throw new Error('Add an SSH jump host first');
    const candidate = { ...config, id: randomUUID() } as Resource;
    const result = await validateResource(project, candidate, secret, secrets, AbortSignal.timeout(12_000));
    res.json({ data: result });
  } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Resource connection validation failed' }); }
});
app.post('/api/v1/projects/:id/resources', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  try {
    const { config, secret } = resourceRequest.parse(req.body);
    if (project.id === environment.projectId) { res.status(403).json({ error: 'Use the isolated lab provisioning flow for test resources' }); return; }
    if (config.kind !== 'ssh' && !project.resources.some(resource => resource.kind === 'ssh' && resource.id === config.via)) throw new Error('Add the SSH jump host first');
    const resource: Resource = { ...config, id: randomUUID() };
    if (resource.kind !== 'ssh' && project.resources.some(entry => entry.id === resource.via && entry.kind !== 'ssh')) throw new Error('Invalid SSH reference');
    project.resources.push(resource);
    try { await secrets.set(resource.id, secret); }
    catch (error) { project.resources = project.resources.filter(item => item.id !== resource.id); throw error; }
    await persist();
    res.status(201).json({ data: publicProject(project).resources.at(-1) });
  } catch { res.status(400).json({ error: 'Invalid resource configuration or credential storage failed' }); }
});
app.delete('/api/v1/projects/:id/resources/:resourceId', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  const resource = project.resources.find(item => item.id === req.params.resourceId);
  if (!resource) { res.status(404).json({ error: 'Resource not found' }); return; }
  if (resource.kind === 'ssh' && project.resources.some(item => item.kind !== 'ssh' && item.via === resource.id)) { res.status(409).json({ error: 'Remove dependent resources first' }); return; }
  project.resources = project.resources.filter(item => item.id !== resource.id);
  await secrets.delete(resource.id).catch(() => undefined);
  await persist();
  res.status(204).end();
});
app.get('/api/v1/test-environment/status', async (_req, res) => res.json({ data: await environment.status() }));
app.get('/api/v1/test-environment/scenarios', async (_req, res) => res.json({ data: await environment.listScenarios() }));
app.post('/api/v1/test-environment/start', async (_req, res) => {
  try {
    const status = await environment.start();
    if (environment.projectId) await persist();
    res.json({ data: status });
  }
  catch (error) { res.status(503).json({ error: error instanceof Error ? error.message : 'Test environment failed to start' }); }
});
app.post('/api/v1/test-environment/stop', async (req, res) => {
  try { await environment.stop(req.body?.removeVolumes === true); await persist(); res.json({ data: { stopped: true } }); }
  catch { res.status(500).json({ error: 'Test environment shutdown failed' }); }
});
app.post('/api/v1/test-environment/inject/:scenarioId', async (req, res) => {
  try { res.json({ data: await environment.inject(req.params.scenarioId) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario injection failed' }); }
});
app.post('/api/v1/test-environment/trigger', async (req, res) => {
  try { res.json({ data: await environment.triggers(String(req.body?.scenarioId ?? '')) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario trigger lookup failed' }); }
});
app.post('/api/v1/test-environment/probe/:route', async (req, res) => {
  try { res.json({ data: await environment.probe(req.params.route) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario probe failed' }); }
});
app.post('/api/v1/test-environment/reset', async (_req, res) => {
  try { res.json({ data: await environment.resetScenario() }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario reset failed' }); }
});
app.get('/api/v1/test-environment/evaluations', (_req, res) => res.json({ data: [...evaluations.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }));
app.get('/api/v1/runs', (_req, res) => res.json({ data: [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100) }));
app.post('/api/v1/runs', async (req, res) => {
  try {
    const input = runInput.parse(req.body);
    const project = projects.get(input.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (input.scenarioId && input.projectId !== environment.projectId) { res.status(403).json({ error: 'Scenarios can only be attached to the isolated test project' }); return; }
    if (input.scenarioId) {
      if (!(await environment.status()).running) { res.status(409).json({ error: 'Start the isolated test environment first' }); return; }
      const currentScenario = await environment.scenarioStatus() as { active?: string };
      if (currentScenario.active !== input.scenarioId) { res.status(409).json({ error: 'Inject and trigger this scenario before starting its evaluation' }); return; }
    }
    const run: Run = { id: randomUUID(), projectId: project.id, symptom: input.symptom, engine: agentEngine, ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}), createdAt: eventTime(), status: 'running', events: [] };
    const controller = new AbortController();
    runs.set(run.id, run);
    controllers.set(run.id, controller);
    publish(run, { type: 'state', status: 'running' });
    res.status(202).json({ data: run });
    void diagnose(run, project, agentEngine === 'codeai' ? new CodeAIDiagnosticAgent(agentHome) : claudeAgent(project.path, modelConfig), secrets, controller.signal, event => publish(run, event)).then(async status => {
      run.status = status;
      if (status === 'completed' && run.scenarioId) run.evaluation = await environment.evaluate(run);
      finish(run, status);
      if (run.scenarioId) { evaluations.set(run.id, run); await persist(); }
    }).finally(() => controllers.delete(run.id));
  } catch { res.status(400).json({ error: 'Invalid symptom or model-consent acknowledgement' }); }
});
function finish(run: Run, status: RunStatus) {
  run.status = status;
  publish(run, { type: 'state', status });
  persist().catch(() => undefined);
}
app.post('/api/v1/runs/:id/cancel', (req, res) => {
  const controller = controllers.get(req.params.id);
  if (!controller) { res.status(409).json({ error: 'Run is not active' }); return; }
  controller.abort();
  res.status(202).json({ data: { cancelled: true } });
});
app.get('/api/v1/runs/:id/events', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
  res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const last = Number(req.header('last-event-id') || req.query.after || 0);
  for (const event of run.events) if (event.seq > last) res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  if (run.status !== 'running') { res.end(); return; }
  const clients = subscribers.get(run.id) ?? new Set<express.Response>();
  clients.add(res);
  subscribers.set(run.id, clients);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
  req.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
});
const html = `<!doctype html><html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ops Desk</title></head><body><div id="root"></div><script type="module" src="/src/client/main.tsx"></script></body></html>`;
app.get('/', async (_req, res) => {
  res.type('html').send(await readFile(path.join(here, '../../public-build/index.html'), 'utf8').catch(() => html));
});
app.use('/src', express.static(path.join(here, '../client')));
app.use('/assets', express.static(path.join(here, '../../public-build/assets')));
let persistQueue = Promise.resolve();
async function persist() {
  const payload = JSON.stringify({ projects: [...projects.values()].filter(project => !environment.isTestProject(project.id)), runs: [...runs.values()].filter(run => !environment.isTestProject(run.projectId)).slice(-100), evaluations: [...evaluations.values()].slice(0, 100) });
  const write = async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const temp = path.join(dataDir, `state.${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(payload); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, path.join(dataDir, 'state.json'));
  };
  persistQueue = persistQueue.then(write, write);
  await persistQueue;
}
async function restore() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  try {
    const state = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8')) as { projects: Project[]; runs: Run[]; evaluations?: Run[] };
    for (const project of state.projects) {
      if (await repoRoot(project.path).then(root => root === project.path, () => false)) projects.set(project.id, project);
    }
    for (const run of state.runs) if (projects.has(run.projectId) && run.status !== 'running') runs.set(run.id, run);
    for (const run of state.evaluations ?? []) evaluations.set(run.id, run);
  } catch { /* first run */ }
  await environment.restore();
}
export async function startServer(options: { listen?: boolean; restoreState?: boolean } = {}) {
  if (options.restoreState !== false) await restore();
  if (!options.listen) return { app, port, token: expectedToken, projects, runs, secrets };
  const server = app.listen(port, '127.0.0.1', () => console.log(`Ops Desk API on http://127.0.0.1:${port}\nCODEAI_OPS_TOKEN=${expectedToken}`));
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 10_000;
  return { app, port, token: expectedToken, server, projects, runs, secrets };
}
if (process.env.NODE_ENV !== 'test') {
  const runtime = await startServer({ listen: true });
  async function shutdown() {
    for (const controller of controllers.values()) controller.abort();
    runtime.server?.close();
    await persist();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
