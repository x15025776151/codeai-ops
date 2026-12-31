import { MAX_RUN_TURNS, isRepositoryEnabled, type AgentEngineId, type Project, type Run, type RunStatus } from '../shared/contracts.js';
import { claudeAgent, type DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './collectors/connection.js';
import { diagnose } from './diagnosis.js';
import { judgeEvaluation } from './evalJudge.js';
import { applyJudgeOutcome, expectsJudge } from './evaluation.js';
import { log } from './log.js';
import type { OpsModelConfigPort } from './host.js';
import { DomainError } from './projectService.js';
import { excerpt } from './redaction.js';
import { leanEvent, type RunEventBus } from './runEvents.js';
import type { TestEnvironmentService } from './testEnvironment.js';

/** 采集中证据的落盘节流窗口：既保证中途重启可回放，又避免每个事件都写 state.json。 */
const EVIDENCE_PERSIST_INTERVAL_MS = 2000;

export function leanRun(run: Run): Run {
  return { ...run, events: run.events.map(leanEvent) };
}

export function resolveFollowupMessage(run: Run, input: { message?: string; retryTurnId?: string }): string {
  if (input.retryTurnId) {
    const turns = run.turns ?? [];
    const index = turns.findIndex(turn => turn.id === input.retryTurnId && turn.role === 'user' && (turn.status === 'failed' || turn.status === 'cancelled'));
    if (index < 0) throw new DomainError(400, '未找到可重试的失败轮次');
    const next = turns[index + 1];
    const pairEnd = next?.role === 'assistant' && (next.status === 'failed' || next.status === 'cancelled') ? index + 2 : index + 1;
    if (pairEnd !== turns.length) throw new DomainError(400, '只能重试最后一次失败的轮次');
    const message = turns[index].content;
    run.turns = turns.slice(0, index);
    return message;
  }
  const completedUserTurns = (run.turns ?? []).filter(turn => turn.role === 'user' && (turn.status ?? 'completed') === 'completed').length;
  if (completedUserTurns >= MAX_RUN_TURNS) throw new DomainError(409, `已达最大对话轮数（${MAX_RUN_TURNS}），请新建诊断`);
  return input.message!;
}

export interface RunLaunchDeps {
  persist: () => Promise<void>;
  secrets: SecretStore;
  dataDir: () => string;
  environment: () => TestEnvironmentService;
  modelConfig: () => OpsModelConfigPort;
  controllers: Map<string, AbortController>;
  activeRuns: Set<Promise<void>>;
  runEvents: RunEventBus;
  evaluations: Map<string, Run>;
  configuredAgent: () => DiagnosticAgentPort | undefined;
  codeaiAgent: () => DiagnosticAgentPort;
  resolveClaudeCliPath?: () => Promise<string | undefined>;
}

export async function checkModelAvailability(deps: Pick<RunLaunchDeps, 'configuredAgent' | 'modelConfig'>, engine: AgentEngineId): Promise<string | undefined> {
  if (deps.configuredAgent()) return undefined;
  const { config } = await deps.modelConfig().read();
  if (!config.keyConfigured) return '请先在「模型设置」中配置模型 API Key';
  if (engine === 'codeai' && !config.model) return 'CodeAI 引擎需要模型名称，请先在「模型设置」中填写模型名';
  return undefined;
}

export function launchDiagnosisRun(deps: RunLaunchDeps, run: Run, project: Project, controller: AbortController, userMessage: string, followup: boolean) {
  const { persist, secrets, controllers, activeRuns, runEvents, evaluations } = deps;
  const finish = (status: RunStatus) => {
    run.status = status;
    runEvents.publish(run, { type: 'state', status });
    runEvents.close(run);
  };
  const agent = deps.configuredAgent() ?? (
    run.engine === 'codeai'
      ? deps.codeaiAgent()
      : claudeAgent(
          project.repositories.find(isRepositoryEnabled)?.path ?? project.repositories[0]?.path ?? process.cwd(),
          deps.modelConfig(),
          deps.dataDir(),
          deps.resolveClaudeCliPath,
        )
  );
  let lastEvidencePersist = 0;
  const task = diagnose(run, project, agent, secrets, controller.signal, event => {
    runEvents.publish(run, event);
    if (event.type === 'turn') void persist().catch(() => undefined);
    else if (event.type === 'evidence' && Date.now() - lastEvidencePersist >= EVIDENCE_PERSIST_INTERVAL_MS) {
      lastEvidencePersist = Date.now();
      void persist().catch(() => undefined);
    }
  }, userMessage, followup).then(async status => {
    if (status === 'completed' && run.scenarioId) {
      run.evaluation = await deps.environment().evaluate(run);
      if (expectsJudge(run.evaluation)) {
        const scenario = await deps.environment().scenarioById(run.scenarioId);
        const judge = await judgeEvaluation({ complete: (system, user) => deps.modelConfig().complete(system, user), scenario, run });
        run.evaluation = applyJudgeOutcome(run.evaluation, judge);
        if (!run.evaluation.passed) (run.evaluation.failureReasons ??= []).push(`judge: ${judge.reasoning ?? ''}`);
      }
    }
    if (run.scenarioId) evaluations.set(run.id, run);
    controllers.delete(run.id);
    finish(status);
  }).catch(error => {
    const detail = error instanceof Error ? error.message : String(error);
    log('error', 'diagnose.crashed', { runId: run.id, detail });
    runEvents.publish(run, { type: 'error', message: detail ? excerpt(detail, 1500) : '诊断处理失败，请重试本轮对话', category: 'unknown' });
    finish('failed');
  }).finally(() => {
    controllers.delete(run.id);
    activeRuns.delete(task);
    persist().catch(() => undefined);
  });
  activeRuns.add(task);
}
