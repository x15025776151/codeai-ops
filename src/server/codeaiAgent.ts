import { AnthropicMessagesProvider, OpenAIChatProvider, type ModelProvider } from '@codeai/agent-core';
import { AgentHost, createDefaultHostDeps, type AgentEventMap, type ModelProviderResolver } from '@codeai/agent-runtime';
import type { AgentRunOptions, DiagnosticAgentPort } from './agent.js';
import type { ModelProtocol } from '../shared/modelConfig.js';
import { log } from './log.js';
import { agentSystemPrompt } from './prompts.js';
import { scenarioFor } from './scenarios.js';
import { parseReportJson } from './reportJson.js';
import { ANALYZE_INPUT_JSON_SCHEMA, SCRIPT_INPUT_JSON_SCHEMA, TOOL_INPUT_JSON_SCHEMA, CONTEXT_WINDOW_TOKENS, reportOutputJsonSchemaFor, scriptInput, toolInput, type AnalyzeInput, type RunMode, type ScriptInput, type ToolInput } from '../shared/contracts.js';
import { toolDescription } from './collectors/index.js';
import { describeAnalyzeTool } from './analysis.js';
import { describeScriptTool } from './scriptTool.js';

/** 运行时 0.7.0 `host/structuredOutput.ts` 的终止工具名（包入口没有导出这个常量）。 */
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';
/** CodeAI 引擎专用收尾指引：避免模型先输出长纯文本再触发 reportRepair 二次重写。 */
const STRUCTURED_OUTPUT_DELIVERY_GUIDE = `When ready to deliver the final report, invoke the ${STRUCTURED_OUTPUT_TOOL} tool directly once with the complete report object matching its schema — do not write the report as plain text first.`;
/** 模型只吐文本没收尾时，同会话续跑要求补交结构化报告。 */
const reportRepairPrompt = (mode: RunMode) =>
  `你刚才没有调用 StructuredOutput 工具，只输出了文本。请立即调用 StructuredOutput 工具一次，按它的 input schema 提交完整的最终报告对象（${scenarioFor(mode).repairFields}），不要输出其他文本。`;
/** 这些工具的失败已走各自上报路径（collect / analyze / script 回调、headlessRun 错误），不作为权限拒绝上报。 */
const ALLOWED_TOOL_NAMES = new Set(['ops_collect', 'ops_analyze', 'ops_script', STRUCTURED_OUTPUT_TOOL]);
const ANALYZE_TOOL = 'ops_analyze';
const SCRIPT_TOOL = 'ops_script';
/** 报告格式修复最多追跑轮数，避免模型持续拒交结构化报告导致无限消耗 Token。 */
const MAX_REPAIR_ROUNDS = 2;
const CLOSE_WAIT_TIMEOUT_MS = 5_000;
/** 与运行时默认解析器（`defaults/modelResolver.ts`）相同的保守值：这里没有 providers.json 可读。 */
const MAX_OUTPUT_TOKENS = 32_000;
/** 模型请求长时间无任何活动（文本/工具/用量/重试）时的兜底上限，防止上游请求悬挂让会话永远停在 running；0 关闭。 */
function modelIdleTimeoutMs(): number {
  const raw = process.env.CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 10 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 「模型设置」页的最小依赖面，`ModelConfigService` 与宿主桥接器结构上均满足它。 */
export interface OpsModelSettings {
  resolveModel(): Promise<{ protocol: ModelProtocol; baseUrl: string; model: string; apiKey: string; contextWindow?: number; provider?: ModelProvider }>;
}

/** 「模型设置」页 → 内核 ModelRef。CodeAI 引擎与 Claude 引擎因此共用同一份模型配置。 */
export function opsModelResolver(settings: OpsModelSettings): ModelProviderResolver {
  return {
    async resolve() {
      const { protocol, baseUrl, model, apiKey, contextWindow, provider: provided } = await settings.resolveModel();
      // 宿主已预装配 provider（如复用 webcc 代理、防挂起与思考保护）时直接使用；
      // 独立模式下按协议构造默认适配器（OpenAI Chat 思考字段不发送 C1）。
      const provider = provided ?? (protocol === 'openai-chat'
        ? new OpenAIChatProvider({ baseUrl, apiKey, thinkingStyle: 'none' })
        // 判定与 CodeAI 产品侧（agentEngine/codeai/modelResolver.ts）一致：官方端点用 x-api-key 并保留 adaptive；
        // 第三方 Anthropic 兼容网关用 Bearer，且不发 adaptive（网关普遍拒绝，开思考会 400）。
        : (() => {
            const official = /^https:\/\/api\.anthropic\.com(?:[/:]|$)/i.test(baseUrl);
            return new AnthropicMessagesProvider({ baseUrl, apiKey, bearerAuth: !official, noAdaptiveThinking: !official });
          })());
      return {
        ref: {
          provider, model, contextWindow: contextWindow ?? CONTEXT_WINDOW_TOKENS, maxOutputTokens: MAX_OUTPUT_TOKENS,
        },
        tier: null,
        compactThreshold: 0.95,
      };
    },
  };
}

/** CodeAI 自研引擎适配器。宿主只装配显式只读的 ops_collect 工具。 */
export class CodeAIDiagnosticAgent implements DiagnosticAgentPort {
  readonly engine = 'codeai';
  private readonly host: AgentHost;
  /** 按会话 id 路由采集器：同一实例并发运行时各轮互不覆盖。 */
  private readonly collectors = new Map<string, (input: ToolInput) => Promise<string>>();
  /** 按会话 id 路由分析回调；未登记的会话调用 ops_analyze 返回错误而不是崩溃。 */
  private readonly analyzers = new Map<string, ((input: AnalyzeInput) => Promise<string>)>();
  /** 按会话 id 路由受限只读批量脚本回调；未登记的会话返回错误而不是崩溃。 */
  private readonly scripts = new Map<string, ((input: ScriptInput) => Promise<string>)>();

  constructor(home: string, settings: OpsModelSettings, model: ModelProviderResolver = opsModelResolver(settings)) {
    const defaults = createDefaultHostDeps({ home });
    this.host = new AgentHost({
      ...defaults,
      model,
      tools: [{ tools: async ctx => [
        {
          name: 'ops_collect',
          description: typeof ctx.extra.toolDescription === 'string' && ctx.extra.toolDescription.trim() ? ctx.extra.toolDescription : toolDescription(),
          inputSchema: TOOL_INPUT_JSON_SCHEMA,
          readOnly: true,
          execute: async (input: Record<string, unknown>, toolCtx: { sessionId: string }) => {
            try {
              const parsed = toolInput.safeParse(input);
              if (!parsed.success) return { content: `Invalid tool input: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')}`, isError: true };
              const collector = this.collectors.get(toolCtx.sessionId);
              if (!collector) return { content: 'Diagnostic collector unavailable', isError: true };
              return { content: await collector(parsed.data) };
            } catch (error) { return { content: `Collection failed: ${error instanceof Error ? error.message : 'unknown error'}`, isError: true }; }
          },
        },
        {
          name: ANALYZE_TOOL, description: describeAnalyzeTool(), inputSchema: ANALYZE_INPUT_JSON_SCHEMA, readOnly: true,
          execute: async (input: Record<string, unknown>, toolCtx: { sessionId: string }) => {
            const analyze = this.analyzers.get(toolCtx.sessionId);
            if (!analyze) return { content: 'Analyze tool unavailable for this session', isError: true };
            try { return { content: await analyze(input as AnalyzeInput) }; }
            catch (error) { return { content: `Analysis failed: ${error instanceof Error ? error.message : 'unknown error'}`, isError: true }; }
          },
        },
        {
          name: SCRIPT_TOOL, description: describeScriptTool(), inputSchema: SCRIPT_INPUT_JSON_SCHEMA, readOnly: true,
          execute: async (input: Record<string, unknown>, toolCtx: { sessionId: string }) => {
            const script = this.scripts.get(toolCtx.sessionId);
            if (!script) return { content: 'Script tool unavailable for this session', isError: true };
            try {
              const parsed = scriptInput.safeParse(input);
              if (!parsed.success) return { content: `Invalid script input: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')}`, isError: true };
              return { content: await script(parsed.data) };
            } catch (error) { return { content: `Script failed: ${error instanceof Error ? error.message : 'unknown error'}`, isError: true }; }
          },
        },
      ] }],
      prompt: [{
        sections: async ctx => {
          const systemPrompt = typeof ctx.extra.systemPrompt === 'string' ? ctx.extra.systemPrompt.trim() : '';
          return systemPrompt ? [{ name: 'ops-system-prompt', text: systemPrompt }] : [];
        },
      }],
      skills: { getSkill: async () => null },
      settings: { readAll: async () => ({ global: {}, project: {}, local: {} }) },
      policy: { reasoning: 'medium', shrinkToolResultChars: 0 },
      sessionRoot: `${home}/sessions`,
      builtinGuards: false, replTool: false, monitorTool: false, codeMode: 'off', toolGuidance: false,
    });
  }

  async run(options: AgentRunOptions): Promise<string> {
    const { prompt, collect, analyze, script, signal, cwd, context, callbacks } = options;
    const { onText, onUsage, onDenied, onModelRetry } = callbacks ?? {};
    const sessions = new Set<string>();
    const stopSignal = new AbortController();
    const abort = () => { for (const sessionId of sessions) this.host.abort(sessionId); stopSignal.abort(); };
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    const idleTimeoutMs = modelIdleTimeoutMs();
    let lastActivityAt = Date.now();
    let idleTimedOut = false;
    const touch = () => { lastActivityAt = Date.now(); };
    const idleTimer = idleTimeoutMs > 0 ? setInterval(() => {
      if (Date.now() - lastActivityAt < idleTimeoutMs) return;
      idleTimedOut = true;
      abort();
    }, Math.min(30_000, idleTimeoutMs)) : undefined;
    idleTimer?.unref?.();
    // 只认自己会话的 context_usage（host 事件会广播到所有监听器），含 cache 的当轮上下文用量。
    const onContextUsage = (event: AgentEventMap['context_usage']) => {
      if (!sessions.has(event.sessionId)) return;
      touch();
      onUsage?.({
        inputTokens: event.usage.input_tokens ?? 0,
        outputTokens: event.usage.output_tokens ?? 0,
        cacheReadTokens: event.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: event.usage.cache_creation_input_tokens ?? 0,
      });
    };
    // 工具闸拒绝可见化：白名单外/未装配工具的失败调用（toolGate deny 与 No-such-tool 都收敛为
    // isError 的 tool_use_result），把模型请求的工具名与入参上报给前端时间线。
    const toolCalls = new Map<string, { name: string; input?: Record<string, unknown> }>();
    const onToolStart = (event: AgentEventMap['tool_use_start']) => {
      if (!sessions.has(event.sessionId)) return;
      touch();
      toolCalls.set(event.toolCallId, { name: event.toolName });
    };
    const onToolInput = (event: AgentEventMap['tool_input_complete']) => {
      if (!sessions.has(event.sessionId) || !toolCalls.has(event.toolCallId)) return;
      touch();
      toolCalls.set(event.toolCallId, { name: event.toolName, ...(event.toolInput ? { input: event.toolInput } : {}) });
    };
    const onToolResult = (event: AgentEventMap['tool_use_result']) => {
      if (!sessions.has(event.sessionId)) return;
      touch();
      const call = toolCalls.get(event.toolCallId);
      toolCalls.delete(event.toolCallId);
      if (!event.isError) return;
      // ops_collect / StructuredOutput 的失败已由 collect 回调或 headlessRun 错误路径上报。
      if (!call || ALLOWED_TOOL_NAMES.has(call.name)) return;
      onDenied?.({ toolName: call.name, ...(call.input ? { toolInput: call.input } : {}), reason: event.result });
    };
    // 模型请求失败重试（如网关并发限流）：运行时会静默退避，把重试上报给前端时间线，避免被当成卡死。
    const onToolRetry = (event: AgentEventMap['tool_retry']) => {
      if (!sessions.has(event.sessionId)) return;
      touch();
      onModelRetry?.({ attempt: event.attempt, maxRetries: event.maxRetries, error: event.error });
    };
    // 会话收尾事件（close）在 task_complete 之后异步到达；同会话续跑前必须等本轮 close 落地，
    // 否则上一轮的 close 会被新 headlessRun 当成「本轮提前退出」。续跑复用同一 sessionId，
    // 所以按 close 计数而不是按 sessionId 是否出现过判断。
    const closeCounts = new Map<string, number>();
    let closeWaiters: Array<() => void> = [];
    const onSessionClose = (event: AgentEventMap['close']) => {
      if (!sessions.has(event.sessionId)) return;
      closeCounts.set(event.sessionId, (closeCounts.get(event.sessionId) ?? 0) + 1);
      const waiters = closeWaiters;
      closeWaiters = [];
      for (const resolve of waiters) resolve();
    };
    const waitForClose = async (id: string, expected: number) => {
      const deadline = Date.now() + CLOSE_WAIT_TIMEOUT_MS;
      while ((closeCounts.get(id) ?? 0) < expected) {
        stopSignal.signal.throwIfAborted();
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve, reject) => {
          const onWaitAbort = () => { cleanup(); reject(stopSignal.signal.reason ?? new Error('Aborted')); };
          const timer = setTimeout(() => { cleanup(); resolve(); }, remaining);
          const wake = () => { cleanup(); resolve(); };
          const cleanup = () => {
            clearTimeout(timer);
            stopSignal.signal.removeEventListener('abort', onWaitAbort);
            closeWaiters = closeWaiters.filter(item => item !== wake);
          };
          closeWaiters.push(wake);
          stopSignal.signal.addEventListener('abort', onWaitAbort, { once: true });
        });
      }
    };
    this.host.on('context_usage', onContextUsage);
    this.host.on('tool_use_start', onToolStart);
    this.host.on('tool_input_complete', onToolInput);
    this.host.on('tool_use_result', onToolResult);
    this.host.on('tool_retry', onToolRetry);
    this.host.on('close', onSessionClose);
    let activeSession: string | undefined;
    const registerSession = (id: string) => {
      activeSession = id; sessions.add(id);
      this.collectors.set(id, collect);
      if (analyze) this.analyzers.set(id, analyze);
      if (script) this.scripts.set(id, script);
    };
    const mode: RunMode = context?.mode ?? 'incident';
    const baseSystemPrompt = context?.systemPrompt ?? agentSystemPrompt(mode);
    const systemPrompt = `${baseSystemPrompt} ${STRUCTURED_OUTPUT_DELIVERY_GUIDE}`;
    const startSession = (nextPrompt: string) => this.host.headlessRun({
      prompt: nextPrompt, projectPath: cwd || process.cwd(), abortSignal: stopSignal.signal, onSessionId: registerSession, onText: text => { touch(); onText?.(text); },
      ...(activeSession ? { sessionId: activeSession } : {}),
      allowedTools: ['ops_collect', ANALYZE_TOOL, ...(script ? [SCRIPT_TOOL] : [])], readOnly: true,
      // StructuredOutput 是运行时按 outputSchema 装配的交付通道，也走同一个工具闸：
      // 不放行的话模型永远交不回结构化报告，只会一直撞「工具不可用」。
      toolGate: name => name === 'ops_collect' || name === ANALYZE_TOOL || (script && name === SCRIPT_TOOL) || name === STRUCTURED_OUTPUT_TOOL ? { behavior: 'allow' } : { behavior: 'deny', message: 'Only the read-only diagnostic tools are available' },
      // 关闭历史 tool_result 微压缩（ops_collect 已有严格字节预算，窗口溢出由 preSendCompact 兜底），避免每 3 轮改写历史消息击穿 KV Cache。
      policy: { reasoning: 'medium', readOnly: true, shrinkToolResultChars: 0 },
      ...(context?.toolDescription ? { extra: { toolDescription: context.toolDescription } } : {}),
      outputSchema: reportOutputJsonSchemaFor(mode),
      systemPrompt,
    });
    try {
      let rounds = 0;
      let result = await startSession(prompt);
      for (;;) {
        rounds++;
        // 会话在没收尾（无 task_complete）前被关闭：引擎提前退出，不能当报告格式错误处理。
        if (result.incomplete) {
          log('warn', 'codeai.run.incomplete', { sessionId: activeSession });
          throw new Error('引擎在采集过程中提前退出（未收到结构化报告）');
        }
        if (result.structured !== undefined) return JSON.stringify(result.structured);
        try { return JSON.stringify(parseReportJson(result.text)); }
        catch { log('warn', 'codeai.run.repair', { sessionId: activeSession, round: rounds, subtype: result.subtype, textLength: result.text.length }); }
        if (rounds > MAX_REPAIR_ROUNDS) {
          throw new Error(`模型连续 ${MAX_REPAIR_ROUNDS} 次修复仍未返回合法的结构化报告 JSON`);
        }
        stopSignal.signal.throwIfAborted();
        if (activeSession) await waitForClose(activeSession, rounds);
        result = await startSession(reportRepairPrompt(mode));
      }
    } catch (error) {
      if (idleTimedOut) throw new Error(`模型请求无响应超过 ${Math.round(idleTimeoutMs / 1000)}s（可能上游网关并发限流或请求悬挂），已中止本轮`);
      throw error;
    } finally {
      if (idleTimer) clearInterval(idleTimer);
      signal.removeEventListener('abort', abort);
      this.host.off('context_usage', onContextUsage);
      this.host.off('tool_use_start', onToolStart);
      this.host.off('tool_input_complete', onToolInput);
      this.host.off('tool_use_result', onToolResult);
      this.host.off('tool_retry', onToolRetry);
      this.host.off('close', onSessionClose);
      const created = [...sessions];
      for (const id of created) { this.collectors.delete(id); this.analyzers.delete(id); this.scripts.delete(id); }
      await Promise.all(created.map(id => this.host.dispose(id).catch(() => undefined)));
    }
  }
}
