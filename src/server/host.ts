import type { ModelProvider } from '@codeai/agent-core';
import type { AgentEngineId } from '../shared/contracts.js';
import type { ModelProfileInput, ModelProtocol, ModelTestInput, PublicModelConfig, PublicModelSettings } from '../shared/modelConfig.js';
import type { DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './collectors/connection.js';
import type { StoredModelProfile } from './modelConfig.js';

export interface OpsResolvedModel {
  protocol: ModelProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  contextWindow: number;
  /** 可选：宿主预装配好的 ModelProvider（如复用 webcc 代理、防挂起与思考保护）。 */
  provider?: ModelProvider;
}

/**
 * 模型配置与补全端口：`ModelConfigService` 结构上完全满足它；
 * 嵌入宿主（如 codeai-web-cc）可注入桥接实现以复用宿主模型库与代理链路。
 */
export interface OpsModelConfigPort {
  read(profileId?: string): Promise<{ config: PublicModelConfig; stored?: StoredModelProfile; apiKey?: string; secretError?: string }>;
  settings(): Promise<PublicModelSettings>;
  create(input: ModelProfileInput): Promise<PublicModelSettings>;
  update(id: string, input: ModelProfileInput): Promise<PublicModelSettings>;
  remove(id: string): Promise<PublicModelSettings>;
  activate(id: string): Promise<PublicModelSettings>;
  save(stored: { provider: string; name?: string; protocol?: ModelProtocol; baseUrl: string; model: string; contextWindow?: number }, apiKey?: string): Promise<PublicModelConfig>;
  runtimeEnv(profileId?: string): Promise<Record<string, string>>;
  resolveModel(profileId?: string): Promise<OpsResolvedModel>;
  complete(system: string, user: string, maxTokens?: number): Promise<string>;
  test(input?: ModelTestInput): Promise<{ connected: boolean; detail: string }>;
}

export interface OpsServerFeatures {
  modelConfigRoutes?: boolean;
  storageRoutes?: boolean;
  directoryBrowserRoute?: boolean;
  labRoutes?: boolean;
}

export interface OpsServerHostOptions {
  /** 指定数据目录（嵌入态由宿主注入，如 ~/.codeai/ops）。 */
  dataDir?: string;
  /** 锁定数据目录，不允许通过接口迁移。 */
  lockDataDir?: boolean;
  /** 默认诊断引擎。 */
  defaultEngine?: AgentEngineId;
  /** 宿主自定义模型配置端口；省略时使用内置 ModelConfigService。 */
  modelConfig?: OpsModelConfigPort;
  /** 宿主提供内置 Claude Code CLI 可执行路径（嵌入态复用 webcc）。 */
  resolveClaudeCliPath?: () => Promise<string | undefined>;
  /** 按需裁剪仅独立模式使用的路由。 */
  features?: OpsServerFeatures;
  /** 测试或宿主注入的诊断 Agent 实现。 */
  agent?: DiagnosticAgentPort;
  /** 测试或宿主注入的加密凭据存储。 */
  secrets?: SecretStore;
}
