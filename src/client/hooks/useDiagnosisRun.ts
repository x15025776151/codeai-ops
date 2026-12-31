import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_ENVIRONMENT,
  projectEnvironmentNames,
  runInput,
  type AgentEngineId,
  type DiagnosticEvent,
  type Project,
  type Run,
  type RunMode,
  type RunSummary,
} from '../../shared/contracts.js';
import i18next from 'i18next';
import { request } from '../api.js';
import { opsApiUrl, opsRequestHeaders, triggerOpsUnauthorized } from '../host.js';
import { errorMessage } from '../errorMessage.js';
import { readModelConsent, writeModelConsent } from '../modelConsent.js';

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface DiagnosisRunOptions {
  selected: string;
  project?: Project;
  engine: AgentEngineId;
  mode: RunMode;
  consentScope: string;
  setSelected: (projectId: string) => void;
  setEngine: (engine: AgentEngineId) => void;
  setMode: (mode: RunMode) => void;
  setError: (error: string) => void;
}

/** 诊断会话状态：新建/追问/重试/取消、SSE 事件流、会话列表与导出。 */
export function useDiagnosisRun({ selected, project, engine, mode, consentScope, setSelected, setEngine, setMode, setError }: DiagnosisRunOptions) {
  const [symptom, setSymptom] = useState('');
  const [modelConsent, setModelConsentState] = useState(() => readModelConsent(consentScope));
  const setModelConsent = (accepted: boolean) => {
    setModelConsentState(accepted);
    writeModelConsent(consentScope, accepted);
  };
  const [events, setEvents] = useState<DiagnosticEvent[]>([]);
  const [run, setRun] = useState<Run>();
  const [followup, setFollowup] = useState('');
  const [sessions, setSessions] = useState<RunSummary[]>([]);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [environment, setEnvironment] = useState(DEFAULT_ENVIRONMENT);
  const [sessionPage, setSessionPage] = useState(1);
  const lastEventSeqRef = useRef(0);
  const openRequestSeqRef = useRef(0);
  const allGroups = project ? projectEnvironmentNames(project) : [];
  const namedGroups = allGroups.filter(group => group !== DEFAULT_ENVIRONMENT);
  const hasDefaultResources = project ? project.resources.some(resource => (resource.environment ?? DEFAULT_ENVIRONMENT) === DEFAULT_ENVIRONMENT) : false;
  const projectEnvironments = namedGroups.length === 0 ? [] : (hasDefaultResources ? allGroups : namedGroups);
  const effectiveEnvironment = projectEnvironments.includes(environment) ? environment : (projectEnvironments[0] ?? DEFAULT_ENVIRONMENT);

  async function refreshSessions() {
    try { setSessions(await request<RunSummary[]>('/api/v1/runs')); }
    catch (reason) { setError(errorMessage(reason)); }
  }
  useEffect(() => { lastEventSeqRef.current = events.at(-1)?.seq ?? 0; }, [events]);
  useEffect(() => { setModelConsentState(readModelConsent(consentScope)); }, [consentScope]);
  useEffect(() => { setSessionPage(1); }, [selected]);
  useEffect(() => { if (!projectEnvironments.includes(environment)) setEnvironment(projectEnvironments[0] ?? DEFAULT_ENVIRONMENT); }, [project, environment]);
  useEffect(() => { void refreshSessions(); }, [run?.id, run?.status]);
  /** 有后台运行中的会话时轮询刷新列表状态（切换到新会话后当前 SSE 已断开，列表仍需反映完成）。 */
  const anyRunning = sessions.some(item => item.status === 'running');
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => {
      void request<RunSummary[]>('/api/v1/runs').then(setSessions).catch(() => undefined);
    }, 3000);
    return () => clearInterval(timer);
  }, [anyRunning]);
  useEffect(() => {
    if (!run || run.status !== 'running') return;
    const controller = new AbortController();
    let lastEvent = lastEventSeqRef.current;
    let backoffMs = 1000;
    const consume = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(opsApiUrl(`/api/v1/runs/${run.id}/events?after=${lastEvent}`), { headers: { Accept: 'text/event-stream', ...opsRequestHeaders() }, signal: controller.signal });
          if (response.status === 401) { triggerOpsUnauthorized(); return; }
          if (response.status >= 400 && response.status < 500) {
            const detail = (await response.json().catch(() => ({})) as { error?: string }).error;
            setError(detail || i18next.t('ops.diagnosis.streamFailed'));
            return;
          }
          if (!response.ok || !response.body) throw new Error(i18next.t('ops.diagnosis.streamFailed'));
          backoffMs = 1000;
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
              lastEventSeqRef.current = event.seq;
              setEvents(previous => previous.some(entry => entry.seq === event.seq) ? previous : [...previous, event]);
              if (event.type === 'turn') setRun(previous => {
                if (!previous) return previous;
                const turns = [...(previous.turns ?? [])];
                const index = turns.findIndex(turn => turn.id === event.turn.id);
                if (index >= 0) turns[index] = event.turn; else turns.push(event.turn);
                return { ...previous, turns };
              });
              if (event.type === 'error') setError(event.message);
              if (event.type === 'state') {
                setRun(previous => previous ? { ...previous, status: event.status } : previous);
                finished = event.status !== 'running';
              }
            }
          }
          if (finished) return;
        } catch (reason) {
          if (controller.signal.aborted) return;
          setError(reason instanceof Error ? reason.message : String(reason));
        }
        await abortableSleep(backoffMs, controller.signal);
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    };
    void consume();
    return () => controller.abort();
  }, [run?.id, run?.status]);

  async function startDiagnosis(event: React.FormEvent) {
    event.preventDefault(); setStarting(true); setError(''); setEvents([]); lastEventSeqRef.current = 0;
    try {
      const input = runInput.parse({ projectId: selected, symptom, modelConsent, engine, mode, environment: effectiveEnvironment });
      const created = await request<Run>('/api/v1/runs', { method: 'POST', body: JSON.stringify(input) });
      lastEventSeqRef.current = created.events.at(-1)?.seq ?? 0;
      writeModelConsent(consentScope, true);
      setRun(created); setSymptom(''); setEvents(created.events); setFollowup('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setStarting(false); }
  }
  async function cancel() {
    if (!run) return;
    try { await request(`/api/v1/runs/${run.id}/cancel`, { method: 'POST' }); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  async function submitTurn(body: Record<string, unknown>): Promise<boolean> {
    if (!run) return false;
    setSubmitting(true); setError('');
    try {
      const updated = await request<Run>(`/api/v1/runs/${run.id}/followups`, { method: 'POST', body: JSON.stringify(body) });
      lastEventSeqRef.current = updated.events.at(-1)?.seq ?? 0;
      setRun(updated); setEvents(updated.events);
      return true;
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return false; }
    finally { setSubmitting(false); }
  }
  async function sendFollowup(event: React.FormEvent) {
    event.preventDefault();
    if (!run || !followup.trim()) return;
    if (await submitTurn({ message: followup })) setFollowup('');
  }
  async function retryTurn(userTurnId: string) {
    await submitTurn({ retryTurnId: userTurnId });
  }
  async function openConversation(id: string) {
    const seq = ++openRequestSeqRef.current;
    try {
      const saved = await request<Run>(`/api/v1/runs/${id}`);
      if (seq !== openRequestSeqRef.current) return;
      setSelected(saved.projectId);
      setEngine(saved.engine === 'codeai' ? 'codeai' : 'claude');
      setMode(saved.mode ?? 'incident');
      setEnvironment(saved.environment ?? DEFAULT_ENVIRONMENT);
      lastEventSeqRef.current = saved.events.at(-1)?.seq ?? 0;
      setRun(saved); setEvents(saved.events); setFollowup(''); setError('');
    } catch (reason) {
      if (seq === openRequestSeqRef.current) setError(reason instanceof Error ? reason.message : String(reason));
    }
  }
  function newConversation() {
    openRequestSeqRef.current++;
    lastEventSeqRef.current = 0;
    setRun(undefined); setEvents([]); setFollowup(''); setError('');
  }
  function clearRun() {
    openRequestSeqRef.current++;
    lastEventSeqRef.current = 0;
    setRun(undefined); setEvents([]);
  }
  async function removeSession(id: string) {
    try {
      await request(`/api/v1/runs/${id}`, { method: 'DELETE' });
      setSessions(items => items.filter(item => item.id !== id));
      if (run?.id === id) newConversation();
    } catch (reason) { setError(String(reason)); }
  }
  async function fetchMarkdownReport(): Promise<string | undefined> {
    if (!run) return undefined;
    try {
      const lang = i18next.language?.startsWith('en') ? 'en' : 'zh';
      const response = await fetch(opsApiUrl(`/api/v1/runs/${run.id}/export.md`), { headers: { ...opsRequestHeaders(), 'Accept-Language': lang } });
      if (response.status === 401) { triggerOpsUnauthorized(); return undefined; }
      if (!response.ok) throw new Error(i18next.t('ops.diagnosis.exportFailed', { status: response.status }));
      return await response.text();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return undefined; }
  }
  async function exportMarkdown() {
    if (!run) return;
    const text = await fetchMarkdownReport();
    if (text === undefined) return;
    const objectUrl = URL.createObjectURL(new Blob([text], { type: 'text/markdown; charset=utf-8' }));
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `run-${run.id}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }

  return {
    symptom, setSymptom, modelConsent, setModelConsent, events, setEvents, run, setRun,
    followup, setFollowup, sessions, setSessions, environment: effectiveEnvironment, setEnvironment, sessionPage, setSessionPage,
    projectEnvironments, starting, submitting,
    startDiagnosis, cancel, sendFollowup, retryTurn, openConversation, newConversation, removeSession, exportMarkdown, fetchMarkdownReport, clearRun, refreshSessions,
  };
}

export type DiagnosisRunState = ReturnType<typeof useDiagnosisRun>;
