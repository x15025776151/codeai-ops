import { useEffect, useState } from 'react';
import {
  DEFAULT_ENVIRONMENT,
  projectEnvironmentNames,
  runEnvironments,
  runInput,
  type AgentEngineId,
  type DiagnosticEvent,
  type Project,
  type Run,
  type RunMode,
  type RunSummary,
} from '../shared/contracts.js';
import type { PublicModelConfig } from '../shared/modelConfig.js';
import { authHeaders, requireReauth } from './auth.js';
import { useResourceForm } from './useResourceForm.js';

export const SESSION_PAGE_SIZE = 5;

export type RepositoryScan = {
  commit: string;
  stacks: string[];
  candidates: string[];
  services: string[];
  suggestions: Array<{ kind: 'mysql' | 'postgresql' | 'redis'; name: string; host: string; port: number }>;
};

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...authHeaders(), ...init?.headers } });
  if (response.status === 401) { requireReauth(); throw new Error('访问令牌无效或已失效，请重新输入'); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
  return response.status === 204 ? undefined as T : (await response.json()).data as T;
}

/**
 * 诊断台的全部状态与动作。逻辑自改造前的 main.tsx 原样搬运，
 * 仅把渲染层让给 App 与各 section 组件。
 */
export function useOpsApp() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState('');
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [productionCommit, setProductionCommit] = useState('');
  const [projectName, setProjectName] = useState('');
  const [targetProject, setTargetProject] = useState('');
  const [repoEditor, setRepoEditor] = useState<{ projectId: string; repoId: string; description: string; productionCommit: string }>();
  const [symptom, setSymptom] = useState('');
  const [modelConsent, setModelConsent] = useState(false);
  const [events, setEvents] = useState<DiagnosticEvent[]>([]);
  const [run, setRun] = useState<Run>();
  const [scans, setScans] = useState<Record<string, RepositoryScan>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const form = useResourceForm({ projects, request, refresh, setBusy, setError });
  const [followup, setFollowup] = useState('');
  const [sessions, setSessions] = useState<RunSummary[]>([]);
  const [showModelSettings, setShowModelSettings] = useState(false);
  const [section, setSection] = useState<'diagnosis' | 'repositories' | 'environments' | 'transfer' | 'storage'>('diagnosis');
  const [modelConfig, setModelConfig] = useState<PublicModelConfig>({ provider: '', baseUrl: 'https://api.anthropic.com', model: '', keyConfigured: false, source: 'missing' });
  const [engineDefault, setEngineDefault] = useState<AgentEngineId>('codeai');
  const [engine, setEngine] = useState<AgentEngineId>('codeai');
  const [mode, setMode] = useState<RunMode>('incident');
  const [selectedEnvironments, setSelectedEnvironments] = useState<string[]>([]);
  const [modelApiKey, setModelApiKey] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelMessage, setModelMessage] = useState('');
  const [sessionPage, setSessionPage] = useState(1);
  const project = projects.find(item => item.id === selected);
  const projectEnvironments = project ? projectEnvironmentNames(project) : [DEFAULT_ENVIRONMENT];
  const enabledEnvironments = projectEnvironments.filter(group => !(project?.disabledEnvironments ?? []).includes(group));
  const enabledEnvironmentsKey = JSON.stringify(enabledEnvironments);
  const activeEnvironments = run ? runEnvironments(run) : selectedEnvironments;
  const environmentResources = (project?.resources ?? []).filter(resource => activeEnvironments.includes(resource.environment ?? DEFAULT_ENVIRONMENT));
  const activeMode: RunMode = run ? (run.mode ?? 'incident') : mode;
  const general = activeMode === 'general';
  const projectSessions = sessions.filter(item => item.projectId === selected);
  const sessionPageCount = Math.max(1, Math.ceil(projectSessions.length / SESSION_PAGE_SIZE));
  const currentSessionPage = Math.min(sessionPage, sessionPageCount);
  const sessionItems = projectSessions.slice((currentSessionPage - 1) * SESSION_PAGE_SIZE, currentSessionPage * SESSION_PAGE_SIZE);

  async function refresh() { setProjects(await request<Project[]>('/api/v1/projects')); }
  useEffect(() => { void refresh().catch(reason => setError(reason.message)); }, []);
  useEffect(() => { setSessionPage(1); }, [selected]);
  useEffect(() => {
    setSelectedEnvironments(previous => {
      const kept = previous.filter(group => enabledEnvironments.includes(group));
      if (kept.length) return kept.length === previous.length ? previous : kept;
      return enabledEnvironments;
    });
  }, [selected, enabledEnvironmentsKey]);
  useEffect(() => { void request<RunSummary[]>('/api/v1/runs').then(setSessions).catch(reason => setError(reason.message)); }, [run?.id, run?.status]);
  useEffect(() => { void request<PublicModelConfig>('/api/v1/model-config').then(setModelConfig).catch(reason => setError(reason.message)); }, []);
  useEffect(() => { void request<{ default: AgentEngineId }>('/api/v1/agent-engine').then(result => { setEngineDefault(result.default); setEngine(result.default); }).catch(reason => setError(reason.message)); }, []);
  useEffect(() => {
    if (!run || run.status !== 'running') return;
    const controller = new AbortController();
    let lastEvent = events.at(-1)?.seq ?? 0;
    const consume = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(`/api/v1/runs/${run.id}/events?after=${lastEvent}`, { headers: { Accept: 'text/event-stream', ...authHeaders() }, signal: controller.signal });
          if (response.status === 401) { requireReauth(); return; }
          if (!response.ok || !response.body) throw new Error('诊断事件连接失败');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let finished = false;
          while (!finished && !controller.signal.aborted) {
            const result = await reader.read();
            if (result.done) break;
            buffer += decoder.decode(result.value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() || '';
            for (const frame of frames) {
              const payload = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6);
              if (!payload) continue;
              const event = JSON.parse(payload) as DiagnosticEvent;
              lastEvent = event.seq;
              setEvents(previous => previous.some(entry => entry.seq === event.seq) ? previous : [...previous, event]);
              if (event.type === 'turn') setRun(previous => previous && !(previous.turns ?? []).some(turn => turn.id === event.turn.id) ? { ...previous, turns: [...(previous.turns ?? []), event.turn] } : previous);
              if (event.type === 'error') setError(event.message);
              if (event.type === 'state') {
                setRun(previous => previous ? { ...previous, status: event.status } : previous);
                if (event.status !== 'running') {
                  setBusy(false);
                }
                finished = event.status !== 'running';
              }
            }
          }
          if (finished) return;
        } catch (reason) {
          if (controller.signal.aborted) return;
          setError(String(reason));
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    };
    void consume();
    return () => controller.abort();
  }, [run?.id, run?.status]);
  async function addRepository(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const repository = { name, path, ...(description.trim() ? { description: description.trim() } : {}), ...(productionCommit.trim() ? { productionCommit: productionCommit.trim() } : {}) };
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
      const selected = await request<{ path: string } | undefined>('/api/v1/projects/pick-directory', { method: 'POST' });
      if (selected?.path) { setPath(selected.path); if (!name) setName(selected.path.split('/').filter(Boolean).at(-1) || '项目'); }
    } catch (reason) { setError(String(reason)); }
  }
  async function startDiagnosis(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(''); setEvents([]);
    try {
      const input = runInput.parse({ projectId: selected, symptom, modelConsent, engine, mode, environments: selectedEnvironments.filter(group => enabledEnvironments.includes(group)) });
      const created = await request<Run>('/api/v1/runs', { method: 'POST', body: JSON.stringify(input) });
      setRun(created); setSymptom(''); setModelConsent(false); setEvents(created.events); setFollowup('');
    } catch (reason) { setError(String(reason)); setBusy(false); }
  }
  function openRepositoryManagement() {
    setShowModelSettings(false);
    setSection('repositories');
  }
  async function inspectRepository(projectId: string, repoId: string) {
    try {
      const result = await request<RepositoryScan>(`/api/v1/projects/${projectId}/repositories/${repoId}/scan`, { method: 'POST' });
      if (!result) throw new Error('仓库扫描没有返回结果');
      setSelected(projectId);
      setScans(previous => ({ ...previous, [repoId]: result }));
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
  async function removeResource(projectId: string, resourceId: string) {
    try { await request(`/api/v1/projects/${projectId}/resources/${resourceId}`, { method: 'DELETE' }); await refresh(); }
    catch (reason) { setError(String(reason)); }
  }
  async function removeProject(projectId: string) {
    try {
      await request(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
      if (selected === projectId) { setSelected(''); setScans({}); setRun(undefined); setEvents([]); }
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  async function removeRepository(projectId: string, repoId: string) {
    try {
      await request(`/api/v1/projects/${projectId}/repositories/${repoId}`, { method: 'DELETE' });
      setScans(previous => { const next = { ...previous }; delete next[repoId]; return next; });
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  async function updateRepository(event: React.FormEvent) {
    event.preventDefault();
    if (!repoEditor) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${repoEditor.projectId}/repositories/${repoEditor.repoId}`, { method: 'PATCH', body: JSON.stringify({ description: repoEditor.description.trim(), productionCommit: repoEditor.productionCommit.trim() }) });
      await refresh(); setRepoEditor(undefined);
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  async function toggleRepository(projectId: string, repoId: string, enabled: boolean) {
    try {
      await request(`/api/v1/projects/${projectId}/repositories/${repoId}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  async function toggleEnvironment(projectId: string, name: string, enabled: boolean) {
    try {
      await request(`/api/v1/projects/${projectId}/environments`, { method: 'PATCH', body: JSON.stringify({ name, enabled }) });
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  function applySuggestion(projectId: string, suggestion: RepositoryScan['suggestions'][number]) {
    form.resetResourceForm();
    setSelected(projectId);
    form.setResourceKind(suggestion.kind); form.setResourceName(suggestion.name); form.setResourceHost(suggestion.host); form.setResourcePort(suggestion.port);
    form.setResourceValidation('suggestion-hint');
    form.setEnvironmentFormProject(projectId);
    setSection('environments');
  }
  async function cancel() { if (run) await request(`/api/v1/runs/${run.id}/cancel`, { method: 'POST' }); }
  async function sendFollowup(event: React.FormEvent) {
    event.preventDefault();
    if (!run || !followup.trim()) return;
    setBusy(true); setError('');
    try {
      const updated = await request<Run>(`/api/v1/runs/${run.id}/followups`, { method: 'POST', body: JSON.stringify({ message: followup }) });
      setRun(updated); setEvents(updated.events); setFollowup('');
    } catch (reason) { setError(String(reason)); setBusy(false); }
  }
  async function openConversation(id: string) {
    try {
      const saved = await request<Run>(`/api/v1/runs/${id}`);
      setSelected(saved.projectId);
      setEngine(saved.engine === 'codeai' ? 'codeai' : 'claude');
      setMode(saved.mode ?? 'incident');
      setSelectedEnvironments(runEnvironments(saved));
      setRun(saved); setEvents(saved.events); setFollowup(''); setError('');
      setBusy(saved.status === 'running');
    } catch (reason) { setError(String(reason)); }
  }
  function newConversation() {
    setRun(undefined); setEvents([]); setFollowup(''); setError('');
  }
  async function removeSession(id: string) {
    try {
      await request(`/api/v1/runs/${id}`, { method: 'DELETE' });
      setSessions(items => items.filter(item => item.id !== id));
      if (run?.id === id) newConversation();
    } catch (reason) { setError(String(reason)); }
  }
  async function saveModelConfig(event: React.FormEvent) {
    event.preventDefault(); setModelBusy(true); setModelMessage('saving');
    try {
      const saved = await request<PublicModelConfig>('/api/v1/model-config', { method: 'PUT', body: JSON.stringify({ provider: modelConfig.provider, baseUrl: modelConfig.baseUrl, model: modelConfig.model, ...(modelApiKey ? { apiKey: modelApiKey } : {}) }) });
      setModelConfig(saved); setModelApiKey(''); setModelMessage('saved');
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  async function testModelConfig() {
    setModelBusy(true); setModelMessage('testing');
    try {
      const result = await request<{ connected: boolean; detail: string }>('/api/v1/model-config/test', { method: 'POST', body: JSON.stringify({ provider: modelConfig.provider, baseUrl: modelConfig.baseUrl, model: modelConfig.model, ...(modelApiKey ? { apiKey: modelApiKey } : {}) }) });
      setModelMessage(result.detail);
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  async function exportMarkdown() {
    if (!run) return;
    try {
      const response = await fetch(`/api/v1/runs/${run.id}/export.md`, { headers: authHeaders() });
      if (response.status === 401) { requireReauth(); return; }
      if (!response.ok) throw new Error(`导出失败 (${response.status})`);
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `run-${run.id}.md`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }

  return {
    refresh,
    projects, selected, setSelected,
    path, setPath, name, setName,
    description, setDescription,
    productionCommit, setProductionCommit,
    projectName, setProjectName, targetProject, setTargetProject,
    repoEditor, setRepoEditor,
    symptom, setSymptom, modelConsent, setModelConsent,
    events, setEvents, run, setRun, scans, setScans, busy, error,
    ...form, followup, setFollowup,
    sessions, showModelSettings, setShowModelSettings,
    section, setSection, modelConfig, setModelConfig,
    engineDefault, engine, setEngine, mode, setMode,
    selectedEnvironments, setSelectedEnvironments, projectEnvironments, enabledEnvironments, activeEnvironments, environmentResources,
    modelApiKey, setModelApiKey, modelBusy, modelMessage,
    setModelMessage, sessionPage, setSessionPage,
    project, activeMode, general,
    projectSessions, sessionPageCount, currentSessionPage, sessionItems,
    addRepository, pickRepositoryDirectory, startDiagnosis,
    openRepositoryManagement, inspectRepository, removeResource, removeProject,
    removeRepository, updateRepository, toggleRepository, toggleEnvironment, applySuggestion, cancel,
    sendFollowup, openConversation, newConversation,
    removeSession, saveModelConfig, testModelConfig, exportMarkdown,
  };
}

export type OpsState = ReturnType<typeof useOpsApp>;
