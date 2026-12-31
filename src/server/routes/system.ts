import path from 'node:path';
import { createRequire } from 'node:module';
import { AGENT_ENGINES } from '../../shared/contracts.js';
import { modelProfileInput, modelTestInput } from '../../shared/modelConfig.js';
import { envExportInput, envImportInput, envImportValidateInput } from '../../shared/envTransfer.js';
import { storageMigrateInput } from '../../shared/storage.js';
import { directoryQueryInput } from '../../shared/directoryBrowser.js';
import { listDirectory } from '../directoryBrowser.js';
import { applyEnvBundle, analyzeEnvBundle, buildEnvBundle } from '../envTransfer.js';
import { bootstrapDir, copyAndVerify, validateTarget, writeLocationPointer } from '../storage.js';
import type { RouteDeps } from './deps.js';

/** 应用版本：优先取 package.json；单文件二进制下资源不随行，回退构建期注入的环境变量。 */
const APP_VERSION = (() => {
  try { return (createRequire(import.meta.url)('../../../package.json') as { version?: string }).version ?? '0.0.0'; }
  catch { return process.env.CODEAI_OPS_VERSION || '0.0.0'; }
})();

/** 系统级路由：健康检查、存储目录、模型设置、环境导入导出。 */
export function registerSystemRoutes(deps: RouteDeps) {
  const { app, store, persist, secrets } = deps;

  app.get('/v1/health', (_req, res) => res.json({ status: 'ok', version: APP_VERSION }));
  app.get('/v1/auth/verify', (_req, res) => res.json({ data: { ok: true } }));
  if (deps.features.directoryBrowserRoute) {
    app.get('/v1/fs/directories', async (req, res) => {
      let input: ReturnType<typeof directoryQueryInput.parse>;
      try { input = directoryQueryInput.parse({ path: typeof req.query.path === 'string' ? req.query.path : undefined }); }
      catch { res.status(400).json({ error: '目录路径无效' }); return; }
      try { res.json({ data: await listDirectory(input.path) }); }
      catch (error) { res.status(400).json({ error: `无法读取目录：${error instanceof Error ? error.message : String(error)}` }); }
    });
  }
  if (deps.features.storageRoutes) {
    app.get('/v1/storage', (_req, res) => {
      res.json({
        data: {
          dataDir: deps.dataDir(),
          defaultDir: bootstrapDir(),
          source: deps.storage.source,
          envLocked: deps.storage.envLocked,
        },
      });
    });
    app.post('/v1/storage/migrate', async (req, res) => {
      if (deps.storage.envLocked) { res.status(409).json({ error: '当前数据目录由环境变量 CODEAI_OPS_HOME 指定，无法在页面更改' }); return; }
      let input: ReturnType<typeof storageMigrateInput.parse>;
      try { input = storageMigrateInput.parse(req.body ?? {}); }
      catch { res.status(400).json({ error: '请填写有效的目标目录' }); return; }
      await deps.projectLock.runGlobal(async () => {
        if ((await deps.environment().status()).running) {
          res.status(409).json({ error: '有诊断、环境修改或测试环境正在运行，请完成后重试' }); return;
        }
        const previousDir = deps.dataDir();
        let target: string;
        try { target = await validateTarget(previousDir, input.targetDir); }
        catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '目标目录不可用' }); return; }
        await store.flush();
        let migratedFiles: number;
        try { migratedFiles = await copyAndVerify(previousDir, target); }
        catch (error) { res.status(500).json({ error: error instanceof Error ? error.message : '数据迁移失败' }); return; }
        try {
          deps.rebindDataDir(target);
          await persist();
          await writeLocationPointer(bootstrapDir(), target);
        } catch (error) {
          deps.rebindDataDir(previousDir);
          await persist().catch(() => undefined);
          res.status(500).json({ error: `切换数据目录失败：${error instanceof Error ? error.message : String(error)}` });
          return;
        }
        deps.storage.source = target === path.resolve(bootstrapDir()) ? 'default' : 'pointer';
        res.json({ data: { dataDir: target, previousDir, keptOldCopy: true, migratedFiles } });
      }, '有诊断、环境修改或测试环境正在运行，请完成后重试');
    });
  }

  app.get('/v1/model-config', async (_req, res) => res.json({ data: await deps.modelConfig().settings() }));
  app.post('/v1/model-config/profiles/:id/activate', async (req, res) => {
    try { res.json({ data: await deps.modelConfig().activate(req.params.id) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
  });
  app.get('/v1/agent-engine', (_req, res) => res.json({ data: { default: deps.defaultEngine, engines: AGENT_ENGINES } }));
  if (deps.features.modelConfigRoutes) {
    app.post('/v1/model-config/profiles', async (req, res) => {
      try {
        const input = modelProfileInput.parse(req.body);
        res.status(201).json({ data: await deps.modelConfig().create(input) });
      } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
    });
    app.put('/v1/model-config/profiles/:id', async (req, res) => {
      try {
        const input = modelProfileInput.parse(req.body);
        res.json({ data: await deps.modelConfig().update(req.params.id, input) });
      } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
    });
    app.delete('/v1/model-config/profiles/:id', async (req, res) => {
      try { res.json({ data: await deps.modelConfig().remove(req.params.id) }); }
      catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
    });
    app.post('/v1/model-config/test', async (req, res) => {
      try {
        const input = modelTestInput.parse(req.body ?? {});
        res.json({ data: await deps.modelConfig().test(input) });
      } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Model connection test failed' }); }
    });
  }

  app.post('/v1/env/export', async (req, res) => {
    try {
      const input = envExportInput.parse(req.body ?? {});
      const exportable = [...store.projects.values()].filter(project => !deps.environment().isTestProject(project.id));
      let selected = exportable;
      if (input.projectIds) {
        const wanted = new Set(input.projectIds);
        const missing = [...wanted].filter(id => !exportable.some(project => project.id === id));
        if (missing.length) throw new Error(`项目不存在: ${missing.join(', ')}`);
        selected = exportable.filter(project => wanted.has(project.id));
      }
      const bundle = await buildEnvBundle({
        projects: selected,
        secrets, modelConfig: deps.modelConfig(),
        includeModelConfig: input.includeModelConfig, includeSecrets: input.includeSecrets, passphrase: input.passphrase,
      });
      res.json({ data: bundle });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境导出失败' }); }
  });
  app.post('/v1/env/import/validate', async (req, res) => {
    try {
      const input = envImportValidateInput.parse(req.body ?? {});
      const { summary } = await analyzeEnvBundle(input.bundle, input.passphrase);
      res.json({ data: summary });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境文件校验失败' }); }
  });
  app.post('/v1/env/import', async (req, res) => {
    await deps.projectLock.runGlobal(async () => {
      try {
        const input = envImportInput.parse(req.body ?? {});
        const { bundle, secretValues } = await analyzeEnvBundle(input.bundle, input.passphrase);
        const result = await applyEnvBundle({
          bundle, secretValues, mode: input.mode, repoPaths: input.repoPaths,
          existing: store, secrets, modelConfig: deps.modelConfig(), persist, dataDir: deps.dataDir(),
        });
        res.json({ data: result });
      } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境导入失败' }); }
    }, '有诊断或环境修改正在进行，请完成后重试');
  });
}
