import { useState } from 'react';
import { DEFAULT_ENVIRONMENT, type RunMode } from '../shared/contracts.js';
import { request } from './api.js';
import { useDiagnosisRun } from './hooks/useDiagnosisRun.js';
import { useModelSettings } from './hooks/useModelSettings.js';
import { useNavigation } from './hooks/useNavigation.js';
import { useProjectsState, type RepositoryScan } from './hooks/useProjectsState.js';
import { useResourceForm } from './useResourceForm.js';

export const SESSION_PAGE_SIZE = 5;
export type { RepositoryScan };

/**
 * 诊断台状态组合入口：按域拆分（模型设置、项目/仓库、诊断会话、资源表单、导航），
 * 在此组合并派生跨域数据，保持 OpsState 形状供页面组件使用。
 */
export function useOpsApp() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nav = useNavigation();
  const model = useModelSettings(setError);
  const proj = useProjectsState({ setBusy, setError });
  const project = proj.projects.find(item => item.id === proj.selected);
  const diagnosis = useDiagnosisRun({
    selected: proj.selected, project, engine: model.engine, mode: model.mode,
    setSelected: proj.setSelected, setEngine: model.setEngine, setMode: model.setMode, setBusy, setError,
  });
  const form = useResourceForm({ projects: proj.projects, request, refresh: proj.refresh, setBusy, setError });

  const activeEnvironment = diagnosis.run?.environment ?? diagnosis.environment;
  const environmentResources = (project?.resources ?? []).filter(resource => (resource.environment ?? DEFAULT_ENVIRONMENT) === activeEnvironment && resource.enabled !== false);
  const activeMode: RunMode = diagnosis.run ? (diagnosis.run.mode ?? 'incident') : model.mode;
  const general = activeMode === 'general';
  const projectSessions = diagnosis.sessions.filter(item => item.projectId === proj.selected);
  const sessionPageCount = Math.max(1, Math.ceil(projectSessions.length / SESSION_PAGE_SIZE));
  const currentSessionPage = Math.min(diagnosis.sessionPage, sessionPageCount);
  const sessionItems = projectSessions.slice((currentSessionPage - 1) * SESSION_PAGE_SIZE, currentSessionPage * SESSION_PAGE_SIZE);

  async function inspectRepository(projectId: string, repoId: string) {
    try {
      const result = await request<RepositoryScan>(`/api/v1/projects/${projectId}/repositories/${repoId}/scan`, { method: 'POST' });
      if (!result) throw new Error('仓库扫描没有返回结果');
      proj.setSelected(projectId);
      proj.setScans(previous => ({ ...previous, [repoId]: result }));
      if (result?.suggestions.length) {
        const suggestion = result.suggestions.find(item => item.kind === form.resourceKind) ?? result.suggestions[0];
        form.setResourceKind(suggestion.kind);
        form.setResourceName(suggestion.name);
        form.setResourceHost(suggestion.host);
        form.setResourcePort(suggestion.port);
        form.setResourceValidation('scan-hint');
      }
    }
    catch (reason) { setError(String(reason)); }
  }
  async function removeProject(projectId: string) {
    try {
      await request(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
      if (proj.selected === projectId) { proj.setSelected(''); proj.setScans({}); diagnosis.clearRun(); }
      await proj.refresh();
    } catch (reason) { setError(String(reason)); }
  }
  function applySuggestion(projectId: string, suggestion: RepositoryScan['suggestions'][number]) {
    form.resetResourceForm();
    proj.setSelected(projectId);
    form.setResourceKind(suggestion.kind); form.setResourceName(suggestion.name); form.setResourceHost(suggestion.host); form.setResourcePort(suggestion.port);
    form.setResourceValidation('suggestion-hint');
    form.setEnvironmentFormProject(projectId);
    nav.setSection('environments');
  }

  return {
    refresh: proj.refresh,
    projects: proj.projects, selected: proj.selected, setSelected: proj.setSelected,
    path: proj.path, setPath: proj.setPath, name: proj.name, setName: proj.setName,
    description: proj.description, setDescription: proj.setDescription,
    productionCommit: proj.productionCommit, setProductionCommit: proj.setProductionCommit,
    projectName: proj.projectName, setProjectName: proj.setProjectName, targetProject: proj.targetProject, setTargetProject: proj.setTargetProject,
    repoEditor: proj.repoEditor, setRepoEditor: proj.setRepoEditor,
    knowledgeEditor: proj.knowledgeEditor, setKnowledgeEditor: proj.setKnowledgeEditor, updateProjectKnowledge: proj.updateProjectKnowledge,
    symptom: diagnosis.symptom, setSymptom: diagnosis.setSymptom, modelConsent: diagnosis.modelConsent, setModelConsent: diagnosis.setModelConsent,
    events: diagnosis.events, setEvents: diagnosis.setEvents, run: diagnosis.run, setRun: diagnosis.setRun,
    scans: proj.scans, setScans: proj.setScans, busy, error,
    ...form, followup: diagnosis.followup, setFollowup: diagnosis.setFollowup,
    sessions: diagnosis.sessions, showModelSettings: nav.showModelSettings, setShowModelSettings: nav.setShowModelSettings,
    section: nav.section, setSection: nav.setSection, modelConfig: model.modelConfig, setModelConfig: model.setModelConfig,
    engineDefault: model.engineDefault, engine: model.engine, setEngine: model.setEngine, mode: model.mode, setMode: model.setMode,
    environment: diagnosis.environment, setEnvironment: diagnosis.setEnvironment, projectEnvironments: diagnosis.projectEnvironments, activeEnvironment, environmentResources,
    modelApiKey: model.modelApiKey, setModelApiKey: model.setModelApiKey, modelBusy: model.modelBusy, modelMessage: model.modelMessage,
    setModelMessage: model.setModelMessage, sessionPage: diagnosis.sessionPage, setSessionPage: diagnosis.setSessionPage,
    project, activeMode, general,
    projectSessions, sessionPageCount, currentSessionPage, sessionItems,
    addRepository: proj.addRepository, pickRepositoryDirectory: proj.pickRepositoryDirectory, startDiagnosis: diagnosis.startDiagnosis,
    openRepositoryManagement: nav.openRepositoryManagement, inspectRepository, removeResource: proj.removeResource, removeProject,
    removeRepository: proj.removeRepository, updateRepository: proj.updateRepository, toggleRepository: proj.toggleRepository, toggleResource: proj.toggleResource, applySuggestion, cancel: diagnosis.cancel,
    sendFollowup: diagnosis.sendFollowup, retryTurn: diagnosis.retryTurn, openConversation: diagnosis.openConversation, newConversation: diagnosis.newConversation,
    removeSession: diagnosis.removeSession, saveModelConfig: model.saveModelConfig, testModelConfig: model.testModelConfig, exportMarkdown: diagnosis.exportMarkdown,
  };
}

export type OpsState = ReturnType<typeof useOpsApp>;
