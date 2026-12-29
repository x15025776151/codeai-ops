import { randomUUID } from 'node:crypto';
import { projectSkillInput, SKILL_DESCRIPTION_MAX, SKILL_NAME_MAX, SKILL_CONTENT_MAX, SKILLS_MAX, type ProjectSkill } from '../../shared/contracts.js';
import type { RouteDeps } from './deps.js';

const INVALID_SKILL_MESSAGE = `手册名称（≤${SKILL_NAME_MAX} 字）、描述（≤${SKILL_DESCRIPTION_MAX} 字）、正文（≤${SKILL_CONTENT_MAX} 字）不能为空`;

/** 项目排查手册 CRUD（独立成路由，避免 projects.ts 超出文件行数预算）。 */
export function registerProjectSkillRoutes(deps: RouteDeps) {
  const { app, store, persist, projectLock } = deps;
  const { projects } = store;
  const findProject = (id: string) => {
    const project = projects.get(id);
    return project && !deps.environment().isTestProject(project.id) ? project : undefined;
  };

  app.get('/api/v1/projects/:id/skills', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    res.json({ data: project.skills ?? [] });
  });

  app.post('/api/v1/projects/:id/skills', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    let input: ReturnType<typeof projectSkillInput.parse>;
    try { input = projectSkillInput.parse(req.body); }
    catch { res.status(400).json({ error: INVALID_SKILL_MESSAGE }); return; }
    await projectLock.run(project.id, async () => {
      const previous = project.skills ?? [];
      if (previous.length >= SKILLS_MAX) { res.status(409).json({ error: `项目排查手册最多 ${SKILLS_MAX} 本` }); return; }
      const skill: ProjectSkill = { id: randomUUID(), ...input };
      project.skills = [...previous, skill];
      try { await persist(); } catch (error) { if (previous.length) project.skills = previous; else delete project.skills; throw error; }
      res.status(201).json({ data: skill });
    });
  });

  app.put('/api/v1/projects/:id/skills/:skillId', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    let input: ReturnType<typeof projectSkillInput.parse>;
    try { input = projectSkillInput.parse(req.body); }
    catch { res.status(400).json({ error: INVALID_SKILL_MESSAGE }); return; }
    await projectLock.run(project.id, async () => {
      const previous = project.skills ?? [];
      const current = previous.find(skill => skill.id === req.params.skillId);
      if (!current) { res.status(404).json({ error: 'Skill not found' }); return; }
      const next: ProjectSkill = { ...current, ...input };
      project.skills = previous.map(skill => skill.id === next.id ? next : skill);
      try { await persist(); } catch (error) { project.skills = previous; throw error; }
      res.json({ data: next });
    });
  });

  app.delete('/api/v1/projects/:id/skills/:skillId', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    await projectLock.run(project.id, async () => {
      const previous = project.skills ?? [];
      const current = previous.find(skill => skill.id === req.params.skillId);
      if (!current) { res.status(404).json({ error: 'Skill not found' }); return; }
      const next = previous.filter(skill => skill.id !== current.id);
      if (next.length) project.skills = next; else delete project.skills;
      try { await persist(); } catch (error) { project.skills = previous; throw error; }
      res.status(204).end();
    });
  });
}
