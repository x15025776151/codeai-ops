import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ANALYZE_TOOL_NAME, SCRIPT_TOOL_NAME, TOOL_NAME, analyzeInput, scriptInput, toolInput, type AnalyzeInput, type RunMode, type ScriptInput, type ToolInput, type UsageSnapshot } from '../shared/contracts.js';
import { toolDescription } from './collectors/index.js';
import { describeAnalyzeTool } from './analysis.js';
import { describeScriptTool } from './scriptTool.js';
import { assetBuffer, isSeaMode } from './assets.js';
import { ensureExtractedClaudeCli, ensureExtractedClaudeJsCli } from './claudeRuntime.js';

/** 单文件二进制里 Claude CLI 以内嵌资源提供：默认是平台原生 CLI，CentOS 7 构建改内嵌 JS 版 CLI 与 Node 运行时。摘要变化时重新释放到数据目录。 */
async function ensureClaudeCli(dataDir: string): Promise<string | undefined> {
  if (!isSeaMode()) return undefined;
  const digest = (await assetBuffer('sdk/claude.sha256'))?.toString('utf8').trim();
  if (!digest) return undefined;
  const mode = (await assetBuffer('sdk/claude-mode'))?.toString('utf8').trim();
  if (mode === 'js') {
    return ensureExtractedClaudeJsCli(dataDir, digest, () => assetBuffer('sdk/claude-node.gz'), () => assetBuffer('sdk/claude-cli.js.gz'));
  }
  return ensureExtractedClaudeCli(dataDir, digest, () => assetBuffer('sdk/claude'));
}

/** 引擎层共享的会话上下文；systemPrompt 与 toolDescription 为各轮一致的静态前缀（角色、工具策略、报告契约）。 */
export interface AgentRunContext {
  mode: RunMode;
  systemPrompt?: string;
  toolDescription?: string;
}
/** 引擎层工具闸拒绝：模型请求了白名单外/未装配的工具，被闸拦下。 */
export interface ToolDenial {
  toolName: string;
  toolInput?: unknown;
  reason: string;
}
export type AgentCallbacks = {
  onText?: (text: string) => void;
  onUsage?: (usage: UsageSnapshot) => void;
  onDenied?: (denial: ToolDenial) => void;
  /** 模型请求失败后的重试上报（目前仅 CodeAI 引擎发出）：让重试期间不再看起来像会话卡住。 */
  onModelRetry?: (info: { attempt: number; maxRetries: number; error: string }) => void;
};
export interface AgentRunOptions {
  prompt: string;
  collect: (input: ToolInput) => Promise<string>;
  /** 对已有结果表证据做纯函数变换；未提供时引擎不装配分析工具（测试用假 agent 可省略）。 */
  analyze?: (input: AnalyzeInput) => Promise<string>;
  /** 受限只读批量脚本：在隔离沙箱内编排多次 collect/analyze；未提供时不装配（测试用假 agent 可省略）。 */
  script?: (input: ScriptInput) => Promise<string>;
  signal: AbortSignal;
  /** 默认使用引擎构造时的 cwd。 */
  cwd?: string;
  context?: AgentRunContext;
  callbacks?: AgentCallbacks;
}
export interface DiagnosticAgentPort {
  readonly engine: string;
  run(options: AgentRunOptions): Promise<string>;
}
const CLAUDE_ENV_KEYS = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_REASONING_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'API_TIMEOUT_MS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'] as const;
async function configuredClaudeEnv(): Promise<Record<string, string>> {
  let settingsEnv: Record<string, unknown> = {};
  try {
    const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as { env?: Record<string, unknown> };
    settingsEnv = settings.env ?? {};
  } catch { /* existing process environment can still provide credentials */ }
  const result: Record<string, string> = {};
  for (const key of CLAUDE_ENV_KEYS) {
    const value = process.env[key] ?? settingsEnv[key];
    if (typeof value === 'string' && value.length > 0) result[key] = value;
  }
  return result;
}
export function claudeAgent(
  cwd: string,
  modelConfig?: { runtimeEnv(profileId?: string): Promise<Record<string, string>> },
  dataDir?: string,
  resolveClaudeCliPath?: () => Promise<string | undefined>,
): DiagnosticAgentPort {
  return {
    engine: 'claude',
    async run(options) {
      const { prompt, collect, analyze, script, signal, context, callbacks } = options;
      const workingDirectory = options.cwd ?? cwd;
      const { onText, onUsage, onDenied } = callbacks ?? {};
      const abortController = new AbortController();
      const abort = () => abortController.abort();
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      try {
        const collectServer = createSdkMcpServer({ name: 'ops_diagnostic', tools: [
          tool('collect', context?.toolDescription ?? toolDescription(), toolInput.shape, async input => ({ content: [{ type: 'text', text: await collect(input) }] })),
          ...(analyze ? [tool('analyze', describeAnalyzeTool(), analyzeInput.shape, async input => ({ content: [{ type: 'text', text: await analyze(input) }] }))] : []),
          ...(script ? [tool('script', describeScriptTool(), scriptInput.shape, async input => ({ content: [{ type: 'text', text: await script(input) }] }))] : []),
        ] });
        const cliPath = (await resolveClaudeCliPath?.()) ?? (dataDir ? await ensureClaudeCli(dataDir) : undefined);
        const allowedTools = [TOOL_NAME, ...(analyze ? [ANALYZE_TOOL_NAME] : []), ...(script ? [SCRIPT_TOOL_NAME] : [])];
        for await (const event of query({ prompt, options: {
          cwd: workingDirectory, abortController, tools: [], allowedTools, settingSources: [], strictMcpConfig: true,
          persistSession: false,
          ...(context?.systemPrompt ? { systemPrompt: context.systemPrompt } : {}),
          ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}),
          mcpServers: { ops_diagnostic: collectServer }, env: modelConfig ? await modelConfig.runtimeEnv() : await configuredClaudeEnv(),
          canUseTool: async (name, input) => {
            if (name === TOOL_NAME || allowedTools.includes(name)) return { behavior: 'allow', updatedInput: input };
            onDenied?.({ toolName: name, toolInput: input, reason: 'Tool unavailable' });
            return { behavior: 'deny', message: 'Tool unavailable' };
          },
        } })) {
          if (event.type === 'assistant') {
            const text = event.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
            if (text) onText?.(text);
            const usage = event.message.usage;
            if (usage) onUsage?.({
              inputTokens: usage.input_tokens ?? 0,
              outputTokens: usage.output_tokens ?? 0,
              cacheReadTokens: usage.cache_read_input_tokens ?? 0,
              cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
            });
          }
          if (event.type === 'result') {
            if (event.subtype === 'success') return event.result;
            const detail = event.errors?.filter(Boolean).join('; ') || event.subtype;
            throw new Error(`Claude agent failed (${event.subtype}): ${detail}`);
          }
        }
        throw new Error('Agent did not return a result');
      } finally { signal.removeEventListener('abort', abort); }
    },
  };
}
