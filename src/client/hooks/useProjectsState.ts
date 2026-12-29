import { useEffect, useState } from 'react';
import { type Project, type ProjectSkill, type Resource } from '../../shared/contracts.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';
import i18n from '../i18n.js';
import { readLastProject, rememberProject, resolveInitialProject } from '../lastProject.js';

/** 项目列表、当前选中项目、代码仓表单与仓库/资源开关。 */
export function useProjectsState({ setBusy, setError, notify }: { setBusy: (busy: boolean) => void; setError: (error: string) => void; notify: (message: string) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState('');
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [projectName, setProjectName] = useState('');
  const [targetProject, setTargetProject] = useState('');
  const [repoEditor, setRepoEditor] = useState<{ projectId: string; repoId: string; description: string; productionCommits: Record<string, string> }>();
  const [knowledgeEditor, setKnowledgeEditor] = useState<{ projectId: string; knowledge: string }>();
  const [skillsEditor, setSkillsEditor] = useState<{ projectId: string; skills: ProjectSkill[] }>();
  const [duplicatingResource, setDuplicatingResource] = useState<{ projectId: string; resource: Resource; environment: string }>();

  async function refresh() {
    const list = await request<Project[]>('/api/v1/projects');
    setProjects(list);
    setSelected(current => {
      if (current && list.some(item => item.id === current)) return current;
      return resolveInitialProject(list, readLastProject());
    });
  }
  useEffect(() => { void refresh().catch(reason => setError(errorMessage(reason))); }, []);
  useEffect(() => { rememberProject(selected); }, [selected]);

  async function addRepository(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const repository = { name, path, ...(description.trim() ? { description: description.trim() } : {}) };
      let projectId = targetProject;
      if (projectId) {
        await request(`/api/v1/projects/${projectId}/repositories`, { method: 'POST', body: JSON.stringify(repository) });
      } else {
        const created = await request<Project>('/api/v1/projects', { method: 'POST', body: JSON.stringify({ name: projectName.trim() || name, repositories: [repository] }) });
        projectId = created.id;
      }
      await refresh(); setSelected(projectId); setName(''); setPath(''); setDescription(''); setProjectName(''); setTargetProject('');
      notify(i18n.t('ops.toast.repositoryAdded'));
    }
    catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  function applyRepositoryDirectorySelected(selectedPath: string) {
    setPath(selectedPath);
    if (!name) setName(selectedPath.split(/[\\/]/).filter(Boolean).at(-1) || 'project');
  }
  async function removeResource(projectId: string, resourceId: string) {
    try { await request(`/api/v1/projects/${projectId}/resources/${resourceId}`, { method: 'DELETE' }); await refresh(); }
    catch (reason) { setError(errorMessage(reason)); }
  }
  async function duplicateResource(projectId: string, resourceId: string, environment: string) {
    setBusy(true); setError('');
    try {
      const resource = await request<Resource>(`/api/v1/projects/${projectId}/resources/${resourceId}/duplicate`, { method: 'POST', body: JSON.stringify({ environment }) });
      await refresh(); setDuplicatingResource(undefined);
      notify(i18n.t('ops.toast.resourceDuplicated'));
      return resource;
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function removeRepository(projectId: string, repoId: string) {
    try {
      await request(`/api/v1/projects/${projectId}/repositories/${repoId}`, { method: 'DELETE' });
      await refresh();
    } catch (reason) { setError(errorMessage(reason)); }
  }
  async function updateRepository(event: React.FormEvent) {
    event.preventDefault();
    if (!repoEditor) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${repoEditor.projectId}/repositories/${repoEditor.repoId}`, { method: 'PATCH', body: JSON.stringify({ description: repoEditor.description.trim(), productionCommits: repoEditor.productionCommits }) });
      await refresh(); setRepoEditor(undefined);
      notify(i18n.t('ops.toast.repositorySaved'));
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function updateProjectKnowledge(event: React.FormEvent) {
    event.preventDefault();
    if (!knowledgeEditor) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${knowledgeEditor.projectId}/knowledge`, { method: 'PATCH', body: JSON.stringify({ knowledge: knowledgeEditor.knowledge.trim() }) });
      await refresh(); setKnowledgeEditor(undefined);
      notify(i18n.t('ops.toast.knowledgeSaved'));
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function openSkillsEditor(projectId: string) {
    setError('');
    try {
      const skills = await request<ProjectSkill[]>(`/api/v1/projects/${projectId}/skills`);
      setSkillsEditor({ projectId, skills });
    } catch (reason) { setError(errorMessage(reason)); }
  }
  async function saveProjectSkill(projectId: string, skill: { id?: string; name: string; description: string; content: string }) {
    setBusy(true); setError('');
    const payload = { name: skill.name.trim(), description: skill.description.trim(), content: skill.content.trim() };
    try {
      const saved = skill.id
        ? await request<ProjectSkill>(`/api/v1/projects/${projectId}/skills/${skill.id}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await request<ProjectSkill>(`/api/v1/projects/${projectId}/skills`, { method: 'POST', body: JSON.stringify(payload) });
      setSkillsEditor(current => current && current.projectId === projectId
        ? { ...current, skills: skill.id ? current.skills.map(item => item.id === saved.id ? saved : item) : [...current.skills, saved] }
        : current);
      await refresh();
      notify(i18n.t('ops.toast.skillSaved'));
      return true;
    } catch (reason) { setError(errorMessage(reason)); return false; } finally { setBusy(false); }
  }
  async function deleteProjectSkill(projectId: string, skillId: string) {
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${projectId}/skills/${skillId}`, { method: 'DELETE' });
      setSkillsEditor(current => current && current.projectId === projectId ? { ...current, skills: current.skills.filter(item => item.id !== skillId) } : current);
      await refresh();
      notify(i18n.t('ops.toast.skillRemoved'));
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function toggleRepository(projectId: string, repoId: string, enabled: boolean) {
    try {
      await request(`/api/v1/projects/${projectId}/repositories/${repoId}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (reason) { setError(errorMessage(reason)); }
  }
  async function toggleResource(projectId: string, resourceId: string, enabled: boolean) {
    try {
      await request(`/api/v1/projects/${projectId}/resources/${resourceId}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (reason) { setError(errorMessage(reason)); }
  }

  return {
    projects, setProjects, selected, setSelected,
    path, setPath, name, setName, description, setDescription,
    projectName, setProjectName, targetProject, setTargetProject, repoEditor, setRepoEditor, knowledgeEditor, setKnowledgeEditor,
    skillsEditor, setSkillsEditor, openSkillsEditor, saveProjectSkill, deleteProjectSkill,
    refresh, addRepository, applyRepositoryDirectorySelected, removeResource, removeRepository, updateRepository, updateProjectKnowledge, toggleRepository, toggleResource,
    duplicatingResource, setDuplicatingResource, duplicateResource,
  };
}

export type ProjectsState = ReturnType<typeof useProjectsState>;
