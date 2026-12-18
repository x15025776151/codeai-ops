import path from 'node:path';
import type { RequestHandler } from 'express';
import { AGENT_ENGINES } from '../../shared/contracts.js';
import { modelConfigInput } from '../../shared/modelConfig.js';
import { envExportInput, envImportInput, envImportValidateInput } from '../../shared/envTransfer.js';
import { storageMigrateInput } from '../../shared/storage.js';
import { pickDirectory } from '../directoryPicker.js';
import { applyEnvBundle, analyzeEnvBundle, buildEnvBundle } from '../envTransfer.js';
import { bootstrapDir, copyAndVerify, validateTarget, writeLocationPointer } from '../storage.js';
import type { RouteDeps } from './deps.js';

/** 「选择目录」原生对话框路由：同一套取消 / 错误映射。 */
function directoryPickerRoute(title: string, missingHint: string): RequestHandler {
  return async (_req, res) => {
    try {
      const selectedPath = await pickDirectory(title);
      if (!selectedPath) { res.status(204).end(); return; }
      res.json({ data: { path: selectedPath } });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { res.status(500).json({ error: '目录选择器返回内容过长' }); return; }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { res.status(501).json({ error: missingHint }); return; }
      res.status(204).end();
    }
  };
}

/** 系统级路由：健康检查、存储目录、模型设置、环境导入导出。 */
export function registerSystemRoutes(deps: RouteDeps) {
  const { app, store, persist, secrets } = deps;

  app.get('/api/v1/health', (_req, res) => res.json({ status: 'ok', version: '1.0.0' }));
  app.get('/api/v1/auth/verify', (_req, res) => res.json({ data: { ok: true } }));
  app.post('/api/v1/projects/pick-directory', directoryPickerRoute('选择 Git 仓库目录', '当前系统未安装可用的目录选择器，请手动填写仓库绝对路径'));
  app.get('/api/v1/storage', (_req, res) => res.json({ data: { dataDir: deps.dataDir(), defaultDir: bootstrapDir(), source: deps.storage.source, envLocked: deps.storage.envLocked } }));
  app.post('/api/v1/storage/pick-directory', directoryPickerRoute('选择数据存储目录', '当前系统未安装可用的目录选择器，请手动填写目录绝对路径'));
  app.post('/api/v1/storage/migrate', async (req, res) => {
    if (deps.storage.envLocked) { res.status(409).json({ error: '当前数据目录由环境变量 CODEAI_OPS_HOME 指定，无法在页面更改' }); return; }
    if (deps.controllers.size > 0 || deps.projectLock.hasAnyEdit() || (await deps.environment().status()).running) {
      res.status(409).json({ error: '有诊断、环境修改或测试环境正在运行，请完成后重试' }); return;
    }
    const previousDir = deps.dataDir();
    let input: ReturnType<typeof storageMigrateInput.parse>;
    try { input = storageMigrateInput.parse(req.body ?? {}); }
    catch { res.status(400).json({ error: '请填写有效的目标目录' }); return; }
    let target: string;
    try { target = await validateTarget(previousDir, input.targetDir); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '目标目录不可用' }); return; }
    let migratedFiles: number;
    try { migratedFiles = await copyAndVerify(previousDir, target); }
    catch (error) { res.status(500).json({ error: error instanceof Error ? error.message : '数据迁移失败' }); return; }
    try {
      await store.flush();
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
  });

  app.get('/api/v1/model-config', async (_req, res) => res.json({ data: (await deps.modelConfig().read()).config }));
  app.get('/api/v1/agent-engine', (_req, res) => res.json({ data: { default: deps.defaultEngine, engines: AGENT_ENGINES } }));
  app.put('/api/v1/model-config', async (req, res) => {
    try {
      const input = modelConfigInput.parse(req.body);
      if (!input.apiKey && !(await deps.modelConfig().read()).config.keyConfigured) { res.status(400).json({ error: 'API Key is required for the first save' }); return; }
      const { apiKey, ...stored } = input;
      res.json({ data: await deps.modelConfig().save(stored, apiKey) });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid model configuration' }); }
  });
  app.post('/api/v1/model-config/test', async (req, res) => {
    try { res.json({ data: await deps.modelConfig().test(req.body) }); }
    catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : 'Model connection test failed' }); }
  });

  app.post('/api/v1/env/export', async (req, res) => {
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
  app.post('/api/v1/env/import/validate', async (req, res) => {
    try {
      const input = envImportValidateInput.parse(req.body ?? {});
      const { summary } = await analyzeEnvBundle(input.bundle, input.passphrase);
      res.json({ data: summary });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境文件校验失败' }); }
  });
  app.post('/api/v1/env/import', async (req, res) => {
    if (deps.controllers.size > 0 || deps.projectLock.hasAnyEdit()) { res.status(409).json({ error: '有诊断或环境修改正在进行，请完成后重试' }); return; }
    try {
      const input = envImportInput.parse(req.body ?? {});
      const { bundle, secretValues } = await analyzeEnvBundle(input.bundle, input.passphrase);
      const result = await applyEnvBundle({
        bundle, secretValues, mode: input.mode, repoPaths: input.repoPaths,
        existing: store, secrets, modelConfig: deps.modelConfig(), persist, dataDir: deps.dataDir(),
      });
      res.json({ data: result });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '环境导入失败' }); }
  });
}
