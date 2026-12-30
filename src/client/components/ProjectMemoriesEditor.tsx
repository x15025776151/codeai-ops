import { useState } from 'react';
import { Archive, Brain, Check, CheckCheck, Loader2, Pencil, Pin, Plus, RefreshCw, RotateCcw, Sparkles, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  MEMORY_CATEGORIES,
  MEMORY_CONTENT_MAX,
  MEMORY_TITLE_MAX,
  RUN_MODES,
  assessMemoryFreshness,
  projectEnvironmentNames,
  type MemoryCategory,
  type MemoryFreshnessReason,
  type Project,
  type ProjectMemory,
  type RunMode,
} from '../../shared/contracts.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';
import { btnDanger, btnPrimary, btnSecondary, input, label, textarea } from '../styles.js';
import type { OpsState } from '../useOpsApp.js';

type MemoryDraft = {
  id?: string;
  approvePendingId?: string;
  category: MemoryCategory;
  title: string;
  content: string;
  pinned: boolean;
  environment: string;
  modes: RunMode[];
  tagsText: string;
};

const CATEGORY_BADGE: Record<MemoryCategory, string> = {
  pitfall: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300',
  shortcut: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300',
  fact: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300',
  preference: 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300',
};

const splitTags = (raw: string) => raw.split(/[,，]/).map(s => s.trim()).filter(Boolean).slice(0, 6);

const emptyDraft = (): MemoryDraft => ({
  category: 'pitfall', title: '', content: '', pinned: false, environment: '', modes: [], tagsText: '',
});

const draftFromMemory = (memory: ProjectMemory, approvePendingId?: string): MemoryDraft => ({
  ...(approvePendingId ? { approvePendingId } : { id: memory.id }),
  category: memory.category,
  title: memory.title,
  content: memory.content,
  pinned: memory.pinned,
  environment: memory.environment && memory.environment !== '*' ? memory.environment : '',
  modes: memory.modes ? [...memory.modes] : [],
  tagsText: (memory.tags ?? []).join(', '),
});

export function ProjectMemoriesEditor({ project, ops }: { project: Project; ops: OpsState }) {
  const { t } = useTranslation();
  const [statusFilter, setStatusFilter] = useState<'active' | 'archived'>('active');
  const [categoryFilter, setCategoryFilter] = useState<MemoryCategory | 'all'>('all');
  const [onlyStale, setOnlyStale] = useState(false);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<MemoryDraft>();
  const [saving, setSaving] = useState(false);
  const [auditing, setAuditing] = useState(false);

  const memories = project.memories ?? [];
  const byId = new Map(memories.map(item => [item.id, item]));
  const pending = memories.filter(item => item.status === 'pending').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const activeItems = memories.filter(item => item.status === 'active');
  const freshnessById = new Map(activeItems.map(item => [item.id, assessMemoryFreshness(item, project)]));
  const needsReviewCount = activeItems.filter(item => freshnessById.get(item.id)?.level !== 'fresh').length;
  const archivedCount = memories.filter(item => item.status === 'archived').length;
  const environments = projectEnvironmentNames(project);

  const filtered = memories
    .filter(item => item.status === statusFilter)
    .filter(item => categoryFilter === 'all' || item.category === categoryFilter)
    .filter(item => !onlyStale || statusFilter !== 'active' || freshnessById.get(item.id)?.level !== 'fresh')
    .filter(item => {
      const needle = query.trim().toLowerCase();
      if (!needle) return true;
      return `${item.title} ${item.content} ${(item.tags ?? []).join(' ')}`.toLowerCase().includes(needle);
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

  const disabled = ops.busy || saving || auditing;

  async function runAction(fn: () => Promise<void>, toastMessage?: string) {
    setSaving(true);
    ops.setError('');
    try {
      await fn();
      await ops.refresh();
      if (toastMessage) ops.notify(toastMessage);
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  async function handleAudit() {
    setAuditing(true);
    ops.setError('');
    try {
      const res = await request<{ proposals: ProjectMemory[] }>(`/api/v1/projects/${project.id}/memories/audit`, { method: 'POST' });
      await ops.refresh();
      ops.notify(res.proposals.length
        ? t('ops.toast.memoryAuditDone', { count: res.proposals.length })
        : t('ops.toast.memoryAuditClean'));
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setAuditing(false);
    }
  }

  async function handleSaveDraft(event: React.FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const payload = {
      category: draft.category,
      title: draft.title.trim(),
      content: draft.content.trim(),
      pinned: draft.pinned,
      environment: draft.environment.trim(),
      modes: draft.modes,
      tags: splitTags(draft.tagsText),
    };
    await runAction(async () => {
      if (draft.approvePendingId) {
        await request(`/api/v1/projects/${project.id}/memories/${draft.approvePendingId}/approve`, { method: 'POST', body: JSON.stringify(payload) });
      } else if (draft.id) {
        await request(`/api/v1/projects/${project.id}/memories/${draft.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      } else {
        await request(`/api/v1/projects/${project.id}/memories`, { method: 'POST', body: JSON.stringify(payload) });
      }
      setDraft(undefined);
    }, t(draft.approvePendingId ? 'ops.toast.memoryApproved' : 'ops.toast.memorySaved'));
  }

  function toggleDraftMode(mode: RunMode) {
    if (!draft) return;
    const modes = draft.modes.includes(mode) ? draft.modes.filter(item => item !== mode) : [...draft.modes, mode];
    setDraft({ ...draft, modes });
  }

  const categoryLabel = (category: MemoryCategory) => t(`ops.memories.category.${category}`);
  const proposalLabel = (kind?: ProjectMemory['proposalKind']) => t(`ops.memories.proposal.${kind ?? 'add'}`);
  const formatReason = (reason: MemoryFreshnessReason) => t(`ops.memories.staleReason.${reason.code}`, { detail: reason.detail ?? '' });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
          {t('ops.memories.hint')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={btnSecondary}
            disabled={disabled || activeItems.length < 1}
            title={t('ops.memories.auditHint')}
            onClick={() => { void handleAudit(); }}
          >
            {auditing ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
            {auditing ? t('ops.memories.auditing') : t('ops.memories.audit')}
          </button>
          <button type="button" className={btnSecondary} disabled={disabled} onClick={() => setDraft(emptyDraft())}>
            <Plus size={12} />
            {t('ops.memories.add')}
          </button>
        </div>
      </div>

      {pending.length > 0 && (
        <div className="space-y-2 rounded-lg border border-amber-200/80 bg-amber-50/60 p-3 dark:border-amber-500/30 dark:bg-amber-500/5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
              <Sparkles size={13} />
              <span>{t('ops.memories.pendingTitle', { count: pending.length })}</span>
            </div>
            {pending.length > 1 && (
              <button
                type="button"
                disabled={disabled}
                className={`${btnPrimary} px-2.5 py-1 text-[11px]`}
                onClick={() => void runAction(
                  () => request(`/api/v1/projects/${project.id}/memories/approve-all`, { method: 'POST', body: '{}' }),
                  t('ops.toast.memoryApprovedAll', { count: pending.length }),
                )}
              >
                <CheckCheck size={12} />
                {t('ops.memories.approveAll')}
              </button>
            )}
          </div>
          <div className="space-y-2">
            {pending.map(item => {
              const target = item.targetMemoryId ? byId.get(item.targetMemoryId) : undefined;
              const isConfirm = item.proposalKind === 'confirm';
              return (
                <div key={item.id} className="rounded-lg border border-amber-200/70 bg-white p-2.5 dark:border-amber-500/20 dark:bg-obsidian-900">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${CATEGORY_BADGE[item.category]}`}>
                      {categoryLabel(item.category)}
                    </span>
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                      {proposalLabel(item.proposalKind)}
                    </span>
                    <b className="text-xs font-medium text-slate-700 dark:text-slate-200">{item.title}</b>
                  </div>
                  {target && (
                    <div className="mt-2 rounded border border-slate-200/70 bg-slate-50 p-2 text-[11px] text-slate-500 dark:border-slate-700/50 dark:bg-obsidian-800/70 dark:text-slate-400">
                      <span className="font-medium text-slate-600 dark:text-slate-300">{t('ops.memories.beforeLabel')}</span>
                      <span className="ml-1">{target.title} — {target.content}</span>
                    </div>
                  )}
                  {isConfirm ? (
                    <p className="mt-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">{t('ops.memories.confirmHint')}</p>
                  ) : item.content ? (
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      {target && <span className="mr-1 font-medium text-emerald-700 dark:text-emerald-400">{t('ops.memories.afterLabel')}</span>}
                      {item.content}
                    </p>
                  ) : (
                    <p className="mt-1.5 text-[11px] italic text-slate-500 dark:text-slate-400">{t('ops.memories.deprecateOnly')}</p>
                  )}
                  {item.reason && (
                    <p className="mt-1 text-[10px] text-slate-400 dark:text-slate-500">{t('ops.memories.reasonPrefix', { reason: item.reason })}</p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={disabled}
                      className={btnPrimary}
                      onClick={() => void runAction(() => request(`/api/v1/projects/${project.id}/memories/${item.id}/approve`, { method: 'POST', body: '{}' }), t('ops.toast.memoryApproved'))}
                    >
                      <Check size={11} />
                      {t('ops.memories.approve')}
                    </button>
                    {!isConfirm && (
                      <button type="button" disabled={disabled} className={btnSecondary} onClick={() => setDraft(draftFromMemory(item, item.id))}>
                        <Pencil size={11} />
                        {t('ops.memories.editAndApprove')}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={disabled}
                      className={btnSecondary}
                      onClick={() => void runAction(() => request(`/api/v1/projects/${project.id}/memories/${item.id}/reject`, { method: 'POST' }), t('ops.toast.memoryRejected'))}
                    >
                      <X size={11} />
                      {t('ops.memories.reject')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {draft && (
        <form onSubmit={event => { void handleSaveDraft(event); }} className="space-y-2.5 rounded-lg border border-blue-200 bg-blue-50/30 p-3 dark:border-blue-500/30 dark:bg-blue-500/5">
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            <label className="space-y-1">
              <span className={label}>{t('ops.memories.fieldCategory')}</span>
              <select className={input} value={draft.category} onChange={event => setDraft({ ...draft, category: event.target.value as MemoryCategory })}>
                {MEMORY_CATEGORIES.map(cat => <option key={cat} value={cat}>{categoryLabel(cat)}</option>)}
              </select>
            </label>
            <label className="space-y-1 md:col-span-2">
              <span className={label}>{t('ops.memories.fieldTitle')}</span>
              <input className={input} required maxLength={MEMORY_TITLE_MAX} placeholder={t('ops.memories.titlePlaceholder')} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className={label}>{t('ops.memories.fieldContent')}</span>
            <textarea className={`${textarea} min-h-20`} required={!draft.approvePendingId} maxLength={MEMORY_CONTENT_MAX} placeholder={t('ops.memories.contentPlaceholder')} value={draft.content} onChange={event => setDraft({ ...draft, content: event.target.value })} />
          </label>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            <label className="space-y-1">
              <span className={label}>{t('ops.memories.fieldEnvironment')}</span>
              <select className={input} value={draft.environment} onChange={event => setDraft({ ...draft, environment: event.target.value })}>
                <option value="">{t('ops.memories.allEnvironments')}</option>
                {environments.map(env => <option key={env} value={env}>{env}</option>)}
              </select>
            </label>
            <label className="space-y-1 md:col-span-2">
              <span className={label}>{t('ops.memories.fieldTags')}</span>
              <input className={input} placeholder={t('ops.memories.tagsPlaceholder')} value={draft.tagsText} onChange={event => setDraft({ ...draft, tagsText: event.target.value })} />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
              <span className="text-slate-400 dark:text-slate-500">{t('ops.memories.fieldModes')}</span>
              {RUN_MODES.map(mode => (
                <label key={mode} className="inline-flex items-center gap-1">
                  <input type="checkbox" className="accent-blue-600" checked={draft.modes.includes(mode)} onChange={() => toggleDraftMode(mode)} />
                  <span>{t(`ops.memories.mode.${mode}`)}</span>
                </label>
              ))}
              <label className="ml-2 inline-flex items-center gap-1">
                <input type="checkbox" className="accent-blue-600" checked={draft.pinned} onChange={event => setDraft({ ...draft, pinned: event.target.checked })} />
                <span>{t('ops.memories.pin')}</span>
              </label>
            </div>
            <div className="flex gap-2">
              <button type="button" className={btnSecondary} disabled={disabled} onClick={() => setDraft(undefined)}>{t('ops.common.cancel')}</button>
              <button className={btnPrimary} disabled={disabled}>{draft.approvePendingId ? t('ops.memories.approve') : t('ops.common.save')}</button>
            </div>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700/50 dark:bg-obsidian-900">
          {(['active', 'archived'] as const).map(status => (
            <button
              key={status}
              type="button"
              onClick={() => { setStatusFilter(status); if (status !== 'active') setOnlyStale(false); }}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${statusFilter === status ? 'bg-white text-blue-600 shadow-sm dark:bg-obsidian-700 dark:text-blue-400' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400'}`}
            >
              {status === 'active' ? t('ops.memories.statusActive', { count: activeItems.length }) : t('ops.memories.statusArchived', { count: archivedCount })}
            </button>
          ))}
        </div>
        {statusFilter === 'active' && needsReviewCount > 0 && (
          <button
            type="button"
            aria-pressed={onlyStale}
            onClick={() => setOnlyStale(prev => !prev)}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${onlyStale ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300' : 'border-slate-200 bg-white text-slate-500 hover:border-amber-300 dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-400'}`}
          >
            {t('ops.memories.filterNeedsReview', { count: needsReviewCount })}
          </button>
        )}
        <select
          aria-label={t('ops.memories.fieldCategory')}
          className="h-7 rounded-lg border border-slate-200 bg-white px-2 text-[11px] text-slate-600 outline-none dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-300"
          value={categoryFilter}
          onChange={event => setCategoryFilter(event.target.value as MemoryCategory | 'all')}
        >
          <option value="all">{t('ops.memories.allCategories')}</option>
          {MEMORY_CATEGORIES.map(cat => <option key={cat} value={cat}>{categoryLabel(cat)}</option>)}
        </select>
        <input
          type="search"
          className={`${input} h-7 max-w-xs py-1 text-[11px]`}
          placeholder={t('ops.memories.searchPlaceholder')}
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
      </div>

      {filtered.length ? (
        <div className="space-y-2">
          {filtered.map(item => {
            const freshness = item.status === 'active' ? freshnessById.get(item.id) : undefined;
            const staleReasons = freshness?.reasons.map(formatReason).join(' · ');
            return (
              <div key={item.id} className={`rounded-lg border p-3 ${freshness?.level === 'stale' ? 'border-rose-200/80 dark:border-rose-500/30' : freshness?.level === 'aging' ? 'border-amber-200/80 dark:border-amber-500/30' : 'border-slate-100 dark:border-slate-700/40'}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${CATEGORY_BADGE[item.category]}`}>
                        {categoryLabel(item.category)}
                      </span>
                      <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{item.title}</b>
                      {item.pinned && (
                        <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
                          {t('ops.memories.pinnedBadge')}
                        </span>
                      )}
                      {freshness && freshness.level !== 'fresh' && (
                        <span
                          title={staleReasons}
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${freshness.level === 'stale' ? 'bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300' : 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'}`}
                        >
                          {t(`ops.memories.freshness.${freshness.level}`)}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      {item.content}
                    </p>
                    {staleReasons && (
                      <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-400">{staleReasons}</p>
                    )}
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-400 dark:text-slate-500">
                      <span>{item.environment && item.environment !== '*' ? `env:${item.environment}` : t('ops.memories.allEnvironments')}</span>
                      {item.modes?.length ? <span>{item.modes.join('/')}</span> : null}
                      {item.tags.map(tag => <span key={tag} className="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-obsidian-800">#{tag}</span>)}
                      {freshness && <span>{t('ops.memories.verifiedDate', { date: freshness.verifiedDate })}</span>}
                      <span>{t('ops.memories.hitCount', { count: item.hitCount ?? 0 })}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {freshness && freshness.level !== 'fresh' && (
                      <button
                        type="button"
                        disabled={disabled}
                        title={t('ops.memories.confirmFreshHint')}
                        className={`${btnSecondary} border-emerald-200 px-2 py-1 text-[10px] text-emerald-700 hover:border-emerald-300 dark:border-emerald-500/30 dark:text-emerald-300`}
                        onClick={() => void runAction(() => request(`/api/v1/projects/${project.id}/memories/${item.id}/verify`, { method: 'POST' }), t('ops.toast.memoryVerified'))}
                      >
                        <RefreshCw size={10} />
                        {t('ops.memories.confirmFresh')}
                      </button>
                    )}
                    {item.status === 'active' && (
                      <button
                        type="button"
                        disabled={disabled}
                        title={item.pinned ? t('ops.memories.unpin') : t('ops.memories.pin')}
                        className={`${btnSecondary} px-2 py-1`}
                        onClick={() => void runAction(() => request(`/api/v1/projects/${project.id}/memories/${item.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: !item.pinned }) }))}
                      >
                        <Pin size={11} className={item.pinned ? 'text-blue-600 dark:text-blue-400' : ''} />
                      </button>
                    )}
                    <button type="button" disabled={disabled} className={`${btnSecondary} px-2 py-1`} onClick={() => setDraft(draftFromMemory(item))}>
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      title={item.status === 'active' ? t('ops.memories.archive') : t('ops.memories.restore')}
                      className={`${btnSecondary} px-2 py-1`}
                      onClick={() => void runAction(
                        () => request(`/api/v1/projects/${project.id}/memories/${item.id}`, { method: 'PATCH', body: JSON.stringify({ status: item.status === 'active' ? 'archived' : 'active' }) }),
                        t(item.status === 'active' ? 'ops.toast.memoryArchived' : 'ops.toast.memoryRestored'),
                      )}
                    >
                      {item.status === 'active' ? <Archive size={11} /> : <RotateCcw size={11} />}
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      title={t('ops.common.delete')}
                      className={`${btnDanger} px-2 py-1`}
                      onClick={() => { if (window.confirm(t('ops.memories.confirmDelete', { title: item.title }))) void runAction(() => request(`/api/v1/projects/${project.id}/memories/${item.id}`, { method: 'DELETE' }), t('ops.toast.memoryRemoved')); }}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-slate-200 px-4 py-6 text-center dark:border-slate-700/50">
          <Brain size={18} className="text-slate-300 dark:text-slate-600" />
          <p className="text-xs text-slate-400 dark:text-slate-500">
            {statusFilter === 'active' ? t('ops.memories.emptyActive') : t('ops.memories.emptyArchived')}
          </p>
        </div>
      )}
    </div>
  );
}
