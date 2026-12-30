import { useEffect, useMemo, useState } from 'react';
import { Archive, Brain, Check, CheckCheck, ChevronDown, ChevronRight, Loader2, Sparkles, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { InjectedMemoryRef, RunMemoryExtractionView } from '../../shared/contracts.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';
import { btnPrimary, btnSecondary, card } from '../styles.js';
import type { OpsState } from '../useOpsApp.js';

export function RunMemoryBar({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const [view, setView] = useState<RunMemoryExtractionView>();
  const [expanded, setExpanded] = useState(false);
  const [working, setWorking] = useState(false);

  const runId = ops.run?.id;
  const projectId = ops.run?.projectId;
  const runStatus = ops.run?.status;
  const turnCount = ops.run?.turns?.length ?? 0;

  const injected = useMemo(() => {
    const map = new Map<string, InjectedMemoryRef>();
    for (const event of ops.events) {
      if (event.type === 'memory_injected') {
        for (const item of event.memories) map.set(item.id, item);
      }
    }
    return [...map.values()];
  }, [ops.events]);

  const projectMemoriesById = useMemo(
    () => new Map((ops.project?.memories ?? []).map(item => [item.id, item])),
    [ops.project?.memories],
  );

  // 会话完成后一次性拉取确定性推荐与已有待确认提议（零模型开销）。
  useEffect(() => {
    if (!runId || runStatus !== 'completed') { setView(undefined); return; }
    let cancelled = false;
    request<RunMemoryExtractionView>(`/api/v1/runs/${runId}/memory-extraction`)
      .then(data => { if (!cancelled) setView(data); })
      .catch(() => { if (!cancelled) setView(undefined); });
    return () => { cancelled = true; };
  }, [runId, runStatus, turnCount]);

  if (!runId || (!injected.length && runStatus !== 'completed')) return null;

  const pending = view?.pending ?? [];
  const approved = view?.approved ?? [];
  const targets = view?.targets ?? {};
  const recommendation = view?.recommendation;

  async function refreshView() {
    if (!runId) return;
    const data = await request<RunMemoryExtractionView>(`/api/v1/runs/${runId}/memory-extraction`);
    setView(data);
    await ops.refresh();
  }

  async function handleManualExtract() {
    if (!runId) return;
    setWorking(true);
    ops.setError('');
    try {
      const data = await request<RunMemoryExtractionView>(`/api/v1/runs/${runId}/memory-extract`, { method: 'POST' });
      setView(data);
      setExpanded(true);
      await ops.refresh();
      ops.notify(t(data.pending.length > 0 ? 'ops.toast.memoryExtracted' : 'ops.toast.memoryExtractEmpty'));
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setWorking(false);
    }
  }

  async function handleApproveAll() {
    if (!projectId || !pending.length) return;
    setWorking(true);
    ops.setError('');
    try {
      const ids = pending.map(item => item.id);
      await request(`/api/v1/projects/${projectId}/memories/approve-all`, { method: 'POST', body: JSON.stringify({ ids }) });
      await refreshView();
      ops.notify(t('ops.toast.memoryApprovedAll', { count: ids.length }));
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setWorking(false);
    }
  }

  async function handlePendingAction(memoryId: string, action: 'approve' | 'reject') {
    if (!projectId) return;
    setWorking(true);
    ops.setError('');
    try {
      await request(`/api/v1/projects/${projectId}/memories/${memoryId}/${action}`, { method: 'POST', ...(action === 'approve' ? { body: '{}' } : {}) });
      await refreshView();
      ops.notify(t(action === 'approve' ? 'ops.toast.memoryApproved' : 'ops.toast.memoryRejected'));
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setWorking(false);
    }
  }

  async function handleArchiveInjected(memoryId: string) {
    if (!projectId) return;
    setWorking(true);
    ops.setError('');
    try {
      await request(`/api/v1/projects/${projectId}/memories/${memoryId}`, { method: 'PATCH', body: JSON.stringify({ status: 'archived' }) });
      await ops.refresh();
      ops.notify(t('ops.toast.memoryArchived'));
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setWorking(false);
    }
  }

  return (
    <section className={`${card} px-3.5 py-2.5`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded(prev => !prev)}
          className="inline-flex items-center gap-1.5 text-left text-xs font-medium text-slate-700 transition-colors hover:text-blue-600 dark:text-slate-200 dark:hover:text-blue-400"
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Brain size={13} className="text-blue-500 dark:text-blue-400" />
          <span>{t('ops.memories.runBarTitle')}</span>
          {injected.length > 0 && (
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-normal text-slate-500 dark:bg-obsidian-800 dark:text-slate-400">
              {t('ops.memories.runInjectedBadge', { count: injected.length })}
            </span>
          )}
          {approved.length > 0 && (
            <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
              {t('ops.memories.runApprovedBadge', { count: approved.length })}
            </span>
          )}
          {pending.length > 0 && (
            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
              {t('ops.memories.runPendingBadge', { count: pending.length })}
            </span>
          )}
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {pending.length > 1 && (
            <button type="button" disabled={working || ops.busy} className={`${btnPrimary} px-2 py-1 text-[10px]`} onClick={() => void handleApproveAll()}>
              <CheckCheck size={11} />
              {t('ops.memories.approveAll')}
            </button>
          )}
          {runStatus === 'completed' && (
            <button
              type="button"
              disabled={working || ops.busy}
              title={recommendation?.recommended ? recommendation.reasons.join('；') : undefined}
              className={`${btnSecondary} px-2 py-1 text-[10px]`}
              onClick={() => void handleManualExtract()}
            >
              {working ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
              {working ? t('ops.memories.extracting') : t('ops.memories.extractNow')}
              {!working && recommendation?.recommended && !pending.length && (
                <span className="rounded bg-amber-50 px-1 py-0.25 text-[9px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                  {t('ops.memories.recommendBadge')}
                </span>
              )}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="mt-2.5 space-y-3 border-t border-slate-100 pt-2.5 text-xs dark:border-slate-700/40">
          {injected.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{t('ops.memories.runInjectedHeading')}</div>
              {injected.map(ref => {
                const live = projectMemoriesById.get(ref.id);
                const archived = live?.status === 'archived';
                return (
                  <div key={ref.id} className="flex items-start justify-between gap-2 rounded-md border border-slate-100 bg-slate-50/50 px-2.5 py-1.5 dark:border-slate-700/40 dark:bg-obsidian-900/50">
                    <div className="min-w-0">
                      <span className="font-medium text-slate-700 dark:text-slate-200">{live?.title ?? ref.title}</span>
                      <span className="ml-1.5 text-[10px] text-slate-400">{t(`ops.memories.category.${ref.category}`)}</span>
                      {live?.content && <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{live.content}</p>}
                    </div>
                    {live && !archived && (
                      <button
                        type="button"
                        disabled={working || ops.busy}
                        title={t('ops.memories.markOutdated')}
                        className={`${btnSecondary} shrink-0 px-2 py-0.5 text-[10px]`}
                        onClick={() => void handleArchiveInjected(ref.id)}
                      >
                        <Archive size={10} />
                        {t('ops.memories.markOutdated')}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {pending.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-amber-700 dark:text-amber-400">{t('ops.memories.runPendingHeading')}</div>
              {pending.map(item => {
                const target = item.targetMemoryId ? targets[item.targetMemoryId] : undefined;
                const isConfirm = item.proposalKind === 'confirm';
                return (
                  <div key={item.id} className="rounded-md border border-amber-200/70 bg-amber-50/40 px-2.5 py-2 dark:border-amber-500/20 dark:bg-amber-500/5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                        {t(`ops.memories.proposal.${item.proposalKind ?? 'add'}`)}
                      </span>
                      <b className="text-slate-700 dark:text-slate-200">{item.title}</b>
                    </div>
                    {target && (
                      <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                        {t('ops.memories.beforeLabel')} {target.title} — {target.content}
                      </p>
                    )}
                    {isConfirm ? (
                      <p className="mt-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">{t('ops.memories.confirmHint')}</p>
                    ) : item.content ? (
                      <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300">{item.content}</p>
                    ) : (
                      <p className="mt-0.5 text-[11px] italic text-slate-500 dark:text-slate-400">{t('ops.memories.deprecateOnly')}</p>
                    )}
                    {item.reason && <p className="mt-0.5 text-[10px] text-slate-400">{t('ops.memories.reasonPrefix', { reason: item.reason })}</p>}
                    <div className="mt-1.5 flex gap-1.5">
                      <button type="button" disabled={working || ops.busy} className={`${btnPrimary} px-2 py-0.5 text-[10px]`} onClick={() => void handlePendingAction(item.id, 'approve')}>
                        <Check size={10} />
                        {t('ops.memories.approve')}
                      </button>
                      <button type="button" disabled={working || ops.busy} className={`${btnSecondary} px-2 py-0.5 text-[10px]`} onClick={() => void handlePendingAction(item.id, 'reject')}>
                        <X size={10} />
                        {t('ops.memories.reject')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {approved.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">{t('ops.memories.runApprovedHeading')}</div>
              {approved.map(record => {
                const live = projectMemoriesById.get(record.memoryId);
                const title = live?.title ?? record.title;
                const content = live?.content ?? record.content;
                return (
                  <div key={`${record.memoryId}-${record.proposalKind}`} className="rounded-md border border-emerald-200/70 bg-emerald-50/40 px-2.5 py-1.5 dark:border-emerald-500/20 dark:bg-emerald-500/5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-0.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300">
                        <Check size={10} />
                        {t('ops.memories.approvedTag', { kind: t(`ops.memories.proposal.${record.proposalKind}`) })}
                      </span>
                      <span className="text-[10px] text-slate-400">{t(`ops.memories.category.${record.category}`)}</span>
                      <b className="text-slate-700 dark:text-slate-200">{title}</b>
                      {live?.status === 'archived' && (
                        <span className="rounded bg-slate-100 px-1 py-0.25 text-[9px] text-slate-500 dark:bg-obsidian-800 dark:text-slate-400">
                          {t('ops.memories.archivedBadge')}
                        </span>
                      )}
                    </div>
                    {content ? (
                      <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300">{content}</p>
                    ) : (
                      <p className="mt-0.5 text-[11px] italic text-slate-500 dark:text-slate-400">{t('ops.memories.deprecateOnly')}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {!injected.length && !pending.length && !approved.length && (
            <p className="text-[11px] text-slate-400 dark:text-slate-500">
              {view?.extraction ? t('ops.memories.runNoNewMemory') : t('ops.memories.runManualHint')}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
