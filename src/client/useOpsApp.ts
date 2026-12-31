import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_ENVIRONMENT, type RunMode } from '../shared/contracts.js';
import { request } from './api.js';
import { errorMessage } from './errorMessage.js';
import { useDiagnosisRun } from './hooks/useDiagnosisRun.js';
import { useModelSettings } from './hooks/useModelSettings.js';
import { useNavigation } from './hooks/useNavigation.js';
import { useProjectsState } from './hooks/useProjectsState.js';
import { useToast } from './hooks/useToast.js';
import i18next from 'i18next';
import { consentScopeKey } from './modelConsent.js';

export const SESSION_PAGE_SIZE = 5;

/**
 * 诊断台状态组合入口：按域拆分（模型设置、项目/仓库、诊断会话、资源表单、导航），
 * 在此组合并派生跨域数据，保持 OpsState 形状供页面组件使用。
 */
export function useOpsApp(options?: { onNotify?: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setErrorState] = useState('');
  /** 错误提示 8s 后自动消失；新错误重置计时，避免多个报错在顶部长期堆积。 */
  const errorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setError = useCallback((message: string) => {
    if (errorTimer.current) clearTimeout(errorTimer.current);
    if (message) errorTimer.current = setTimeout(() => setErrorState(''), 8000);
    setErrorState(message);
  }, []);
  const clearError = useCallback(() => {
    if (errorTimer.current) clearTimeout(errorTimer.current);
    setErrorState('');
  }, []);
  useEffect(() => () => { if (errorTimer.current) clearTimeout(errorTimer.current); }, []);
  const toast = useToast();
  const notify = useCallback((message: string) => {
    if (options?.onNotify) options.onNotify(message);
    else toast.notify(message);
  }, [options?.onNotify, toast.notify]);
  const nav = useNavigation();
  const model = useModelSettings(setError, notify);
  const proj = useProjectsState({ setBusy, setError, notify });
  const project = proj.projects.find(item => item.id === proj.selected);
  const consentScope = consentScopeKey(model.activeModelProfileId, model.modelConfig);
  const diagnosis = useDiagnosisRun({
    selected: proj.selected, project, engine: model.engine, mode: model.mode, consentScope,
    setSelected: proj.setSelected, setEngine: model.syncEngine, setMode: model.setMode, setError,
  });
  const runningSessions = diagnosis.sessions.filter(item => item.status === 'running');
  /** 任一会话运行中（含后台运行、未在当前视图的会话）都视为项目忙，用于禁用环境/仓库/资源写操作。 */
  const anyRunActive = diagnosis.run?.status === 'running' || runningSessions.length > 0;

  const activeEnvironment = diagnosis.run?.environment ?? diagnosis.environment;
  const environmentResources = (project?.resources ?? []).filter(resource => (resource.environment ?? DEFAULT_ENVIRONMENT) === activeEnvironment && resource.enabled !== false);
  const activeMode: RunMode = diagnosis.run ? (diagnosis.run.mode ?? 'incident') : model.mode;
  const projectSessions = diagnosis.sessions.filter(item => item.projectId === proj.selected);
  const sessionPageCount = Math.max(1, Math.ceil(projectSessions.length / SESSION_PAGE_SIZE));
  const currentSessionPage = Math.min(diagnosis.sessionPage, sessionPageCount);
  const sessionItems = projectSessions.slice((currentSessionPage - 1) * SESSION_PAGE_SIZE, currentSessionPage * SESSION_PAGE_SIZE);

  async function removeProject(projectId: string) {
    setBusy(true);
    try {
      await request(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
      if (proj.selected === projectId) { proj.setSelected(''); diagnosis.clearRun(); }
      await Promise.all([proj.refresh(), diagnosis.refreshSessions()]);
      notify(i18next.t('ops.toast.projectRemoved'));
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }

  async function removeSessionWithNotice(id: string) {
    await diagnosis.removeSession(id);
    notify(i18next.t('ops.toast.sessionRemoved'));
  }

  function jumpToRunningSession(id: string) {
    nav.setShowModelSettings(false);
    nav.setSection('diagnosis');
    void diagnosis.openConversation(id);
  }

  async function onImportApplied(mode: 'merge' | 'replace') {
    if (mode === 'replace') diagnosis.newConversation();
    await Promise.all([proj.refresh(), diagnosis.refreshSessions()]);
  }

  return {
    refresh: proj.refresh, setBusy, setError, onImportApplied,
    projects: proj.projects, selected: proj.selected, setSelected: proj.setSelected,
    path: proj.path, setPath: proj.setPath, name: proj.name, setName: proj.setName,
    description: proj.description, setDescription: proj.setDescription,
    projectName: proj.projectName, setProjectName: proj.setProjectName, targetProject: proj.targetProject, setTargetProject: proj.setTargetProject,
    repoEditor: proj.repoEditor, setRepoEditor: proj.setRepoEditor,
    updateProjectKnowledge: proj.updateProjectKnowledge,
    saveProjectSkill: proj.saveProjectSkill, deleteProjectSkill: proj.deleteProjectSkill,
    symptom: diagnosis.symptom, setSymptom: diagnosis.setSymptom, modelConsent: diagnosis.modelConsent, setModelConsent: diagnosis.setModelConsent,
    events: diagnosis.events, setEvents: diagnosis.setEvents, run: diagnosis.run, setRun: diagnosis.setRun,
    busy: busy || anyRunActive, error, clearError, notice: toast.notice, notify, clearNotice: toast.clearNotice,
    runningSessions, jumpToRunningSession,
    followup: diagnosis.followup, setFollowup: diagnosis.setFollowup,
    sessions: diagnosis.sessions, showModelSettings: nav.showModelSettings, setShowModelSettings: nav.setShowModelSettings,
    section: nav.section, setSection: nav.setSection, modelConfig: model.modelConfig,
    modelProfiles: model.modelProfiles, activeModelProfileId: model.activeModelProfileId,
    modelDraft: model.modelDraft, setModelDraft: model.setModelDraft, editingProfileId: model.editingProfileId, modelFormOpen: model.modelFormOpen,
    startNewModelProfile: model.startNewModelProfile, editModelProfile: model.editModelProfile, cancelModelEdit: model.cancelModelEdit,
    activateModelProfile: model.activateModelProfile, deleteModelProfile: model.deleteModelProfile,
    engineDefault: model.engineDefault, engine: model.engine, setEngine: model.setEngine, mode: model.mode, setMode: model.setMode,
    environment: diagnosis.environment, setEnvironment: diagnosis.setEnvironment, projectEnvironments: diagnosis.projectEnvironments, activeEnvironment, environmentResources,
    modelApiKey: model.modelApiKey, setModelApiKey: model.setModelApiKey, modelBusy: model.modelBusy, modelMessage: model.modelMessage,
    setModelMessage: model.setModelMessage, sessionPage: diagnosis.sessionPage, setSessionPage: diagnosis.setSessionPage,
    project, activeMode,
    projectSessions, sessionPageCount, currentSessionPage, sessionItems,
    addRepository: proj.addRepository, applyRepositoryDirectorySelected: proj.applyRepositoryDirectorySelected, startDiagnosis: diagnosis.startDiagnosis,
    openRepositoryManagement: nav.openRepositoryManagement, removeResource: proj.removeResource, removeProject,
    duplicatingResource: proj.duplicatingResource, setDuplicatingResource: proj.setDuplicatingResource, duplicateResource: proj.duplicateResource,
    removeRepository: proj.removeRepository, updateRepository: proj.updateRepository, toggleRepository: proj.toggleRepository, toggleResource: proj.toggleResource, cancel: diagnosis.cancel,
    sendFollowup: diagnosis.sendFollowup, retryTurn: diagnosis.retryTurn, openConversation: diagnosis.openConversation, newConversation: diagnosis.newConversation,
    starting: diagnosis.starting, submitting: diagnosis.submitting,
    removeSession: removeSessionWithNotice, saveModelProfile: model.saveModelProfile, testModelConfig: model.testModelConfig, refreshModelSettings: model.refreshModelSettings, exportMarkdown: diagnosis.exportMarkdown, fetchMarkdownReport: diagnosis.fetchMarkdownReport,
  };
}

export type OpsState = ReturnType<typeof useOpsApp>;
