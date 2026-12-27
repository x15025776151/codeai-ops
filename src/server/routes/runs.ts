import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_ENVIRONMENT, MAX_RUN_TURNS, isRepositoryEnabled, runFollowupInput, runInput, type Project, type Run, type RunStatus } from '../../shared/contracts.js';
import { claudeAgent } from '../agent.js';
import { CodeAIDiagnosticAgent } from '../codeaiAgent.js';
import { appendEvent, diagnose, eventTime, restoreConversation } from '../diagnosis.js';
import { judgeEvaluation } from '../evalJudge.js';
import { expectsJudge } from '../evaluation.js';
import { log } from '../log.js';
import { excerpt } from '../redaction.js';
import { runToMarkdown } from '../reportMarkdown.js';
import { sseFrame } from '../runEvents.js';
import { runSummary } from '../store.js';
import type { RouteDeps } from './deps.js';

/** 诊断会话路由：创建、追问/重试、取消、SSE 事件流、导出与删除。 */
/** 采集中证据的落盘节流窗口：既保证中途重启可回放，又避免每个事件都写 state.json。 */
const EVIDENCE_PERSIST_INTERVAL_MS = 2000;

export function registerRunRoutes(deps: RouteDeps) {
  const { app, store, persist, secrets, controllers, projectLock, runEvents } = deps;
  const { projects, runs, evaluations } = store;

  function modelProblem(engine: string) {
    if (deps.configuredAgent()) return Promise.resolve(undefined);
    return deps.modelConfig().read().then(({ config }) => {
      if (!config.keyConfigured) return '请先在「模型设置」中配置模型 API Key';
      if (engine === 'codeai' && !config.model) return 'CodeAI 引擎需要模型名称，请先在「模型设置」中填写模型名';
      return undefined;
    });
  }

  function finish(run: Run, status: RunStatus) {
    run.status = status;
    runEvents.publish(run, { type: 'state', status });
    runEvents.close(run);
    persist().catch(() => undefined);
  }

  function launchDiagnosis(run: Run, project: Project, controller: AbortController, userMessage: string, followup: boolean) {
    const agent = deps.configuredAgent() ?? (run.engine === 'codeai' ? new CodeAIDiagnosticAgent(path.join(deps.dataDir(), 'agent-runtime'), deps.modelConfig()) : claudeAgent(project.repositories.find(isRepositoryEnabled)?.path ?? project.repositories[0]?.path ?? process.cwd(), deps.modelConfig(), deps.dataDir()));
    let lastEvidencePersist = 0;
    void diagnose(run, project, agent, secrets, controller.signal, event => {
      runEvents.publish(run, event);
      // 证据到达才节流落盘：中途重启可回放当前轮已采集证据，又避免每个 text delta 都写 state.json。
      // 节流只对 evidence 生效且不覆盖 turn 事件的时间戳，确保首个 evidence 立即落盘。
      if (event.type === 'turn') void persist().catch(() => undefined);
      else if (event.type === 'evidence' && Date.now() - lastEvidencePersist >= EVIDENCE_PERSIST_INTERVAL_MS) {
        lastEvidencePersist = Date.now();
        void persist().catch(() => undefined);
      }
    }, userMessage, followup).then(async status => {
      run.status = status;
      if (status === 'completed' && run.scenarioId) {
        run.evaluation = await deps.environment().evaluate(run);
        // 确定性判定未命中根因或要点时，才用当前模型配置做一次 LLM 裁判
        if (expectsJudge(run.evaluation)) {
          const scenario = await deps.environment().scenarioById(run.scenarioId);
          const judge = await judgeEvaluation({ complete: (system, user) => deps.modelConfig().complete(system, user), scenario, run });
          run.evaluation.judge = judge;
          run.evaluation.passed = run.evaluation.evidenceMatched
            && (judge.passed === true || (run.evaluation.rootCauseMatched && run.evaluation.expectedOutputMatched !== false));
          if (!run.evaluation.passed) (run.evaluation.failureReasons ??= []).push(`judge: ${judge.reasoning ?? ''}`);
        }
      }
      finish(run, status);
      if (run.scenarioId) evaluations.set(run.id, run);
    }).catch(error => {
      const detail = error instanceof Error ? error.message : String(error);
      log('error', 'diagnose.crashed', { runId: run.id, detail });
      runEvents.publish(run, { type: 'error', message: detail ? excerpt(detail, 1500) : '诊断处理失败，请重试本轮对话', category: 'unknown' });
      finish(run, 'failed');
    }).finally(() => {
      controllers.delete(run.id);
      persist().catch(() => undefined);
    });
  }

  app.get('/api/v1/runs', (_req, res) => res.json({ data: [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100).map(runSummary) }));
  app.get('/api/v1/runs/:id', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    restoreConversation(run);
    res.json({ data: run });
  });
  app.get('/api/v1/runs/:id/export.md', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    restoreConversation(run);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="run-${run.id}.md"`);
    res.send(runToMarkdown(run, /^en/i.test(req.headers['accept-language'] ?? '') ? 'en' : 'zh'));
  });
  app.delete('/api/v1/runs/:id', async (req, res) => {
    const run = runs.get(req.params.id);
    if (!run || deps.environment().isTestProject(run.projectId)) { res.status(404).json({ error: 'Run not found' }); return; }
    if (run.status === 'running' || controllers.has(run.id)) { res.status(409).json({ error: '诊断正在进行，无法删除' }); return; }
    runs.delete(run.id);
    const evaluation = evaluations.get(run.id);
    evaluations.delete(run.id);
    try { await persist(); } catch (error) { runs.set(run.id, run); if (evaluation) evaluations.set(run.id, evaluation); throw error; }
    res.status(204).end();
  });
  app.post('/api/v1/runs', async (req, res) => {
    try {
      const input = runInput.parse(req.body);
      const project = projects.get(input.projectId);
      if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
      if (projectLock.isEditing(project.id)) { res.status(409).json({ error: 'An environment is being updated. Retry after verification finishes.' }); return; }
      if (input.scenarioId && [...controllers.keys()].some(id => runs.get(id)?.scenarioId)) { res.status(409).json({ error: 'A scenario evaluation is already running for this project. Retry after it completes.' }); return; }
      if (input.scenarioId && input.projectId !== deps.environment().projectId) { res.status(403).json({ error: 'Scenarios can only be attached to the isolated test project' }); return; }
      const engine = input.engine ?? deps.defaultEngine;
      const mode = input.mode ?? 'incident';
      const selectedEnvironment = input.environment;
      if (selectedEnvironment !== DEFAULT_ENVIRONMENT && !project.resources.some(resource => resource.environment === selectedEnvironment)) {
        res.status(400).json({ error: '所选资源组不存在' }); return;
      }
      if (input.scenarioId && mode !== 'incident') { res.status(400).json({ error: 'Scenarios require incident mode' }); return; }
      const modelError = await modelProblem(engine);
      if (modelError) { res.status(400).json({ error: modelError }); return; }
      if (input.scenarioId) {
        const environment = deps.environment();
        if (!(await environment.status()).running) { res.status(409).json({ error: 'Start the isolated test environment first' }); return; }
        const currentScenario = await environment.scenarioStatus() as { active?: string };
        if (currentScenario.active !== input.scenarioId) { res.status(409).json({ error: 'Inject and trigger this scenario before starting its evaluation' }); return; }
      }
      const run: Run = { id: randomUUID(), projectId: project.id, symptom: input.symptom, engine, mode, environment: selectedEnvironment, ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}), createdAt: eventTime(), status: 'running', events: [] };
      run.turns = [];
      const controller = new AbortController();
      runs.set(run.id, run);
      controllers.set(run.id, controller);
      runEvents.publish(run, { type: 'state', status: 'running' });
      res.status(202).json({ data: run });
      launchDiagnosis(run, project, controller, input.symptom, false);
    } catch { res.status(400).json({ error: 'Invalid symptom or model-consent acknowledgement' }); }
  });
  app.post('/api/v1/runs/:id/followups', async (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    if (run.status === 'running' || controllers.has(run.id)) { res.status(409).json({ error: 'Wait for the current diagnostic turn to finish' }); return; }
    const parsed = runFollowupInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Enter a follow-up message' }); return; }
    const project = projects.get(run.projectId);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    if (projectLock.isEditing(project.id)) { res.status(409).json({ error: 'An environment is being updated. Retry after verification finishes.' }); return; }
    const modelError = await modelProblem(run.engine);
    if (modelError) { res.status(400).json({ error: modelError }); return; }
    restoreConversation(run);
    const previousStatus = run.status;
    const previousEventCount = run.events.length;
    const previousTurns = run.turns?.slice() ?? [];
    try {
      let message: string;
      if (parsed.data.retryTurnId) {
        const turns = run.turns ?? [];
        const index = turns.findIndex(turn => turn.id === parsed.data.retryTurnId && turn.role === 'user' && (turn.status === 'failed' || turn.status === 'cancelled'));
        if (index < 0) { res.status(400).json({ error: '未找到可重试的失败轮次' }); return; }
        const next = turns[index + 1];
        const pairEnd = next?.role === 'assistant' && (next.status === 'failed' || next.status === 'cancelled') ? index + 2 : index + 1;
        // 只允许重试最后一对失败轮，避免不连续截断历史
        if (pairEnd !== turns.length) { res.status(400).json({ error: '只能重试最后一次失败的轮次' }); return; }
        message = turns[index].content;
        run.turns = turns.slice(0, index);
      } else {
        const completedUserTurns = (run.turns ?? []).filter(turn => turn.role === 'user' && (turn.status ?? 'completed') === 'completed').length;
        if (completedUserTurns >= MAX_RUN_TURNS) { res.status(409).json({ error: `已达最大对话轮数（${MAX_RUN_TURNS}），请新建诊断` }); return; }
        message = parsed.data.message!;
      }
      run.status = 'running';
      const controller = new AbortController();
      controllers.set(run.id, controller);
      const event = appendEvent(run, { type: 'state', status: 'running' });
      await persist();
      runEvents.broadcast(run, event);
      res.status(202).json({ data: run });
      launchDiagnosis(run, project, controller, message, true);
      return;
    } catch {
      controllers.delete(run.id);
      run.status = previousStatus;
      run.turns = previousTurns;
      run.events.splice(previousEventCount);
      res.status(500).json({ error: 'Could not start the follow-up turn' });
    }
  });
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
    for (const event of run.events) if (event.seq > last) res.write(sseFrame(event));
    if (run.status !== 'running') { res.end(); return; }
    runEvents.add(run.id, res);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    req.on('close', () => { clearInterval(heartbeat); runEvents.remove(run.id, res); });
  });
}
