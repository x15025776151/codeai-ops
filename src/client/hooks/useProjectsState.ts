import { useEffect, useState } from 'react';
import { DEFAULT_ENVIRONMENT, type Project, type Resource } from '../../shared/contracts.js';
import { request } from '../api.js';

/** 项目列表、当前选中项目、代码仓表单与仓库/资源开关。 */
export function useProjectsState({ setBusy, setError }: { setBusy: (busy: boolean) => void; setError: (error: string) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState('');
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [productionCommit, setProductionCommit] = useState('');
  const [projectName, setProjectName] = useState('');
  const [targetProject, setTargetProject] = useState('');
  const [repoEditor, setRepoEditor] = useState<{ projectId: string; repoId: string; description: string; productionCommits: Record<string, string> }>();
  const [knowledgeEditor, setKnowledgeEditor] = useState<{ projectId: string; knowledge: string }>();
  const [duplicatingResource, setDuplicatingResource] = useState<{ projectId: string; resource: Resource; environment: string }>();

  async function refresh() { setProjects(await request<Project[]>('/api/v1/projects')); }
  useEffect(() => { void refresh().catch(reason => setError(reason.message)); }, []);

  async function addRepository(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const repository = { name, path, ...(description.trim() ? { description: description.trim() } : {}), ...(productionCommit.trim() ? { productionCommits: { [DEFAULT_ENVIRONMENT]: productionCommit.trim() } } : {}) };
      let projectId = targetProject;
      if (projectId) {
        await request(`/api/v1/projects/${projectId}/repositories`, { method: 'POST', body: JSON.stringify(repository) });
      } else {
        const created = await request<Project>('/api/v1/projects', { method: 'POST', body: JSON.stringify({ name: projectName.trim() || name, repositories: [repository] }) });
        projectId = created.id;
      }
      await refresh(); setSelected(projectId); setName(''); setPath(''); setDescription(''); setProductionCommit(''); setProjectName(''); setTargetProject('');
    }
    catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  async function pickRepositoryDirectory() {
    try {
      const selectedPath = await request<{ path: string } | undefined>('/api/v1/projects/pick-directory', { method: 'POST' });
      if (selectedPath?.path) { setPath(selectedPath.path); if (!name) setName(selectedPath.path.split('/').filter(Boolean).at(-1) || '项目'); }
    } catch (reason) { setError(String(reason)); }
  }
  async function removeResource(projectId: string, resourceId: string) {
    try { await request(`/api/v1/projects/${projectId}/resources/${resourceId}`, { method: 'DELETE' }); await refresh(); }
    catch (reason) { setError(String(reason)); }
  }
  async function duplicateResource(projectId: string, resourceId: string, environment: string) {
    setBusy(true); setError('');
    try {
      const resource = await request<Resource>(`/api/v1/projects/${projectId}/resources/${resourceId}/duplicate`, { method: 'POST', body: JSON.stringify({ environment }) });
      await refresh(); setDuplicatingResource(undefined);
      return resource;
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  async function removeRepository(projectId: string, repoId: string) {
    try {
      await request(`/api/v1/projects/${projectId}/repositories/${repoId}`, { method: 'DELETE' });
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  async function updateRepository(event: React.FormEvent) {
    event.preventDefault();
    if (!repoEditor) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${repoEditor.projectId}/repositories/${repoEditor.repoId}`, { method: 'PATCH', body: JSON.stringify({ description: repoEditor.description.trim(), productionCommits: repoEditor.productionCommits }) });
      await refresh(); setRepoEditor(undefined);
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  async function updateProjectKnowledge(event: React.FormEvent) {
    event.preventDefault();
    if (!knowledgeEditor) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${knowledgeEditor.projectId}/knowledge`, { method: 'PATCH', body: JSON.stringify({ knowledge: knowledgeEditor.knowledge.trim() }) });
      await refresh(); setKnowledgeEditor(undefined);
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  async function toggleRepository(projectId: string, repoId: string, enabled: boolean) {
    try {
      await request(`/api/v1/projects/${projectId}/repositories/${repoId}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  async function toggleResource(projectId: string, resourceId: string, enabled: boolean) {
    try {
      await request(`/api/v1/projects/${projectId}/resources/${resourceId}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }

  return {
    projects, setProjects, selected, setSelected,
    path, setPath, name, setName, description, setDescription, productionCommit, setProductionCommit,
    projectName, setProjectName, targetProject, setTargetProject, repoEditor, setRepoEditor, knowledgeEditor, setKnowledgeEditor,
    refresh, addRepository, pickRepositoryDirectory, removeResource, removeRepository, updateRepository, updateProjectKnowledge, toggleRepository, toggleResource,
    duplicatingResource, setDuplicatingResource, duplicateResource,
  };
}

export type ProjectsState = ReturnType<typeof useProjectsState>;
