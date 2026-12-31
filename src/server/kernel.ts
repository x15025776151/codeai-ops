import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import express from 'express';
import { resourceInput, type Resource } from '../shared/contracts.js';
import type { DiagnosticAgentPort } from './agent.js';
import type { SecretStore } from './connectors.js';
import { publicResource } from './connectors.js';
import { createSecrets } from './secrets.js';
import { log } from './log.js';
import { createProjectLock, LockConflictError } from './projectLock.js';
import { CodeAIDiagnosticAgent } from './codeaiAgent.js';
import { RunEventBus } from './runEvents.js';
import { createStore, type PersistScope } from './store.js';
import { createShareStore } from './shareStore.js';
import { bootstrapDir, resolveDataDir } from './storage.js';
import { TestEnvironmentService } from './testEnvironment.js';
import { ModelConfigService } from './modelConfig.js';
import { migrateDockerViaResources } from './resourceMigration.js';
import { configureWorktreeDir } from './repoWorktree.js';
import { saveResource } from './resourceService.js';
import type { OpsModelConfigPort, OpsServerFeatures, OpsServerHostOptions } from './host.js';
import type { RouteDeps, StorageState } from './routes/deps.js';
import { registerLabRoutes } from './routes/lab.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerProjectMemoryRoutes } from './routes/projectMemories.js';
import { registerProjectSkillRoutes } from './routes/projectSkills.js';
import { registerDataCatalogRoutes } from './routes/dataCatalog.js';
import { registerSkillDraftRoutes } from './routes/skillDraft.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerShareRoutes } from './routes/shares.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerTopologyRoutes } from './routes/topology.js';

export interface OpsKernel {
  router: express.Router;
  publicRouter: express.Router;
  store: ReturnType<typeof createStore>;
  projects: ReturnType<typeof createStore>['projects'];
  runs: ReturnType<typeof createStore>['runs'];
  secrets: SecretStore;
  projectLock: ReturnType<typeof createProjectLock>;
  persist: (scope?: PersistScope) => Promise<void>;
  dataDir: () => string;
  runningCount: () => number;
  flush: () => Promise<void>;
  restore: () => Promise<void>;
  shutdown: () => Promise<void>;
  importResource: (projectId: string, config: unknown, secret?: string) => Promise<Record<string, unknown>>;
  configureRuntime: (runtime: { agent?: DiagnosticAgentPort; secrets?: SecretStore }) => void;
}

/**
 * Ops Desk 可嵌入内核装配器：独立模式（main.ts）与宿主嵌入模式（codeai-web-cc）共用同一装配逻辑。
 * 返回挂载所有 `/v1/*` 路由的 `express.Router` 及生命周期控制方法。
 */
export function createOpsKernel(options: OpsServerHostOptions = {}): OpsKernel {
  const explicitDataDir = options.dataDir || process.env.CODEAI_OPS_HOME;
  let dataDir = explicitDataDir || bootstrapDir();
  const storageState: StorageState = {
    source: explicitDataDir ? 'env' : 'default',
    envLocked: options.lockDataDir ?? !!explicitDataDir,
  };
  const features: Required<OpsServerFeatures> = {
    modelConfigRoutes: options.features?.modelConfigRoutes ?? !options.modelConfig,
    storageRoutes: options.features?.storageRoutes ?? !options.lockDataDir,
    directoryBrowserRoute: options.features?.directoryBrowserRoute ?? true,
    labRoutes: options.features?.labRoutes ?? (process.env.CODEAI_OPS_ENABLE_LAB === '1'),
    shareRoutes: options.features?.shareRoutes ?? true,
  };

  let secrets: SecretStore = options.secrets ?? createSecrets(dataDir);
  let providedSecrets = !!options.secrets;
  const secretsRef: SecretStore = {
    get: id => secrets.get(id),
    set: (id, value) => secrets.set(id, value),
    delete: id => secrets.delete(id),
  };
  const controllers = new Map<string, AbortController>();
  const activeRuns = new Set<Promise<void>>();
  let configuredAgent: DiagnosticAgentPort | undefined = options.agent;
  let sharedCodeaiAgent: CodeAIDiagnosticAgent | undefined;
  let environment!: TestEnvironmentService;
  let modelConfig: OpsModelConfigPort = options.modelConfig ?? new ModelConfigService(dataDir, secretsRef);

  const store = createStore({ getDataDir: () => dataDir, isTestProject: id => environment.isTestProject(id) });
  const shareStore = createShareStore(() => dataDir);
  const { projects, runs } = store;
  const persist = store.persist;

  /** 数据目录变更后重绑依赖目录的服务；外部注入的 secrets / modelConfig 不随目录切换。 */
  function bindDataDir(dir: string) {
    dataDir = dir;
    sharedCodeaiAgent = undefined;
    configureWorktreeDir(() => path.join(dataDir, 'worktrees'));
    if (!providedSecrets) secrets = createSecrets(dir);
    environment = new TestEnvironmentService(path.join(dir, 'test-environment'), secretsRef, projects);
    if (!options.modelConfig) modelConfig = new ModelConfigService(dir, secretsRef);
  }
  bindDataDir(dataDir);

  const runEvents = new RunEventBus();
  const projectLock = createProjectLock(
    projectId => [...controllers.keys()].some(id => runs.get(id)?.projectId === projectId),
    () => controllers.size > 0,
  );

  const router = express.Router();
  const publicRouter = express.Router();
  router.use(express.json({ limit: '2mb' }));

  const deps: RouteDeps = {
    app: router, store, persist, secrets: secretsRef,
    dataDir: () => dataDir,
    environment: () => environment,
    modelConfig: () => modelConfig,
    controllers, activeRuns, projectLock, runEvents,
    storage: storageState,
    rebindDataDir: dir => { bindDataDir(dir); void shareStore.restore(); },
    configuredAgent: () => configuredAgent,
    codeaiAgent: () => (sharedCodeaiAgent ??= new CodeAIDiagnosticAgent(path.join(dataDir, 'agent-runtime'), modelConfig)),
    shareStore: () => shareStore,
    features,
  };

  registerSystemRoutes(deps);
  registerProjectRoutes(deps);
  registerProjectMemoryRoutes(deps);
  registerProjectSkillRoutes(deps);
  registerDataCatalogRoutes(deps);
  registerSkillDraftRoutes(deps);
  registerTopologyRoutes(deps);
  if (features.shareRoutes) registerShareRoutes(deps, publicRouter);
  if (features.labRoutes) registerLabRoutes(deps);
  registerRunRoutes(deps);

  router.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof LockConflictError) { res.status(409).json({ error: err.message }); return; }
    const status = err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 500;
    const detail = err instanceof Error ? err.message : String(err);
    if (status >= 500) log('error', 'http.unhandled', { status, detail });
    res.status(status).json({ error: status >= 500 ? '服务器内部错误，请稍后重试' : detail });
  });

  async function restore() {
    await store.flush().catch(() => undefined);
    if (options.dataDir) {
      bindDataDir(options.dataDir);
    } else {
      const resolved = await resolveDataDir();
      bindDataDir(resolved.dir);
      storageState.source = resolved.source;
      storageState.envLocked = options.lockDataDir ?? resolved.envLocked;
    }
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await store.restore();
    await shareStore.restore();
    await migrateDockerViaResources(projects.values(), secretsRef, persist);
    await environment.restore();
  }

  async function shutdown() {
    for (const controller of controllers.values()) controller.abort();
    if (activeRuns.size) {
      await Promise.race([Promise.allSettled([...activeRuns]), new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    await store.flush().catch(() => undefined);
    await persist().catch(() => undefined);
  }

  /** 宿主只读资源导入辅助方法：复用项目互斥锁、连通性验证与加密 SecretStore。 */
  async function importResource(projectId: string, config: unknown, secret?: string): Promise<Record<string, unknown>> {
    const project = projects.get(projectId);
    if (!project) throw new Error('Project not found');
    const parsed = resourceInput.parse(config);
    return projectLock.run(project.id, async () => {
      const saved = await saveResource(project, { ...parsed, id: randomUUID() } as Resource, secret, secretsRef, persist);
      return publicResource(saved);
    });
  }

  function configureRuntime(runtime: { agent?: DiagnosticAgentPort; secrets?: SecretStore }) {
    configuredAgent = runtime.agent;
    if (runtime.secrets) { secrets = runtime.secrets; providedSecrets = true; }
  }

  return {
    router, publicRouter, store, projects, runs, secrets: secretsRef, projectLock, persist,
    dataDir: () => dataDir,
    runningCount: () => controllers.size,
    flush: store.flush,
    restore,
    shutdown,
    importResource,
    configureRuntime,
  };
}
