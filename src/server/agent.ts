import type { AnalyzeInput, RunMode, ScriptInput, ToolInput, UsageSnapshot } from '../shared/contracts.js';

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
  /** 模型请求失败后的重试上报：让重试期间不再看起来像会话卡住。 */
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
