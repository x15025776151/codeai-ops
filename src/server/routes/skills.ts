import { randomUUID } from 'node:crypto';
import express from 'express';
import {
  SKILLS_MAX_ARCHIVE_BYTES, skillBindingCreateInput, skillBindingUpdateInput, skillManifestHeader, skillManifestSchema,
  type Project, type Skill, type SkillBinding,
} from '../../shared/contracts.js';
import { draftSkillManifest } from '../skillDraft.js';
import { skillSecretId } from '../skillRuntime.js';
import { parseSkillPackage, removeSkillFiles, validateSkillParams, writeSkillFiles } from '../skills.js';
import type { RouteDeps } from './deps.js';

function publicSkill(skill: Skill) {
  const { instructions: _instructions, ...rest } = skill;
  return rest;
}

/** 技能库与环境组绑定路由。 */
export function registerSkillRoutes(deps: RouteDeps) {
  const { app, store, persist, secrets, dataDir, projectLock } = deps;
  const { projects, skills } = store;

  app.get('/api/v1/skills', (_req, res) => res.json({ data: [...skills.values()].map(publicSkill) }));

  app.post('/api/v1/skills', express.raw({ type: ['application/zip', 'application/octet-stream'], limit: SKILLS_MAX_ARCHIVE_BYTES }), async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.length) { res.status(400).json({ error: '请上传技能 zip 包' }); return; }
      const parsed = parseSkillPackage(req.body);
      const header = req.headers[skillManifestHeader];
      let manifest = parsed.manifest;
      let confirmed = parsed.explicitManifest;
      if (!confirmed && typeof header === 'string' && header.trim()) {
        let raw: unknown;
        try { raw = JSON.parse(Buffer.from(header, 'base64').toString('utf8')); }
        catch { res.status(400).json({ error: '技能参数定义不是有效的 JSON' }); return; }
        const result = skillManifestSchema.safeParse(raw);
        if (!result.success) { res.status(400).json({ error: `技能参数定义不符合契约：${result.error.issues[0]?.message ?? '无效配置'}` }); return; }
        manifest = { ...result.data, name: parsed.name };
        confirmed = true;
      }
      if (!confirmed) {
        const draft = await draftSkillManifest(parsed.instructions, deps.modelConfig());
        res.json({ data: {
          requiresConfirmation: true,
          skillName: parsed.name,
          draft: { ...draft.manifest, name: parsed.name, description: parsed.description || draft.manifest.description },
          ...(draft.warning ? { warning: draft.warning } : {}),
        } });
        return;
      }
      if ([...skills.values()].some(skill => skill.name === parsed.name)) { res.status(409).json({ error: `技能 ${parsed.name} 已存在，请先删除旧版本` }); return; }
      const description = manifest.description || parsed.description;
      const skill: Skill = {
        id: randomUUID(), name: parsed.name, description,
        inputs: manifest.inputs, capabilities: manifest.capabilities,
        instructions: parsed.instructions, createdAt: new Date().toISOString(),
      };
      await writeSkillFiles(dataDir(), skill.id, parsed.files);
      skills.set(skill.id, skill);
      try { await persist(); }
      catch (error) { skills.delete(skill.id); await removeSkillFiles(dataDir(), skill.id).catch(() => undefined); throw error; }
      res.status(201).json({ data: publicSkill(skill) });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : '技能包解析失败' }); }
  });

  app.delete('/api/v1/skills/:id', async (req, res) => {
    const skill = skills.get(req.params.id);
    if (!skill) { res.status(404).json({ error: 'Skill not found' }); return; }
    if ([...projects.values()].some(project => (project.skillBindings ?? []).some(binding => binding.skillId === skill.id))) {
      res.status(409).json({ error: '技能仍被环境绑定，请先解绑' }); return;
    }
    skills.delete(skill.id);
    try { await persist(); } catch (error) { skills.set(skill.id, skill); throw error; }
    await removeSkillFiles(dataDir(), skill.id).catch(() => undefined);
    res.status(204).end();
  });

  function validateHttpConfig(skill: Skill, http: NonNullable<SkillBinding['http']>) {
    return skill.capabilities.some(item => item.id === http.capabilityId) ? undefined : `技能未声明能力 ${http.capabilityId}`;
  }

  async function saveBindingSecret(bindingId: string, value: string) {
    await secrets.set(skillSecretId(bindingId), value);
  }

  app.post('/api/v1/projects/:projectId/skill-bindings', async (req, res) => {
    const project = projects.get(req.params.projectId);
    if (!project || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = skillBindingCreateInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: '技能绑定参数不合法' }); return; }
    const skill = skills.get(parsed.data.skillId);
    if (!skill) { res.status(404).json({ error: 'Skill not found' }); return; }
    const paramError = validateSkillParams(skill, parsed.data.params, 'environment');
    if (paramError) { res.status(400).json({ error: paramError }); return; }
    if (parsed.data.http) {
      const error = validateHttpConfig(skill, parsed.data.http);
      if (error) { res.status(400).json({ error }); return; }
    }
    const capability = parsed.data.http ? skill.capabilities.find(item => item.id === parsed.data.http?.capabilityId) : undefined;
    if (capability && capability.auth !== 'none' && !parsed.data.secret) { res.status(400).json({ error: '请填写技能查询接口的凭据' }); return; }
    if ((project.skillBindings ?? []).some(binding => binding.environment === parsed.data.environment && binding.skillId === skill.id)) {
      res.status(409).json({ error: '该环境已绑定此技能' }); return;
    }
    if (projectLock.isBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    await projectLock.run(project.id, async () => {
      const binding: SkillBinding = {
        id: randomUUID(), environment: parsed.data.environment, skillId: skill.id, params: parsed.data.params,
        ...(parsed.data.http ? { http: parsed.data.http } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        ...(parsed.data.secret && capability?.auth !== 'none' ? { secretConfigured: true } : {}),
      };
      const previous = project.skillBindings;
      if (binding.secretConfigured && parsed.data.secret) await saveBindingSecret(binding.id, parsed.data.secret);
      project.skillBindings = [...(previous ?? []), binding];
      try { await persist(); }
      catch (error) {
        project.skillBindings = previous;
        await secrets.delete(skillSecretId(binding.id)).catch(() => undefined);
        throw error;
      }
      res.status(201).json({ data: binding });
    });
  });

  app.put('/api/v1/projects/:projectId/skill-bindings/:bindingId', async (req, res) => {
    const project = projects.get(req.params.projectId);
    const binding = project?.skillBindings?.find(item => item.id === req.params.bindingId);
    if (!project || !binding || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Skill binding not found' }); return; }
    const skill = skills.get(binding.skillId);
    if (!skill) { res.status(404).json({ error: 'Skill not found' }); return; }
    const parsed = skillBindingUpdateInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: '技能绑定参数不合法' }); return; }
    const paramError = validateSkillParams(skill, parsed.data.params, 'environment');
    if (paramError) { res.status(400).json({ error: paramError }); return; }
    if (parsed.data.http) {
      const error = validateHttpConfig(skill, parsed.data.http);
      if (error) { res.status(400).json({ error }); return; }
    }
    const capability = parsed.data.http ? skill.capabilities.find(item => item.id === parsed.data.http?.capabilityId) : undefined;
    if (capability && capability.auth !== 'none' && !parsed.data.secret && !binding.secretConfigured) { res.status(400).json({ error: '请填写技能查询接口的凭据' }); return; }
    if (projectLock.isBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    await projectLock.run(project.id, async () => {
      const previous = { ...binding, ...(binding.http ? { http: { ...binding.http } } : {}) };
      const next: SkillBinding = {
        ...binding, params: parsed.data.params,
        ...(parsed.data.http ? { http: parsed.data.http } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      };
      if (parsed.data.http === undefined) delete next.http;
      if (parsed.data.secret && capability?.auth !== 'none') {
        next.secretConfigured = true;
        await saveBindingSecret(binding.id, parsed.data.secret);
      }
      project.skillBindings = (project.skillBindings ?? []).map(item => item.id === binding.id ? next : item);
      try { await persist(); }
      catch (error) { project.skillBindings = (project.skillBindings ?? []).map(item => item.id === binding.id ? previous : item); throw error; }
      res.json({ data: next });
    });
  });

  app.delete('/api/v1/projects/:projectId/skill-bindings/:bindingId', async (req, res) => {
    const project = projects.get(req.params.projectId);
    const binding = project?.skillBindings?.find(item => item.id === req.params.bindingId);
    if (!project || !binding || deps.environment().isTestProject(project.id)) { res.status(404).json({ error: 'Skill binding not found' }); return; }
    if (projectLock.isBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
    await projectLock.run(project.id, async () => {
      const previous: Project['skillBindings'] = project.skillBindings;
      project.skillBindings = (previous ?? []).filter(item => item.id !== binding.id);
      try { await persist(); } catch (error) { project.skillBindings = previous; throw error; }
      await secrets.delete(skillSecretId(binding.id)).catch(() => undefined);
      res.status(204).end();
    });
  });
}
