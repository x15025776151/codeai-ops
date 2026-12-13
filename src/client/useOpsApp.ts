import { useEffect, useState } from 'react';
import {
  runInput,
  type AgentEngineId,
  type DiagnosticEvent,
  type Project,
  type Report,
  type Resource,
  type Run,
  type RunMode,
} from '../shared/contracts.js';
import type { PublicModelConfig } from '../shared/modelConfig.js';
import type { RuntimeProviderId } from '../shared/runtime.js';

export const SESSION_PAGE_SIZE = 5;

export type RepositoryScan = {
  commit: string;
  stacks: string[];
  candidates: string[];
  services: string[];
  suggestions: Array<{ kind: 'mysql' | 'postgresql' | 'redis'; name: string; host: string; port: number }>;
};

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers } });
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
  const [productionCommit, setProductionCommit] = useState('');
  const [commitEditor, setCommitEditor] = useState<{ id: string; value: string }>();
  const [symptom, setSymptom] = useState('');
  const [modelConsent, setModelConsent] = useState(false);
  const [events, setEvents] = useState<DiagnosticEvent[]>([]);
  const [report, setReport] = useState<Report>();
  const [run, setRun] = useState<Run>();
  const [scan, setScan] = useState<RepositoryScan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resourceKind, setResourceKind] = useState<'ssh' | 'mysql' | 'postgresql' | 'redis' | 'runtime'>('ssh');
  const [resourceProvider, setResourceProvider] = useState<RuntimeProviderId>('go-pprof');
  const [resourceScheme, setResourceScheme] = useState<'http' | 'https'>('http');
  const [resourceBasePath, setResourceBasePath] = useState('/debug/pprof');
  const [resourceAuth, setResourceAuth] = useState<'none' | 'basic' | 'bearer'>('none');
  const [resourceName, setResourceName] = useState('');
  const [resourceHost, setResourceHost] = useState('');
  const [resourcePort, setResourcePort] = useState(22);
  const [resourceUser, setResourceUser] = useState('');
  const [resourceSecret, setResourceSecret] = useState('');
  const [fingerprint, setFingerprint] = useState('');
  const [logs, setLogs] = useState('');
  const [units, setUnits] = useState('');
  const [via, setVia] = useState('');
  const [database, setDatabase] = useState('');
  const [resourceDb, setResourceDb] = useState(0);
  const [resourceValidation, setResourceValidation] = useState('');
  const [environmentFormProject, setEnvironmentFormProject] = useState('');
  const [editingResource, setEditingResource] = useState<Resource>();
  const [followup, setFollowup] = useState('');
  const [sessions, setSessions] = useState<Run[]>([]);
  const [showModelSettings, setShowModelSettings] = useState(false);
  const [section, setSection] = useState<'diagnosis' | 'repositories' | 'environments'>('diagnosis');
  const [modelConfig, setModelConfig] = useState<PublicModelConfig>({ provider: '', baseUrl: 'https://api.anthropic.com', model: '', keyConfigured: false, source: 'missing' });
  const [engineDefault, setEngineDefault] = useState<AgentEngineId>('claude');
  const [engine, setEngine] = useState<AgentEngineId>('claude');
  const [mode, setMode] = useState<RunMode>('incident');
  const [modelApiKey, setModelApiKey] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelMessage, setModelMessage] = useState('');
  const [sessionPage, setSessionPage] = useState(1);
  const project = projects.find(item => item.id === selected);
  const activeMode: RunMode = run ? (run.mode ?? 'incident') : mode;
  const general = activeMode === 'general';
  const projectSessions = sessions.filter(item => item.projectId === selected);
  const sessionPageCount = Math.max(1, Math.ceil(projectSessions.length / SESSION_PAGE_SIZE));
  const currentSessionPage = Math.min(sessionPage, sessionPageCount);
  const sessionItems = projectSessions.slice((currentSessionPage - 1) * SESSION_PAGE_SIZE, currentSessionPage * SESSION_PAGE_SIZE);

  async function refresh() { setProjects(await request<Project[]>('/api/v1/projects')); }
  useEffect(() => { void refresh().catch(reason => setError(reason.message)); }, []);
  useEffect(() => { setSessionPage(1); }, [selected]);
  useEffect(() => { void request<Run[]>('/api/v1/runs').then(setSessions).catch(reason => setError(reason.message)); }, [run?.id, run?.status]);
  useEffect(() => { void request<PublicModelConfig>('/api/v1/model-config').then(setModelConfig).catch(reason => setError(reason.message)); }, []);
  useEffect(() => { void request<{ default: AgentEngineId }>('/api/v1/agent-engine').then(result => { setEngineDefault(result.default); setEngine(result.default); }).catch(reason => setError(reason.message)); }, []);
  useEffect(() => {
    if (!run || run.status !== 'running') return;
    const controller = new AbortController();
    let lastEvent = events.at(-1)?.seq ?? 0;
    const consume = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(`/api/v1/runs/${run.id}/events?after=${lastEvent}`, { headers: { Accept: 'text/event-stream' }, signal: controller.signal });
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
              if (event.type === 'report') setReport(event.report);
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
  async function addProject(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { const created = await request<Project>('/api/v1/projects', { method: 'POST', body: JSON.stringify({ name, path, ...(productionCommit.trim() ? { productionCommit: productionCommit.trim() } : {}) }) }); await refresh(); setSelected(created.id); setName(''); setPath(''); setProductionCommit(''); }
    catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  async function pickRepositoryDirectory() {
    try {
      const selected = await request<{ path: string } | undefined>('/api/v1/projects/pick-directory', { method: 'POST' });
      if (selected?.path) { setPath(selected.path); if (!name) setName(selected.path.split('/').filter(Boolean).at(-1) || '项目'); }
    } catch (reason) { setError(String(reason)); }
  }
  async function startDiagnosis(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(''); setEvents([]); setReport(undefined);
    try {
      const input = runInput.parse({ projectId: selected, symptom, modelConsent, engine, mode });
      const created = await request<Run>('/api/v1/runs', { method: 'POST', body: JSON.stringify(input) });
      setRun(created); setSymptom(''); setModelConsent(false); setReport(undefined); setEvents(created.events); setFollowup('');
    } catch (reason) { setError(String(reason)); setBusy(false); }
  }
  function openRepositoryManagement() {
    setShowModelSettings(false);
    setSection('repositories');
  }
  async function inspectProject(projectId: string) {
    try {
      const result = await request<RepositoryScan>(`/api/v1/projects/${projectId}/scan`, { method: 'POST' });
      if (!result) throw new Error('仓库扫描没有返回结果');
      setSelected(projectId);
      setScan(result);
      if (result?.suggestions.length) {
        const suggestion = result.suggestions.find(item => item.kind === resourceKind) ?? result.suggestions[0];
        setResourceKind(suggestion.kind);
        setResourceName(suggestion.name);
        setResourceHost(suggestion.host);
        setResourcePort(suggestion.port);
        setResourceValidation('scan-hint');
      }
    }
    catch (reason) { setError(String(reason)); }
  }
  async function addResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject) return;
    setBusy(true); setError('');
    try {
      const base = { kind: resourceKind, name: resourceName, host: resourceHost, port: resourcePort, username: resourceUser };
      const config = resourceKind === 'ssh'
        ? { ...base, fingerprint, logs: logs.split('\n').map(item => item.trim()).filter(Boolean), units: units.split(',').map(item => item.trim()).filter(Boolean) }
        : resourceKind === 'runtime' ? { ...base, username: resourceUser.trim() || undefined, provider: resourceProvider, scheme: resourceScheme, basePath: resourceBasePath, auth: resourceAuth, ...(via ? { via } : {}) }
        : resourceKind === 'redis' ? { ...base, username: resourceUser.trim() || undefined, db: resourceDb, ...(via ? { via } : {}) }
        : { ...base, ...(via ? { via } : {}), database };
      setResourceValidation('validating');
      await request(`/api/v1/projects/${targetProject.id}/resources`, { method: 'POST', body: JSON.stringify({ config, ...(resourceSecret ? { secret: resourceSecret } : {}) }) });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) { setError(String(reason)); setResourceValidation(String(reason)); } finally { setBusy(false); }
  }
  function resetResourceForm() {
    setResourceKind('ssh'); setResourcePort(22); setEditingResource(undefined); setResourceName(''); setResourceHost(''); setResourceUser(''); setResourceSecret(''); setFingerprint(''); setLogs(''); setUnits(''); setVia(''); setDatabase(''); setResourceDb(0); setResourceValidation('');
    setResourceProvider('go-pprof'); setResourceScheme('http'); setResourceBasePath('/debug/pprof'); setResourceAuth('none');
  }
  function editResource(resource: Resource) {
    resetResourceForm();
    setEditingResource(resource);
    setResourceKind(resource.kind); setResourceName(resource.name); setResourceHost(resource.host); setResourcePort(resource.port); setResourceUser(resource.username ?? '');
    setVia(resource.kind === 'ssh' ? '' : resource.via ?? '');
    if (resource.kind === 'ssh') { setFingerprint(resource.fingerprint); setLogs(resource.logs.join('\n')); setUnits(resource.units.join(', ')); }
    if (resource.kind === 'mysql' || resource.kind === 'postgresql') setDatabase(resource.database);
    if (resource.kind === 'redis') setResourceDb(resource.db ?? 0);
    if (resource.kind === 'runtime') { setResourceProvider(resource.provider); setResourceScheme(resource.scheme); setResourceBasePath(resource.basePath); setResourceAuth(resource.auth); }
    setResourceSecret(''); setResourceValidation('');
  }
  async function updateResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject || !editingResource) return;
    setBusy(true); setResourceValidation('validating-edit'); setError('');
    try {
      const base = { kind: resourceKind, name: resourceName, host: resourceHost, port: resourcePort, username: resourceUser };
      const config = resourceKind === 'ssh'
        ? { ...base, fingerprint, logs: logs.split('\n').map(item => item.trim()).filter(Boolean), units: units.split(',').map(item => item.trim()).filter(Boolean) }
        : resourceKind === 'runtime' ? { ...base, username: resourceUser.trim() || undefined, provider: resourceProvider, scheme: resourceScheme, basePath: resourceBasePath, auth: resourceAuth, ...(via ? { via } : {}) }
        : resourceKind === 'redis' ? { ...base, username: resourceUser.trim() || undefined, db: resourceDb, ...(via ? { via } : {}) }
        : { ...base, ...(via ? { via } : {}), database };
      await request(`/api/v1/projects/${targetProject.id}/resources/${editingResource.id}`, { method: 'PUT', body: JSON.stringify({ config, ...(resourceSecret ? { secret: resourceSecret } : {}) }) });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) { setError(String(reason)); setResourceValidation(String(reason)); }
    finally { setBusy(false); }
  }
  async function fetchSshFingerprint() {
    setResourceValidation('fingerprint-progress');
    try {
      const result = await request<{ fingerprint: string }>('/api/v1/ssh/fingerprint', { method: 'POST', body: JSON.stringify({ host: resourceHost, port: resourcePort }) });
      setFingerprint(result.fingerprint);
      setResourceValidation('fingerprint-done');
    } catch (reason) {
      setResourceValidation(String(reason));
    }
  }
  async function removeResource(projectId: string, resourceId: string) {
    try { await request(`/api/v1/projects/${projectId}/resources/${resourceId}`, { method: 'DELETE' }); await refresh(); }
    catch (reason) { setError(String(reason)); }
  }
  async function removeProject(projectId: string) {
    try {
      await request(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
      if (selected === projectId) { setSelected(''); setScan(undefined); setRun(undefined); setEvents([]); setReport(undefined); }
      await refresh();
    } catch (reason) { setError(String(reason)); }
  }
  async function updateProjectCommit(event: React.FormEvent) {
    event.preventDefault();
    if (!commitEditor) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/projects/${commitEditor.id}`, { method: 'PATCH', body: JSON.stringify({ productionCommit: commitEditor.value.trim() }) });
      await refresh(); setCommitEditor(undefined);
    } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }
  function applySuggestion(projectId: string, suggestion: RepositoryScan['suggestions'][number]) {
    resetResourceForm();
    setSelected(projectId);
    setResourceKind(suggestion.kind); setResourceName(suggestion.name); setResourceHost(suggestion.host); setResourcePort(suggestion.port);
    setResourceValidation('suggestion-hint');
    setEnvironmentFormProject(projectId);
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
      setRun(saved); setEvents(saved.events); setFollowup(''); setError('');
      const lastReport = [...saved.events].reverse().find(event => event.type === 'report');
      setReport(lastReport?.type === 'report' ? lastReport.report : undefined);
      setBusy(saved.status === 'running');
    } catch (reason) { setError(String(reason)); }
  }
  function newConversation() {
    setRun(undefined); setEvents([]); setReport(undefined); setFollowup(''); setError('');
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

  return {
    projects, selected, setSelected,
    path, setPath, name, setName,
    productionCommit, setProductionCommit,
    commitEditor, setCommitEditor,
    symptom, setSymptom, modelConsent, setModelConsent,
    events, setEvents, report, setReport, run, setRun, scan, setScan, busy, error,
    resourceKind, setResourceKind,
    resourceProvider, setResourceProvider,
    resourceScheme, setResourceScheme,
    resourceBasePath, setResourceBasePath,
    resourceAuth, setResourceAuth,
    resourceName, setResourceName,
    resourceHost, setResourceHost,
    resourcePort, setResourcePort,
    resourceUser, setResourceUser,
    resourceSecret, setResourceSecret,
    fingerprint, setFingerprint,
    logs, setLogs, units, setUnits, via, setVia,
    database, setDatabase, resourceDb, setResourceDb,
    resourceValidation, setResourceValidation,
    environmentFormProject, setEnvironmentFormProject,
    editingResource, followup, setFollowup,
    sessions, showModelSettings, setShowModelSettings,
    section, setSection, modelConfig, setModelConfig,
    engineDefault, engine, setEngine, mode, setMode,
    modelApiKey, setModelApiKey, modelBusy, modelMessage,
    setModelMessage, sessionPage, setSessionPage,
    project, activeMode, general,
    projectSessions, sessionPageCount, currentSessionPage, sessionItems,
    addProject, pickRepositoryDirectory, startDiagnosis,
    openRepositoryManagement, inspectProject, addResource,
    resetResourceForm, editResource, updateResource,
    fetchSshFingerprint, removeResource, removeProject,
    updateProjectCommit, applySuggestion, cancel,
    sendFollowup, openConversation, newConversation,
    removeSession, saveModelConfig, testModelConfig,
  };
}

export type OpsState = ReturnType<typeof useOpsApp>;
