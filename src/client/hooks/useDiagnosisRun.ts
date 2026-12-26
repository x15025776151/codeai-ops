import { useEffect, useState } from 'react';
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
import { request } from '../api.js';
import { authHeaders, requireReauth } from '../auth.js';
import { readLanguage } from '../i18n.js';

export interface DiagnosisRunOptions {
  selected: string;
  project?: Project;
  engine: AgentEngineId;
  mode: RunMode;
  setSelected: (projectId: string) => void;
  setEngine: (engine: AgentEngineId) => void;
  setMode: (mode: RunMode) => void;
  setError: (error: string) => void;
}

/** 诊断会话状态：新建/追问/重试/取消、SSE 事件流、会话列表与导出。 */
export function useDiagnosisRun({ selected, project, engine, mode, setSelected, setEngine, setMode, setError }: DiagnosisRunOptions) {
  const [symptom, setSymptom] = useState('');
  const [modelConsent, setModelConsent] = useState(false);
  const [events, setEvents] = useState<DiagnosticEvent[]>([]);
  const [run, setRun] = useState<Run>();
  const [followup, setFollowup] = useState('');
  const [sessions, setSessions] = useState<RunSummary[]>([]);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [environment, setEnvironment] = useState(DEFAULT_ENVIRONMENT);
  const [sessionPage, setSessionPage] = useState(1);
  const projectEnvironments = project ? projectEnvironmentNames(project).filter(group => group !== DEFAULT_ENVIRONMENT) : [];
  const effectiveEnvironment = projectEnvironments.includes(environment) ? environment : (projectEnvironments[0] ?? DEFAULT_ENVIRONMENT);

  useEffect(() => { setSessionPage(1); }, [selected]);
  useEffect(() => { if (!projectEnvironments.includes(environment)) setEnvironment(projectEnvironments[0] ?? DEFAULT_ENVIRONMENT); }, [project, environment]);
  useEffect(() => { void request<RunSummary[]>('/api/v1/runs').then(setSessions).catch(reason => setError(reason.message)); }, [run?.id, run?.status]);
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
          setError(String(reason));
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    };
    void consume();
    return () => controller.abort();
  }, [run?.id, run?.status]);

  async function startDiagnosis(event: React.FormEvent) {
    event.preventDefault(); setStarting(true); setError(''); setEvents([]);
    try {
      const input = runInput.parse({ projectId: selected, symptom, modelConsent, engine, mode, environment: effectiveEnvironment });
      const created = await request<Run>('/api/v1/runs', { method: 'POST', body: JSON.stringify(input) });
      setRun(created); setSymptom(''); setModelConsent(false); setEvents(created.events); setFollowup('');
    } catch (reason) { setError(String(reason)); }
    finally { setStarting(false); }
  }
  async function cancel() { if (run) await request(`/api/v1/runs/${run.id}/cancel`, { method: 'POST' }); }
  async function submitTurn(body: Record<string, unknown>): Promise<boolean> {
    if (!run) return false;
    setSubmitting(true); setError('');
    try {
      const updated = await request<Run>(`/api/v1/runs/${run.id}/followups`, { method: 'POST', body: JSON.stringify(body) });
      setRun(updated); setEvents(updated.events);
      return true;
    } catch (reason) { setError(String(reason)); return false; }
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
    try {
      const saved = await request<Run>(`/api/v1/runs/${id}`);
      setSelected(saved.projectId);
      setEngine(saved.engine === 'codeai' ? 'codeai' : 'claude');
      setMode(saved.mode ?? 'incident');
      setEnvironment(saved.environment ?? DEFAULT_ENVIRONMENT);
      setRun(saved); setEvents(saved.events); setFollowup(''); setError('');
    } catch (reason) { setError(String(reason)); }
  }
  function newConversation() {
    setRun(undefined); setEvents([]); setFollowup(''); setError('');
  }
  function clearRun() {
    setRun(undefined); setEvents([]);
  }
  async function removeSession(id: string) {
    try {
      await request(`/api/v1/runs/${id}`, { method: 'DELETE' });
      setSessions(items => items.filter(item => item.id !== id));
      if (run?.id === id) newConversation();
    } catch (reason) { setError(String(reason)); }
  }
  async function exportMarkdown() {
    if (!run) return;
    try {
      const response = await fetch(`/api/v1/runs/${run.id}/export.md`, { headers: { ...authHeaders(), 'Accept-Language': readLanguage() } });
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
    symptom, setSymptom, modelConsent, setModelConsent, events, setEvents, run, setRun,
    followup, setFollowup, sessions, setSessions, environment: effectiveEnvironment, setEnvironment, sessionPage, setSessionPage,
    projectEnvironments, starting, submitting,
    startDiagnosis, cancel, sendFollowup, retryTurn, openConversation, newConversation, removeSession, exportMarkdown, clearRun,
  };
}

export type DiagnosisRunState = ReturnType<typeof useDiagnosisRun>;
