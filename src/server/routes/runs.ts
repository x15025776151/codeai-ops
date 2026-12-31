import { randomUUID } from 'node:crypto';
import { DEFAULT_ENVIRONMENT, runFollowupInput, runInput, type Run } from '../../shared/contracts.js';
import { appendEvent, eventTime, restoreConversation } from '../diagnosis.js';
import { DomainError } from '../projectService.js';
import { runToMarkdown } from '../reportMarkdown.js';
import { sseFrame } from '../runEvents.js';
import { checkModelAvailability, launchDiagnosisRun, leanRun, resolveFollowupMessage } from '../runService.js';
import { runSummary } from '../store.js';
import type { RouteDeps } from './deps.js';

/** 诊断会话路由：创建、追问/重试、取消、SSE 事件流、导出与删除（编排逻辑由 runService 承担）。 */
export function registerRunRoutes(deps: RouteDeps) {
  const { app, store, persist, controllers, projectLock, runEvents } = deps;
  const { projects, runs, evaluations } = store;
  const launchDeps = {
    persist, secrets: deps.secrets, environment: deps.environment,
    modelConfig: deps.modelConfig, controllers, activeRuns: deps.activeRuns, runEvents,
    evaluations, configuredAgent: deps.configuredAgent, codeaiAgent: deps.codeaiAgent,
  };

  app.get('/v1/runs', (_req, res) => res.json({ data: [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100).map(runSummary) }));
  app.get('/v1/runs/:id', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    restoreConversation(run);
    res.json({ data: leanRun(run) });
  });
  app.get('/v1/runs/:id/export.md', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    restoreConversation(run);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="run-${run.id}.md"`);
    res.send(runToMarkdown(run, /^en/i.test(req.headers['accept-language'] ?? '') ? 'en' : 'zh'));
  });
  app.delete('/v1/runs/:id', async (req, res) => {
    const run = runs.get(req.params.id);
    if (!run || deps.environment().isTestProject(run.projectId)) { res.status(404).json({ error: 'Run not found' }); return; }
    if (run.status === 'running' || controllers.has(run.id)) { res.status(409).json({ error: '诊断正在进行，无法删除' }); return; }
    runs.delete(run.id);
    const evaluation = evaluations.get(run.id);
    evaluations.delete(run.id);
    try {
      await persist({
        kind: 'deleteRun',
        projectId: run.projectId,
        runId: run.id,
        ...(evaluation ? { evaluationId: run.id } : {}),
      });
    } catch (error) { runs.set(run.id, run); if (evaluation) evaluations.set(run.id, evaluation); throw error; }
    await deps.shareStore().revokeByRun(run.id).catch(() => undefined);
    res.status(204).end();
  });
  app.post('/v1/runs', async (req, res) => {
    const parsed = runInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid symptom or model-consent acknowledgement' }); return; }
    const input = parsed.data;
    const project = projects.get(input.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (projectLock.isEditing(project.id)) { res.status(409).json({ error: 'An environment is being updated. Retry after verification finishes.' }); return; }
    if (input.scenarioId && [...controllers.keys()].some(id => runs.get(id)?.scenarioId)) { res.status(409).json({ error: 'A scenario evaluation is already running for this project. Retry after it completes.' }); return; }
    if (input.scenarioId && input.projectId !== deps.environment().projectId) { res.status(403).json({ error: 'Scenarios can only be attached to the isolated test project' }); return; }
    const mode = input.mode ?? 'incident';
    const selectedEnvironment = input.environment;
    if (selectedEnvironment !== DEFAULT_ENVIRONMENT && !project.resources.some(resource => resource.environment === selectedEnvironment)) {
      res.status(400).json({ error: '所选资源组不存在' }); return;
    }
    if (input.scenarioId && mode !== 'incident') { res.status(400).json({ error: 'Scenarios require incident mode' }); return; }
    const run: Run = { id: randomUUID(), projectId: project.id, symptom: input.symptom, engine: 'codeai', mode, environment: selectedEnvironment, ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}), createdAt: eventTime(), status: 'running', events: [], turns: [] };
    const controller = new AbortController();
    runs.set(run.id, run);
    controllers.set(run.id, controller);
    let launched = false;
    try {
      const modelError = await checkModelAvailability(launchDeps);
      if (modelError) { res.status(400).json({ error: modelError }); return; }
      if (input.scenarioId) {
        const environment = deps.environment();
        if (!(await environment.status()).running) { res.status(409).json({ error: 'Start the isolated test environment first' }); return; }
        const currentScenario = await environment.scenarioStatus() as { active?: string };
        if (currentScenario.active !== input.scenarioId) { res.status(409).json({ error: 'Inject and trigger this scenario before starting its evaluation' }); return; }
      }
      runEvents.publish(run, { type: 'state', status: 'running' });
      launched = true;
      res.status(202).json({ data: leanRun(run) });
      launchDiagnosisRun(launchDeps, run, project, controller, input.symptom, false);
    } finally {
      if (!launched) { controllers.delete(run.id); runs.delete(run.id); }
    }
  });
  app.post('/v1/runs/:id/followups', async (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    if (run.status === 'running' || controllers.has(run.id)) { res.status(409).json({ error: 'Wait for the current diagnostic turn to finish' }); return; }
    const parsed = runFollowupInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Enter a follow-up message' }); return; }
    const project = projects.get(run.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (projectLock.isEditing(project.id)) { res.status(409).json({ error: 'An environment is being updated. Retry after verification finishes.' }); return; }
    const controller = new AbortController();
    controllers.set(run.id, controller);
    let launched = false;
    const previousStatus = run.status;
    const previousEventCount = run.events.length;
    restoreConversation(run);
    const previousTurns = run.turns?.slice() ?? [];
    try {
      const modelError = await checkModelAvailability(launchDeps);
      if (modelError) { res.status(400).json({ error: modelError }); return; }
      const message = resolveFollowupMessage(run, parsed.data);
      run.status = 'running';
      const event = appendEvent(run, { type: 'state', status: 'running' });
      await persist({ kind: 'run', projectId: run.projectId, runId: run.id });
      runEvents.broadcast(run, event);
      launched = true;
      res.status(202).json({ data: leanRun(run) });
      launchDiagnosisRun(launchDeps, run, project, controller, message, true);
      return;
    } catch (error) {
      if (error instanceof DomainError) { res.status(error.status).json({ error: error.message }); return; }
      res.status(500).json({ error: 'Could not start the follow-up turn' });
    } finally {
      if (!launched) {
        controllers.delete(run.id);
        run.status = previousStatus;
        run.turns = previousTurns;
        run.events.splice(previousEventCount);
      }
    }
  });
  app.post('/v1/runs/:id/cancel', (req, res) => {
    const controller = controllers.get(req.params.id);
    if (!controller) { res.status(409).json({ error: 'Run is not active' }); return; }
    controller.abort();
    res.status(202).json({ data: { cancelled: true } });
  });
  app.get('/v1/runs/:id/events', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const last = Number(req.header('last-event-id') || req.query.after || 0);
    for (const event of run.events) if (event.seq > last) res.write(sseFrame(event));
    if (run.status !== 'running') { res.end(); return; }
    runEvents.add(run.id, res);
    const cleanup = () => { clearInterval(heartbeat); runEvents.remove(run.id, res); };
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) { cleanup(); return; }
      try { res.write(': heartbeat\n\n'); } catch { cleanup(); }
    }, 15000);
    heartbeat.unref();
    req.on('close', cleanup);
    res.on('close', cleanup);
  });
}
