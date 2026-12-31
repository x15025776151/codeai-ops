import type express from 'express';
import { createRunShareInput } from '../../shared/contracts.js';
import { createRunShare, isShareActive, resolvePublicShare, sharedSnapshotToMarkdown, toShareSummary } from '../shareService.js';
import type { RouteDeps } from './deps.js';

function applyPublicSecurityHeaders(res: express.Response) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/** 诊断报告只读分享路由：管理接口走受鉴权 router，公开只读访问隔离在独立 publicRouter（仅 GET）。 */
export function registerShareRoutes(deps: RouteDeps, publicRouter: express.IRouter) {
  const { app, store, controllers } = deps;

  app.get('/v1/runs/:id/shares', (req, res) => {
    const run = store.runs.get(req.params.id);
    if (!run || deps.environment().isTestProject(run.projectId)) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    const active = deps.shareStore().listByRun(run.id).filter(record => isShareActive(record)).map(toShareSummary);
    res.json({ data: active });
  });

  app.post('/v1/runs/:id/shares', async (req, res) => {
    const run = store.runs.get(req.params.id);
    if (!run || deps.environment().isTestProject(run.projectId)) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    if (run.status === 'running' || controllers.has(run.id)) {
      res.status(409).json({ error: '诊断仍在进行中，请等待完成后再创建只读分享链接' });
      return;
    }
    const parsed = createRunShareInput.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: '分享配置参数不合法（有效期支持 24h / 7d / 30d / never）' });
      return;
    }
    const project = store.projects.get(run.projectId);
    const summary = await createRunShare(deps.shareStore(), run, project, parsed.data);
    res.status(201).json({ data: summary });
  });

  app.delete('/v1/runs/:id/shares/:shareId', async (req, res) => {
    const record = deps.shareStore().get(req.params.shareId);
    if (!record || record.runId !== req.params.id) {
      res.status(404).json({ error: 'Share link not found' });
      return;
    }
    await deps.shareStore().revoke(record.id);
    res.status(204).end();
  });

  publicRouter.get('/shares/:token', (req, res) => {
    applyPublicSecurityHeaders(res);
    const result = resolvePublicShare(deps.shareStore(), req.params.token);
    if (result.status === 'not_found') {
      res.status(404).json({ error: '分享链接不存在' });
      return;
    }
    if (result.status === 'expired') {
      res.status(410).json({ error: '分享链接已过期或已被撤销' });
      return;
    }
    res.json({ data: result.snapshot });
  });

  publicRouter.get('/shares/:token/export.md', (req, res) => {
    applyPublicSecurityHeaders(res);
    const result = resolvePublicShare(deps.shareStore(), req.params.token);
    if (result.status === 'not_found') {
      res.status(404).json({ error: '分享链接不存在' });
      return;
    }
    if (result.status === 'expired') {
      res.status(410).json({ error: '分享链接已过期或已被撤销' });
      return;
    }
    const locale = /^en/i.test(req.headers['accept-language'] ?? '') ? 'en' : 'zh';
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="shared-run-${result.snapshot.shareId}.md"`);
    res.send(sharedSnapshotToMarkdown(result.snapshot, locale));
  });
}
