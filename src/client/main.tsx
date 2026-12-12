import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { runInput, RUN_MODES, type AgentEngineId, type DiagnosticEvent, type Project, type Report, type Resource, type Run, type RunMode } from '../shared/contracts.js';
import type { PublicModelConfig } from '../shared/modelConfig.js';
import { RUNTIME_PROVIDERS, type RuntimeProviderId } from '../shared/runtime.js';
import './style.css';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers } });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
  return response.status === 204 ? undefined as T : (await response.json()).data as T;
}
const TRACE_PAGE_SIZE = 10;
const SESSION_PAGE_SIZE = 5;
const MODE_LABELS: Record<RunMode, string> = { incident: '故障诊断', general: '通用分析' };
type TraceEvent = Extract<DiagnosticEvent, { type: 'evidence' | 'text' | 'tool_error' }>;
function Pager({ page, pageCount, total, onChange }: { page: number; pageCount: number; total: number; onChange: (page: number) => void }) {
  if (pageCount <= 1) return null;
  return <div className="pager"><button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)}>上一页</button><span>第 {page} / {pageCount} 页 · 共 {total} 条</span><button type="button" disabled={page >= pageCount} onClick={() => onChange(page + 1)}>下一页</button></div>;
}
function App() {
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
  const [scan, setScan] = useState<{ commit: string; stacks: string[]; candidates: string[]; services: string[]; suggestions: Array<{ kind: 'mysql' | 'postgresql' | 'redis'; name: string; host: string; port: number }> }>();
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
  const [tracePage, setTracePage] = useState(1);
  const [traceFollow, setTraceFollow] = useState(true);
  const [sessionPage, setSessionPage] = useState(1);
  const project = projects.find(item => item.id === selected);
  const activeMode: RunMode = run ? (run.mode ?? 'incident') : mode;
  const general = activeMode === 'general';
  const trace = events.filter((event): event is TraceEvent => event.type === 'evidence' || event.type === 'text' || event.type === 'tool_error');
  const tracePageCount = Math.max(1, Math.ceil(trace.length / TRACE_PAGE_SIZE));
  const currentTracePage = traceFollow ? tracePageCount : Math.min(tracePage, tracePageCount);
  const traceItems = trace.slice((currentTracePage - 1) * TRACE_PAGE_SIZE, currentTracePage * TRACE_PAGE_SIZE);
  const projectSessions = sessions.filter(item => item.projectId === selected);
  const sessionPageCount = Math.max(1, Math.ceil(projectSessions.length / SESSION_PAGE_SIZE));
  const currentSessionPage = Math.min(sessionPage, sessionPageCount);
  const sessionItems = projectSessions.slice((currentSessionPage - 1) * SESSION_PAGE_SIZE, currentSessionPage * SESSION_PAGE_SIZE);
  async function refresh() { setProjects(await request<Project[]>('/api/v1/projects')); }
  useEffect(() => { void refresh().catch(reason => setError(reason.message)); }, []);
  useEffect(() => { setTracePage(1); setTraceFollow(true); }, [run?.id]);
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
  async function inspectRepo() {
    await inspectProject(selected);
  }
  async function inspectProject(projectId: string) {
    try {
      const result = await request<typeof scan>(`/api/v1/projects/${projectId}/scan`, { method: 'POST' });
      if (!result) throw new Error('仓库扫描没有返回结果');
      setSelected(projectId);
      setScan(result);
      if (result?.suggestions.length) {
        const suggestion = result.suggestions.find(item => item.kind === resourceKind) ?? result.suggestions[0];
        setResourceKind(suggestion.kind);
        setResourceName(suggestion.name);
        setResourceHost(suggestion.host);
        setResourcePort(suggestion.port);
        setResourceValidation('已从仓库部署配置识别服务名和默认端口。请补充连接凭据并验证后保存。');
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
      setResourceValidation('正在验证连接…');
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
    setBusy(true); setResourceValidation('正在验证修改后的连接…'); setError('');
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
    setResourceValidation('正在读取 SSH 主机公钥指纹…');
    try {
      const result = await request<{ fingerprint: string }>('/api/v1/ssh/fingerprint', { method: 'POST', body: JSON.stringify({ host: resourceHost, port: resourcePort }) });
      setFingerprint(result.fingerprint);
      setResourceValidation('已读取指纹。保存前请与主机管理员提供的可信指纹核对。');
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
  function applySuggestion(projectId: string, suggestion: NonNullable<typeof scan>['suggestions'][number]) {
    resetResourceForm();
    setSelected(projectId);
    setResourceKind(suggestion.kind); setResourceName(suggestion.name); setResourceHost(suggestion.host); setResourcePort(suggestion.port);
    setResourceValidation('已填入仓库扫描识别到的服务名和默认端口。请补充环境地址与凭据后验证。');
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
    event.preventDefault(); setModelBusy(true); setModelMessage('正在保存…');
    try {
      const saved = await request<PublicModelConfig>('/api/v1/model-config', { method: 'PUT', body: JSON.stringify({ provider: modelConfig.provider, baseUrl: modelConfig.baseUrl, model: modelConfig.model, ...(modelApiKey ? { apiKey: modelApiKey } : {}) }) });
      setModelConfig(saved); setModelApiKey(''); setModelMessage('模型配置已安全保存');
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  async function testModelConfig() {
    setModelBusy(true); setModelMessage('正在发送最小测试请求…');
    try {
      const result = await request<{ connected: boolean; detail: string }>('/api/v1/model-config/test', { method: 'POST', body: JSON.stringify({ provider: modelConfig.provider, baseUrl: modelConfig.baseUrl, model: modelConfig.model, ...(modelApiKey ? { apiKey: modelApiKey } : {}) }) });
      setModelMessage(result.detail);
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  return <main className="shell">
    <aside className="rail"><div className="brand"><span className="brand-mark">OD</span><span>OPS<br/>DESK</span></div><button className={`rail-item${!showModelSettings && section === 'diagnosis' ? ' active' : ''}`} onClick={() => { setShowModelSettings(false); setSection('diagnosis'); }}><i>⌁</i><span>分析与诊断</span></button><button className={`rail-item${!showModelSettings && section === 'repositories' ? ' active' : ''}`} onClick={() => { setShowModelSettings(false); setSection('repositories'); }}><i>⌘</i><span>仓库管理</span></button><button className={`rail-item${!showModelSettings && section === 'environments' ? ' active' : ''}`} onClick={() => { setShowModelSettings(false); setSection('environments'); }}><i>◉</i><span>环境管理</span></button><button className={`rail-item${showModelSettings ? ' active' : ''}`} onClick={() => setShowModelSettings(true)}><i>⚙</i><span>模型设置</span></button><div className="rail-foot">LOCAL<br/>AGENT</div></aside>
    <section className="workspace">
      <header className="topbar"><div><span className="eyebrow">{showModelSettings || section !== 'diagnosis' ? 'OPS DESK / LOCAL' : general ? 'CODE + LIVE ANALYSIS / LOCAL' : 'INCIDENT RESPONSE / LOCAL'}</span><h1>{showModelSettings ? '模型设置' : section === 'repositories' ? '仓库管理' : section === 'environments' ? '环境管理' : general ? '通用分析台' : '运维诊断台'}</h1></div><div className="engine"><span className="pulse"/>{modelConfig.provider || '模型未配置'} <span className="tag">{modelConfig.model || '设置模型'}</span></div></header>
      {error && <div className="error" role="alert">{error}</div>}
      {showModelSettings ? <section className="model-settings"><div className="section-title"><div><span className="eyebrow">MODEL PROVIDER</span><h2>诊断模型配置</h2></div><span className={`model-source ${modelConfig.keyConfigured ? 'configured' : ''}`}>{modelConfig.source === 'prototype' ? '独立配置' : modelConfig.source === 'claude-settings' ? 'Claude 配置' : '未配置'}</span></div><p className="settings-intro">配置独立诊断模型。兼容 Anthropic Messages API 的服务商均可使用。API Key 保存在本机系统密钥库，测试连接只发送一条最小请求。</p><form className="model-form" onSubmit={saveModelConfig}><label>服务商名称<input value={modelConfig.provider} onChange={event => setModelConfig({ ...modelConfig, provider: event.target.value })} placeholder="例如 Anthropic、DeepSeek、模型网关" required/></label><label>Base URL<input type="url" value={modelConfig.baseUrl} onChange={event => setModelConfig({ ...modelConfig, baseUrl: event.target.value })} placeholder="https://api.anthropic.com" required/><small>填写服务商 API 根地址，系统会请求 /v1/messages</small></label><label>模型名称<input value={modelConfig.model} onChange={event => setModelConfig({ ...modelConfig, model: event.target.value })} placeholder="例如 claude-sonnet-4-5" required/></label><label>API Key<input type="password" value={modelApiKey} onChange={event => setModelApiKey(event.target.value)} placeholder={modelConfig.keyConfigured ? '已保存。留空则保留当前密钥' : '粘贴 API Key'} autoComplete="new-password" required={!modelConfig.keyConfigured}/></label><div className="model-actions"><button type="button" className="secondary-action" disabled={modelBusy} onClick={() => void testModelConfig()}>测试连接</button><button disabled={modelBusy}>{modelBusy ? '处理中…' : '保存模型配置'}</button></div>{modelMessage && <div className="model-message">{modelMessage}</div>}</form><div className="settings-note"><b>兼容性</b><p>诊断台可在每次新建诊断时选择 Claude Agent SDK 或 CodeAI 引擎，两者共用这里的模型配置。OpenAI Chat Completions 专用地址暂不兼容。更换模型后，新诊断立即使用新配置。</p></div></section> : section === 'repositories' ? <section className="management-page"><div className="section-title"><div><span className="eyebrow">REPOSITORY MANAGEMENT</span><h2>仓库管理</h2></div></div><p className="settings-intro">添加需要诊断的 Git 仓库。添加后请显式触发扫描，查看代码结构和部署线索。</p><form className="add-project repository-create" onSubmit={addProject}><label>仓库名称<input placeholder="项目名称" value={name} onChange={event => setName(event.target.value)} required/></label><label>仓库目录<div className="path-picker"><input placeholder="选择 Git 仓库目录" value={path} onChange={event => setPath(event.target.value)} required/><button type="button" className="secondary-action" onClick={() => void pickRepositoryDirectory()}>浏览…</button></div></label><label>生产 commit_id<input placeholder="线上运行的 Git commit（可选，7–40 位 SHA）" value={productionCommit} maxLength={40} pattern="[0-9a-fA-F]{7,40}" title="7–40 位十六进制 Git commit ID" onChange={event => setProductionCommit(event.target.value)}/></label><button disabled={busy}>{busy ? '正在添加…' : '添加仓库'}</button></form>{projects.map(item => <article className={`managed-project${item.id === selected ? ' selected' : ''}`} key={item.id}><div><b>{item.name}</b><p>{item.path}</p><p>生产 commit：{item.productionCommit ?? '未记录'}</p></div><div className="management-actions"><button onClick={() => { setSelected(item.id); setScan(undefined); }}>选择</button><button disabled={busy} onClick={() => void inspectProject(item.id)}>扫描仓库</button><button disabled={busy} onClick={() => setCommitEditor({ id: item.id, value: item.productionCommit ?? '' })}>生产版本</button><button className="danger-action" onClick={() => void removeProject(item.id)}>移除</button></div>{commitEditor?.id === item.id && <form className="commit-editor" onSubmit={updateProjectCommit}><input autoFocus placeholder="7–40 位十六进制 SHA，留空清除" value={commitEditor.value} maxLength={40} aria-label="生产 commit_id" onChange={event => setCommitEditor({ id: item.id, value: event.target.value })}/><button className="primary" disabled={busy}>保存</button><button type="button" disabled={busy} onClick={() => setCommitEditor(undefined)}>取消</button></form>}{item.id === selected && scan && <div className="managed-scan"><b>HEAD {scan.commit.slice(0, 8)}</b><span>{scan.stacks.join(' · ') || '未识别技术栈'}</span><span>部署线索 {scan.candidates.length} 项</span><span>服务候选 {scan.services.join(' · ') || '未发现'}</span>{scan.suggestions.map(suggestion => <button key={suggestion.kind} onClick={() => applySuggestion(item.id, suggestion)}>{suggestion.kind} · {suggestion.host}:{suggestion.port}</button>)}</div>}</article>)}</section> : section === 'environments' ? <section className="management-page"><div className="section-title"><div><span className="eyebrow">ENVIRONMENT MANAGEMENT</span><h2>环境管理</h2></div></div><p className="settings-intro">只有连接验证通过的主机、数据库、缓存和运行时诊断端点会进入诊断上下文。服务地址和凭据不会从仓库内容中推测。</p><div className="environment-projects">{projects.map(item => <article className="environment-project" key={item.id}><h3>{item.name}</h3><p>{item.path}</p>{item.resources.map(resource => <div className="resource-row" key={resource.id}><span className={`resource-icon ${resource.kind}`}>{resource.kind === 'runtime' ? 'RUNTIME' : resource.kind.toUpperCase()}</span><span><b>{resource.name}</b><small>{resource.host}:{resource.port} · 已连通验证</small></span><div className="resource-actions"><button type="button" className="edit-resource" disabled={busy} onClick={() => { setEnvironmentFormProject(item.id); editResource(resource); }}>编辑</button><button type="button" className="remove-resource" disabled={busy} title="删除资源" onClick={() => void removeResource(item.id, resource.id)}>×</button></div></div>)}{!item.resources.length && <div className="resource-empty">尚无已验证环境。扫描仓库后可预填服务类型、名称和端口，再补充账号信息完成验证。</div>}<button className="environment-add-toggle" type="button" disabled={busy} aria-expanded={environmentFormProject === item.id} onClick={() => { resetResourceForm(); setEnvironmentFormProject(environmentFormProject === item.id ? '' : item.id); }}><span>{environmentFormProject === item.id ? '收起资源表单' : '添加资源'}</span><span aria-hidden="true">{environmentFormProject === item.id ? '−' : '+'}</span></button>{environmentFormProject === item.id && <div className="inline-resource-form"><h4>{editingResource ? `编辑 ${editingResource.name}` : '添加资源'}</h4><form className="add-project resource-form" onSubmit={editingResource ? updateResource : addResource}><span className="eyebrow">{editingResource ? 'EDIT ENVIRONMENT · VERIFY BEFORE SAVE' : 'ADD AND VERIFY ENVIRONMENT'}</span><select aria-label="资源类型" disabled={!!editingResource} value={resourceKind} onChange={event => { const next = event.target.value as typeof resourceKind; setResourceKind(next); setResourcePort(next === 'mysql' ? 3306 : next === 'postgresql' ? 5432 : next === 'redis' ? 6379 : next === 'runtime' ? 6060 : 22); setVia(''); setResourceValidation(''); }}><option value="ssh">Linux 主机 · SSH</option><option value="mysql">MySQL</option><option value="postgresql">PostgreSQL</option><option value="redis">Redis</option><option value="runtime">运行时诊断 · Go pprof</option></select><input aria-label="资源名称" placeholder="资源名称" value={resourceName} onChange={event => setResourceName(event.target.value)} required/><input aria-label="主机名或 IP" placeholder="主机名 / IP" value={resourceHost} onChange={event => setResourceHost(event.target.value)} required/><div className="split-fields"><input aria-label="端口" type="number" min="1" max="65535" value={resourcePort} onChange={event => setResourcePort(Number(event.target.value))} required/><input aria-label="用户名" placeholder={resourceKind === 'redis' ? '用户名（ACL，可选）' : resourceKind === 'runtime' ? '用户名（Basic 认证时必填）' : '用户名'} value={resourceUser} onChange={event => setResourceUser(event.target.value)} required={resourceKind !== 'redis' && !(resourceKind === 'runtime' && resourceAuth !== 'basic')}/></div>{resourceKind === 'redis' && <><input aria-label="槽位（Redis db）" type="number" min="0" max="9999" value={resourceDb} onChange={event => setResourceDb(Number(event.target.value))} required/><small className="fingerprint-help">Redis 逻辑库编号（SELECT db），各库键空间隔离；默认 0。</small></>}{(resourceKind !== 'runtime' || resourceAuth !== 'none') && <input aria-label="连接凭据" autoComplete="new-password" type="password" placeholder={editingResource ? '留空以保留当前凭据' : resourceKind === 'runtime' ? 'Basic 密码 / Bearer Token' : '密码 / Redis ACL 密钥'} value={resourceSecret} onChange={event => setResourceSecret(event.target.value)} required={!editingResource}/>}{resourceKind === 'ssh' ? <><div className="fingerprint-field"><input placeholder="SHA256:…（需与管理员提供的值核对）" value={fingerprint} onChange={event => setFingerprint(event.target.value)} required/><button type="button" className="fingerprint-fetch" disabled={!resourceHost || busy} onClick={() => void fetchSshFingerprint()}>读取指纹</button></div><small className="fingerprint-help">用于验证 SSH 主机身份，避免连接到伪冒主机。读取后请与可信来源核对。</small><textarea placeholder="允许读取的日志路径，每行一个；支持目录和 * / ? 通配" value={logs} onChange={event => setLogs(event.target.value)}/><small className="fingerprint-help">精确文件如 /var/log/app.log；目录如 /var/log/app；通配如 /var/log/nginx/*.log。仅允许只读访问。</small><input placeholder="systemd unit，逗号分隔" value={units} onChange={event => setUnits(event.target.value)}/></> : <><label className="connection-mode">连接方式<select value={via ? `ssh:${via}` : 'direct'} onChange={event => setVia(event.target.value === 'direct' ? '' : event.target.value.slice(4))}><option value="direct">直连数据库 / Redis / 运行时</option>{item.resources.filter(resource => resource.kind === 'ssh').map(resource => <option key={resource.id} value={`ssh:${resource.id}`}>通过 SSH 跳板机 · {resource.name}</option>)}</select><small>{via ? '目标服务只需在所选 SSH 主机的网络中可达。' : '适用于诊断服务可直接访问的数据库、Redis 或运行时端点。'}</small></label>{resourceKind === 'runtime' && <><select aria-label="运行时框架" value={resourceProvider} onChange={event => setResourceProvider(event.target.value as RuntimeProviderId)}>{Object.entries(RUNTIME_PROVIDERS).map(([id, meta]) => <option key={id} value={id}>{meta.label}</option>)}</select><select aria-label="协议" value={resourceScheme} onChange={event => setResourceScheme(event.target.value as 'http' | 'https')}><option value="http">http</option><option value="https">https</option></select><input aria-label="诊断路径" placeholder="/debug/pprof" value={resourceBasePath} onChange={event => setResourceBasePath(event.target.value)} required/><select aria-label="认证方式" value={resourceAuth} onChange={event => setResourceAuth(event.target.value as 'none' | 'basic' | 'bearer')}><option value="none">无认证</option><option value="basic">Basic 认证</option><option value="bearer">Bearer 认证</option></select><small className="fingerprint-help">Go 服务需开启 net/http/pprof，默认路径 /debug/pprof。诊断只读取固定动作（heap / allocs / goroutine / block / mutex），不接受任意路径与参数。</small></>}{(resourceKind === 'mysql' || resourceKind === 'postgresql') && <><input aria-label="数据库名" placeholder="数据库名" value={database} onChange={event => setDatabase(event.target.value)} required/><small className="fingerprint-help">请使用只读账号：可查询任意表；慢 SQL / 锁诊断需 MySQL 的 PROCESS 与 performance_schema 读权限，或 PostgreSQL 的 pg_monitor 角色（历史慢 SQL 可选 pg_stat_statements）。</small></>}</>}<div className="resource-form-actions"><button disabled={busy}>{busy ? '正在验证…' : editingResource ? '验证并保存修改' : '验证并添加'}</button>{editingResource && <button type="button" className="cancel-edit" disabled={busy} onClick={resetResourceForm}>取消</button>}</div>{resourceValidation && <div className="resource-validation">{resourceValidation}</div>}</form></div>}</article>)}</div></section> : <div className="columns">
        <section className="main-column">
          <div className="intro"><div className="intro-copy"><span className="eyebrow">{general ? 'CODE + LIVE ANALYSIS' : 'EVIDENCE-FIRST DIAGNOSIS'}</span><h2>{general ? '把代码和线上数据放到一起看。' : '从线上现象，追到可验证的原因。'}</h2><p>{general ? '选择仓库与只读资源，描述要判断的逻辑、索引或 SQL 变更影响。结论会附上代码与线上证据。' : '连接仓库和只读运维资源。诊断结论会附上来源证据、置信度与下一步建议。'}</p></div><div className="orbit"><span>CODE</span><b>+</b><span>LIVE</span><i/></div></div>
          {!run && <form className="incident-form" onSubmit={startDiagnosis}><div className="mode-switch" role="group" aria-label="会话模式">{RUN_MODES.map(item => <button type="button" key={item} className={mode === item ? 'active' : ''} aria-pressed={mode === item} onClick={() => setMode(item)}>{MODE_LABELS[item]}</button>)}</div><label htmlFor="symptom">{general ? '描述要分析的问题' : '描述你观察到的问题'}</label><textarea id="symptom" required minLength={5} maxLength={4000} placeholder={general ? '例如：评估 orders 表给 (user_id, created_at) 加索引是否合理，结合代码中的查询与线上表统计判断……' : '例如：今天 14:20 开始，订单接口 P95 从 300ms 升到 4s，错误率暂时正常……'} value={symptom} onChange={event => setSymptom(event.target.value)} /><div className="form-bottom"><label className="model-consent"><input type="checkbox" checked={modelConsent} onChange={event => setModelConsent(event.target.checked)}/><span><span className="shield">◈</span> 我同意将{general ? '问题描述' : '现象描述'}及脱敏后的只读证据发送给已配置的{general ? '分析' : '诊断'}引擎</span></label><button disabled={!project || !modelConsent || busy}>{general ? '开始分析' : '开始诊断'} <span>↗</span></button></div></form>}
          {!projects.length && <div className="first-project"><div><b>先添加一个代码仓库</b><p>添加和扫描仓库请在仓库管理中完成。</p></div><button type="button" onClick={openRepositoryManagement}>前往仓库管理 <span>↗</span></button></div>}
          {run?.status === 'running' && <div className="run-banner"><span className="spinner"/> 正在收集证据并分析 <button onClick={() => void cancel()}>取消</button></div>}
          {run?.turns?.length ? <section className="conversation"><div className="section-title"><div><span className="eyebrow">{general ? 'ANALYSIS CONVERSATION' : 'DIAGNOSTIC CONVERSATION'}</span><h2>追问与分析</h2></div><span className="count">{Math.floor(run.turns.length / 2)} 轮</span></div>{run.turns.map(turn => <article className={`conversation-turn ${turn.role}`} key={turn.id}><span>{turn.role === 'user' ? '你' : general ? '分析 Agent' : '诊断 Agent'}</span><p>{turn.content}</p>{turn.report && <details className="turn-report"><summary>查看此轮完整报告</summary>{turn.report.findings.map((finding, index) => <p key={index}>{finding.cause} · {finding.confidence} · {finding.evidenceIds.length} 条证据</p>)}{turn.report.gaps.length > 0 && <><h3>{general ? '前提与待确认' : '仍需确认'}</h3>{turn.report.gaps.map((text, index) => <p key={index}>{text}</p>)}</>}<h3>建议下一步</h3>{turn.report.nextSteps.map((text, index) => <p key={index}>{text}</p>)}{turn.report.changeDrafts.length > 0 && <><h3>{general ? '方案草案' : '操作草案'}</h3>{turn.report.changeDrafts.map((text, index) => <pre key={index}>{text}</pre>)}</>}</details>}</article>)}{run.status === 'running' && <div className="agent-progress"><span className="spinner"/><p>正在结合已有结论继续分析…</p></div>}{run.status !== 'running' && <form className="followup-form" onSubmit={sendFollowup}><textarea aria-label="继续追问" value={followup} onChange={event => setFollowup(event.target.value)} placeholder={general ? '继续追问，例如：这个索引对写入和现有查询的影响如何？' : '继续追问，例如：能否进一步确认影响范围？'} maxLength={4000} required/><button disabled={busy || !followup.trim()}>继续追问</button></form>}</section> : null}
          {report && <section className="report"><div className="section-title"><div><span className="eyebrow">{general ? 'ANALYSIS REPORT' : 'DIAGNOSTIC REPORT'}</span><h2>{general ? '分析结论' : '诊断结果'}</h2></div><span className="complete">{run?.status === 'running' ? '上一轮报告' : '最新报告'}</span></div>{report.findings.map((finding, index) => <article className="finding" key={`${finding.cause}-${index}`}><span className={`confidence ${finding.confidence}`}>{finding.confidence === 'high' ? '高' : finding.confidence === 'medium' ? '中' : '低'}置信度</span><p>{finding.cause}</p><small>依据 {finding.evidenceIds.length} 条证据</small></article>)}{report.gaps.length > 0 && <div className="report-block"><h3>{general ? '前提与待确认' : '仍需确认'}</h3>{report.gaps.map((item, index) => <p key={index}>{item}</p>)}</div>}<div className="report-block"><h3>建议下一步</h3>{report.nextSteps.map((item, index) => <p key={index}><b>{String(index + 1).padStart(2, '0')}</b>{item}</p>)}</div>{report.changeDrafts.length > 0 && <div className="report-block drafts"><h3>{general ? '方案草案 · 需人工执行' : '操作草案 · 需人工执行'}</h3>{report.changeDrafts.map((item, index) => <pre key={index}>{item}</pre>)}</div>}</section>}
          <section className="evidence-list"><div className="section-title"><div><span className="eyebrow">COLLECTION TRACE</span><h2>采集过程</h2></div><span className="count">{events.filter(event => event.type === 'evidence').length} 项证据{events.some(event => event.type === 'tool_error') ? ` · ${events.filter(event => event.type === 'tool_error').length} 项采集失败` : ''}</span></div>{traceItems.map(event => event.type === 'evidence' ? <details className="evidence" key={event.evidence.id}><summary><span className="evidence-dot"/><strong>{event.evidence.operation}</strong><span>{event.evidence.resourceId ? project?.resources.find(resource => resource.id === event.evidence.resourceId)?.name : '仓库'}</span><time>{new Date(event.evidence.at).toLocaleTimeString()}</time><b>＋</b></summary><pre>{event.evidence.excerpt}</pre></details> : event.type === 'text' ? <div className="agent-progress" key={event.seq}><span className="evidence-dot"/><p>{event.text}</p></div> : <details className="evidence" key={`tool-error-${event.seq}`}><summary><span className="evidence-dot"/><strong>{event.operation} 失败</strong><span>{event.resourceId ? project?.resources.find(resource => resource.id === event.resourceId)?.name ?? '主机' : '采集'}</span><time>{new Date(event.at).toLocaleTimeString()}</time><b>＋</b></summary><pre>{event.message}</pre></details>)}<Pager page={currentTracePage} pageCount={tracePageCount} total={trace.length} onChange={page => { const next = Math.min(tracePageCount, Math.max(1, page)); setTracePage(next); setTraceFollow(next === tracePageCount); }} />{trace.length === 0 && <div className="empty-trace">{general ? '分析' : '诊断'}开始后，采集到的证据会显示在这里。</div>}</section>
        </section>
        <aside className="context-column"><div className="project-card"><div className="section-title"><div><span className="eyebrow">ACTIVE PROJECT</span><h2>{general ? '当前分析仓库' : '当前诊断仓库'}</h2></div><span className="online"><i/>本机</span></div><label className="field-label" htmlFor="project">选择已管理仓库</label><select id="project" disabled={run?.status === 'running'} value={selected} onChange={event => { setSelected(event.target.value); setScan(undefined); setRun(undefined); setEvents([]); setReport(undefined); }}><option value="">选择本地项目</option>{projects.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select>{project ? <><div className="repo-path">{project.path}</div><div className="repo-path">线上版本 {project.productionCommit ?? '未记录'}</div>{scan && <div className="scan-result"><b>HEAD {scan.commit.slice(0, 8)}</b><p>{scan.stacks.join(' · ') || '未识别技术栈'} · 部署线索 {scan.candidates.length} 项</p></div>}</> : <p className="resource-empty">{general ? '选择一个仓库后即可提交问题开始分析。' : '选择一个仓库后即可提交现象开始诊断。'}</p>}<button type="button" className="scan-button" onClick={openRepositoryManagement}>管理仓库与扫描</button>
<label className="field-label" htmlFor="engine">{general ? '分析引擎' : '诊断引擎'}</label><select id="engine" disabled={!!run} value={engine} onChange={event => setEngine(event.target.value as AgentEngineId)}><option value="claude">Claude Agent SDK</option><option value="codeai">CodeAI 引擎</option></select><small className="fingerprint-help">{run ? `当前会话已绑定引擎，${general ? '新建分析' : '新建诊断'}后可切换。` : engine === 'codeai' ? 'CodeAI 引擎需要在「模型设置」中填写模型名称，与 Claude 引擎共用同一份配置。' : `默认引擎：${engineDefault === 'codeai' ? 'CodeAI 引擎' : 'Claude Agent SDK'}。`}</small>
        </div><div className="session-card"><div className="section-title"><h2>{general ? '分析会话' : '诊断会话'}</h2><button type="button" disabled={run?.status === 'running'} onClick={newConversation}>{general ? '新建分析' : '新建诊断'}</button></div>{sessionItems.map(item => <div className={`session-item${item.id === run?.id ? ' selected' : ''}`} key={item.id}><button type="button" className="session-open" disabled={run?.status === 'running' && run.id !== item.id} onClick={() => void openConversation(item.id)}><b>{item.symptom}</b><small>{new Date(item.createdAt).toLocaleString()} · {item.mode === 'general' ? '分析' : '诊断'} · {item.status === 'running' ? '进行中' : item.status === 'completed' ? '已完成' : item.status === 'cancelled' ? '已中断' : '失败'}</small></button><button type="button" className="session-delete" aria-label="删除会话" title="删除会话" disabled={item.status === 'running'} onClick={() => void removeSession(item.id)}>×</button></div>)}<Pager page={currentSessionPage} pageCount={sessionPageCount} total={projectSessions.length} onChange={setSessionPage} />{!projectSessions.length && <p className="resource-empty">此仓库尚无{general ? '分析' : '诊断'}会话。</p>}</div><div className="resources"><div className="section-title"><div><span className="eyebrow">CONNECTED SOURCES</span><h2>可用环境</h2></div></div>{project?.resources.length ? project.resources.map(resource => <div className="resource-row" key={resource.id}><span className={`resource-icon ${resource.kind}`}>{resource.kind === 'ssh' ? '⌘' : resource.kind === 'redis' ? '◉' : resource.kind === 'runtime' ? '◈' : '▤'}</span><span><b>{resource.name}</b><small>{resource.kind.toUpperCase()} · {resource.host}:{resource.port} · 已验证</small></span></div>) : <div className="resource-empty">当前仓库还没有已验证的环境连接。</div>}<button type="button" className="scan-button" onClick={() => { setShowModelSettings(false); setSection('environments'); }}>管理环境</button>
        </div></aside>
      </div>}<footer><span>OPS DESK <b>01</b></span><span>LOCAL-FIRST DIAGNOSTICS</span><span>AGENT ENGINE <b>{(run?.engine ?? engine).toUpperCase()}</b></span></footer>
    </section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App/></React.StrictMode>);
