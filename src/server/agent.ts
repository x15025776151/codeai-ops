import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TOOL_NAME, skillHttpInput, skillLoadInput, toolInput, type RunMode, type ToolInput, type UsageSnapshot } from '../shared/contracts.js';
import { toolDescription } from './collectors/index.js';
import type { ModelConfigService } from './modelConfig.js';
import { assetBuffer, isSeaMode } from './assets.js';
import type { SkillCall } from './skillRuntime.js';

/** 单文件二进制里 Claude Agent SDK 的平台原生 CLI 以内嵌资源提供，首次使用时释放到数据目录。 */
async function ensureClaudeCli(dataDir: string): Promise<string | undefined> {
  if (!isSeaMode()) return undefined;
  const target = path.join(dataDir, 'runtime', process.platform === 'win32' ? 'claude.exe' : 'claude');
  try { await access(target); return target; } catch { /* extract below */ }
  const content = await assetBuffer('sdk/claude');
  if (!content) return undefined;
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, content, { mode: 0o755 });
  if (process.platform !== 'win32') await chmod(target, 0o755);
  return target;
}

/** 引擎层共享的会话上下文；systemPrompt 为各轮一致的静态前缀（角色、工具策略、报告契约）。 */
export interface AgentRunContext {
  mode: RunMode;
  systemPrompt?: string;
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
};
export interface AgentRunOptions {
  prompt: string;
  collect: (input: ToolInput) => Promise<string>;
  signal: AbortSignal;
  /** 默认使用引擎构造时的 cwd。 */
  cwd?: string;
  /** 只有当前环境绑定技能时才提供技能工具。 */
  skill?: (input: SkillCall) => Promise<string>;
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
export function claudeAgent(cwd: string, modelConfig?: ModelConfigService, dataDir?: string): DiagnosticAgentPort {
  return {
    engine: 'claude',
    async run(options) {
      const { prompt, collect, signal, context, callbacks, skill } = options;
      const workingDirectory = options.cwd ?? cwd;
      const { onText, onUsage, onDenied } = callbacks ?? {};
      const abortController = new AbortController();
      const abort = () => abortController.abort();
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      try {
        const claudeSkillLoad = 'mcp__ops_skills__load';
        const claudeSkillHttp = 'mcp__ops_skills__http';
        const collectServer = createSdkMcpServer({ name: 'ops_diagnostic', tools: [
          tool('collect', toolDescription(), toolInput.shape, async input => ({ content: [{ type: 'text', text: await collect(input) }] })),
        ] });
        const skillServer = skill ? createSdkMcpServer({ name: 'ops_skills', tools: [
          tool('load', 'Load an environment skill (SKILL.md) and its environment binding JSON. Use only names listed in the prompt.', skillLoadInput.shape, async input => {
            const parsed = skillLoadInput.safeParse(input);
            if (!parsed.success) return { content: [{ type: 'text', text: 'Invalid skill input' }], isError: true };
            try { return { content: [{ type: 'text', text: await skill({ type: 'load', skill: parsed.data.skill }) }] }; }
            catch (error) { return { content: [{ type: 'text', text: error instanceof Error ? error.message : 'Skill load failed' }], isError: true }; }
          }),
          tool('http', 'Call the configured read-only HTTP capability of an environment skill. Supply query params and JSON body only.', skillHttpInput.shape, async input => {
            const parsed = skillHttpInput.safeParse(input);
            if (!parsed.success) return { content: [{ type: 'text', text: 'Invalid skill HTTP input' }], isError: true };
            try { return { content: [{ type: 'text', text: await skill({ type: 'http', skill: parsed.data.skill, capability: parsed.data.capability, ...(parsed.data.params ? { params: parsed.data.params } : {}), body: parsed.data.body }) }] }; }
            catch (error) { return { content: [{ type: 'text', text: error instanceof Error ? error.message : 'Skill call failed' }], isError: true }; }
          }),
        ] }) : undefined;
        const cliPath = dataDir ? await ensureClaudeCli(dataDir) : undefined;
        const allowedTools = [TOOL_NAME, ...(skill ? [claudeSkillLoad, claudeSkillHttp] : [])];
        for await (const event of query({ prompt, options: {
          cwd: workingDirectory, abortController, tools: [], allowedTools, settingSources: [], strictMcpConfig: true,
          persistSession: false,
          ...(context?.systemPrompt ? { systemPrompt: context.systemPrompt } : {}),
          ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}),
          mcpServers: { ops_diagnostic: collectServer, ...(skillServer ? { ops_skills: skillServer } : {}) }, env: modelConfig ? await modelConfig.runtimeEnv() : await configuredClaudeEnv(),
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
          if (event.type === 'result' && event.subtype === 'success') return event.result;
          if (event.type === 'result') break;
        }
        throw new Error('Agent did not return a result');
      } finally { signal.removeEventListener('abort', abort); }
    },
  };
}
