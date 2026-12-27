import { generateSkillDraft } from '../skillDraft.js';
import { recommendSkill } from '../skillRecommendation.js';
import type { RouteDeps } from './deps.js';

/** 排查手册沉淀：从已完成诊断生成手册草稿（只读计算，不落库；保存走项目手册 POST），以及确定性沉淀推荐。 */
export function registerSkillDraftRoutes(deps: RouteDeps) {
  const { app, store } = deps;
  app.get('/api/v1/runs/:id/skill-recommendation', (req, res) => {
    const run = store.runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    const project = store.projects.get(run.projectId);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    res.json({ data: recommendSkill(run, project) });
  });
  app.post('/api/v1/runs/:id/skill-draft', async (req, res) => {
    const run = store.runs.get(req.params.id);
    if (!run) { res.status(404).json({ error: 'Run not found' }); return; }
    const project = store.projects.get(run.projectId);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    if (run.status !== 'completed') { res.status(409).json({ error: '仅已完成的诊断可以沉淀为排查手册' }); return; }
    if (!run.events.some(event => event.type === 'report')) { res.status(409).json({ error: '该诊断没有完整报告，无法生成排查手册草稿' }); return; }
    try {
      const draft = await generateSkillDraft({
        complete: (system, user) => deps.modelConfig().complete(system, user, 4096),
        run, project,
      });
      res.json({ data: draft });
    } catch (error) {
      res.status(502).json({ error: `生成排查手册草稿失败：${error instanceof Error ? error.message : String(error)}` });
    }
  });
}
