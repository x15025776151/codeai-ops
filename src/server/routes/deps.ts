import type express from 'express';
import type { AgentEngineId } from '../../shared/contracts.js';
import type { StorageSource } from '../../shared/storage.js';
import type { DiagnosticAgentPort } from '../agent.js';
import type { SecretStore } from '../collectors/connection.js';
import type { OpsModelConfigPort, OpsServerFeatures } from '../host.js';
import type { createProjectLock } from '../projectLock.js';
import type { RunEventBus } from '../runEvents.js';
import type { createStore } from '../store.js';
import type { TestEnvironmentService } from '../testEnvironment.js';

export type StorageState = { source: StorageSource; envLocked: boolean };

/** 路由模块共享依赖：可变的服务用 getter 取当前实例（数据目录切换/测试注入后会重绑）。 */
export interface RouteDeps {
  app: express.IRouter;
  store: ReturnType<typeof createStore>;
  persist: () => Promise<void>;
  secrets: SecretStore;
  dataDir: () => string;
  environment: () => TestEnvironmentService;
  modelConfig: () => OpsModelConfigPort;
  controllers: Map<string, AbortController>;
  activeRuns: Set<Promise<void>>;
  projectLock: ReturnType<typeof createProjectLock>;
  runEvents: RunEventBus;
  storage: StorageState;
  rebindDataDir: (dir: string) => void;
  defaultEngine: AgentEngineId;
  configuredAgent: () => DiagnosticAgentPort | undefined;
  codeaiAgent: () => DiagnosticAgentPort;
  resolveClaudeCliPath?: () => Promise<string | undefined>;
  features: Required<OpsServerFeatures>;
}
