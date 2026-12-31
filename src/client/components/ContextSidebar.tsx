import { FolderGit2, Plus, Search, Server, Settings2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentEngineId, Run } from '../../shared/contracts.js';
import { formatResourceEndpoint, renderResourceIcon } from '../resourceKinds.js';
import { filterSessions, paginateSessions, type SessionModeFilter, type SessionStatusFilter } from '../sessionFilter.js';
import { useOpsHost } from '../host.js';
import { SESSION_PAGE_SIZE, type OpsState } from '../useOpsApp.js';
import { modeName, modeVariant } from '../modeCopy.js';
import { formatTokens } from '../trace.js';
import { Pager } from './Pager.js';
import { btnSecondary, card, eyebrow, hint, input, sectionTitle } from '../styles.js';

const MODE_OPTIONS: readonly SessionModeFilter[] = ['all', 'incident', 'general', 'data'];
const STATUS_OPTIONS: readonly SessionStatusFilter[] = ['all', 'running', 'completed', 'failed'];

export function ContextSidebar({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const host = useOpsHost();
  const variant = modeVariant(ops.activeMode);
  const running = ops.run?.status === 'running';
  const [query, setQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<SessionModeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<SessionStatusFilter>('all');
  const [page, setPage] = useState(1);
  const [pendingDeleteId, setPendingDeleteId] = useState<string>();

  useEffect(() => {
    setQuery('');
    setModeFilter('all');
    setStatusFilter('all');
    setPage(1);
    setPendingDeleteId(undefined);
  }, [ops.selected]);

  useEffect(() => { setPage(1); }, [query, modeFilter, statusFilter]);

  const filteredSessions = useMemo(
    () => filterSessions(ops.projectSessions, { query, mode: modeFilter, status: statusFilter }),
    [ops.projectSessions, query, modeFilter, statusFilter],
  );
  const { items: sessionItems, currentPage, pageCount } = useMemo(
    () => paginateSessions(filteredSessions, page, SESSION_PAGE_SIZE),
    [filteredSessions, page],
  );
  const hasFilter = query.trim().length > 0 || modeFilter !== 'all' || statusFilter !== 'all';

  const statusLabel = (status: Run['status']) =>
    status === 'running' ? t('ops.context.statusRunning')
      : status === 'completed' ? t('ops.context.statusCompleted')
        : status === 'cancelled' ? t('ops.context.statusCancelled')
          : t('ops.context.statusFailed');

  const modeFilterLabel = (value: SessionModeFilter) =>
    value === 'all' ? t('ops.context.filterAll')
      : value === 'incident' ? t('ops.context.sessionModeIncident')
        : value === 'data' ? t('ops.context.sessionModeData')
          : t('ops.context.sessionModeGeneral');

  const statusFilterLabel = (value: SessionStatusFilter) =>
    value === 'all' ? t('ops.context.filterAllStatus')
      : value === 'running' ? t('ops.context.statusRunning')
        : value === 'completed' ? t('ops.context.statusCompleted')
          : t('ops.context.statusFailed');

  return (
    <aside className="order-2 min-w-0 space-y-4 xl:order-1">
      <section className={`${card} p-4`}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <span className={eyebrow}>{t('ops.context.activeProject')}</span>
            <h2 className={`${sectionTitle} mt-0.5`}>{t(`ops.context.repoTitle${variant}`)}</h2>
          </div>
          <span className="flex items-center gap-1.5 font-mono text-[9px] text-slate-400 dark:text-slate-500">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            {t('ops.common.local')}
          </span>
        </div>

        <label className="mt-3 block text-[10px] text-slate-500 dark:text-slate-400" htmlFor="project">{t('ops.context.selectProject')}</label>
        <select
          id="project"
          className={`${input} mt-1.5`}
          disabled={running}
          value={ops.selected}
          onChange={event => {
            ops.setSelected(event.target.value);
            ops.newConversation();
          }}
        >
          <option value="">{t('ops.context.selectProjectPlaceholder')}</option>
          {ops.projects.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>

        {ops.project ? (
          <div className="mt-2 space-y-2">
            {ops.project.repositories.map(repository => (
              <div key={repository.id} className="rounded-lg border border-slate-100 p-2 dark:border-slate-700/40">
                <b className="block truncate text-[11px] font-medium text-slate-700 dark:text-slate-200">{repository.name}</b>
                {repository.description && <p className="mt-0.5 text-[10px] leading-relaxed text-slate-500 dark:text-slate-400">{repository.description}</p>}
                <p className="mt-0.5 break-all font-mono text-[9px] leading-relaxed text-slate-400 dark:text-slate-500">{repository.path}</p>
                {Object.entries(repository.productionCommits ?? {}).length ? Object.entries(repository.productionCommits ?? {}).map(([group, commit]) => (
                  <p key={group} className="mt-0.5 break-all text-[10px] text-slate-500 dark:text-slate-400">
                    {t('ops.repositories.productionCommitGroupValue', { group, commit })}
                  </p>
                )) : (
                  <p className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                    {t('ops.repositories.productionCommitValue', { commit: t('ops.common.notRecorded') })}
                  </p>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-[10px] leading-relaxed text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
            {t(`ops.context.repository${variant}Empty`)}
          </p>
        )}

        <button type="button" className={`${btnSecondary} mt-2.5 w-full`} onClick={ops.openRepositoryManagement}>
          <FolderGit2 size={12} />
          {t('ops.context.manageRepositories')}
        </button>

        <label className="mt-4 block text-[10px] text-slate-500 dark:text-slate-400" htmlFor="engine">
          {t(`ops.context.engine${variant}`)}
        </label>
        <select
          id="engine"
          className={`${input} mt-1.5`}
          disabled={!!ops.run}
          value={ops.engine}
          onChange={event => ops.setEngine(event.target.value as AgentEngineId)}
        >
          <option value="claude">{t('ops.context.engineClaude')}</option>
          <option value="codeai">{t('ops.context.engineCodeai')}</option>
        </select>
        <p className={`${hint} mt-1.5`}>
          {ops.run
            ? t('ops.context.engineBound', { noun: t(`ops.context.engineBoundNoun${variant}`) })
            : ops.engine === 'codeai'
              ? t('ops.context.engineCodeaiHint')
              : t('ops.context.engineDefault', { engine: ops.engineDefault === 'codeai' ? t('ops.context.engineCodeai') : t('ops.context.engineClaude') })}
        </p>

        <label className="mt-4 block text-[10px] text-slate-500 dark:text-slate-400" htmlFor="model-config">
          {t(`ops.context.model${variant}`)}
        </label>
        <select
          id="model-config"
          className={`${input} mt-1.5`}
          disabled={!!ops.run || !ops.modelProfiles.length}
          value={ops.activeModelProfileId}
          onChange={event => void ops.activateModelProfile(event.target.value)}
        >
          {ops.modelProfiles.map(profile => (
            <option key={profile.id} value={profile.id}>{profile.name} · {profile.model}</option>
          ))}
        </select>
        <p className={`${hint} mt-1.5`}>
          {ops.modelProfiles.length
            ? t('ops.context.modelHint', { noun: t(`ops.context.modelHintNoun${variant}`) })
            : t('ops.context.modelNone')}
        </p>
        {!ops.modelProfiles.length && (
          <button
            type="button"
            className={`${btnSecondary} mt-2 w-full`}
            onClick={() => {
              if (host.onOpenModelSettings) host.onOpenModelSettings();
              else ops.setShowModelSettings(true);
            }}
          >
            <Settings2 size={12} />
            {t('ops.onboarding.stepModelCta')}
          </button>
        )}
      </section>

      <section className={`${card} p-4`}>
        <div className="flex items-center justify-between gap-2">
          <h2 className={sectionTitle}>{t(`ops.context.sessions${variant}`)}</h2>
          <button type="button" className={`${btnSecondary} px-2 py-1`} onClick={ops.newConversation}>
            <Plus size={11} />
            {t(`ops.context.newSession${variant}`)}
          </button>
        </div>

        {ops.projectSessions.length > 0 && (
          <div className="mt-2.5 space-y-1.5">
            <div className="relative">
              <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 dark:text-slate-500" />
              <input
                type="search"
                aria-label={t('ops.context.searchSessionsPlaceholder')}
                className={`${input} py-1.5 pl-7 pr-2 text-[11px]`}
                placeholder={t('ops.context.searchSessionsPlaceholder')}
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
            </div>
            {ops.projectSessions.length > 1 && (
              <div className="flex flex-wrap items-center gap-1">
                {MODE_OPTIONS.map(option => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={modeFilter === option}
                    onClick={() => setModeFilter(option)}
                    className={`rounded-md border px-1.5 py-0.5 text-[10px] transition-colors ${
                      modeFilter === option
                        ? 'border-blue-300 bg-blue-50 text-blue-600 dark:border-blue-500/40 dark:bg-blue-500/10 dark:text-blue-400'
                        : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-400'
                    }`}
                  >
                    {modeFilterLabel(option)}
                  </button>
                ))}
                <select
                  aria-label={t('ops.context.filterStatusLabel')}
                  className="ml-auto rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-500 outline-none focus:border-blue-400 dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-400"
                  value={statusFilter}
                  onChange={event => setStatusFilter(event.target.value as SessionStatusFilter)}
                >
                  {STATUS_OPTIONS.map(option => (
                    <option key={option} value={option}>{statusFilterLabel(option)}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}

        <div className="mt-2 space-y-2">
          {sessionItems.map(item => {
            const confirming = pendingDeleteId === item.id;
            return (
            <div
              key={item.id}
              className={`relative rounded-lg border p-2.5 transition-colors ${
                item.id === ops.run?.id
                  ? 'border-blue-300 bg-blue-50/60 dark:border-blue-500/40 dark:bg-blue-500/10'
                  : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700/40 dark:bg-obsidian-900 dark:hover:border-slate-600'
              }`}
            >
              <button
                type="button"
                className="block w-full pr-5 text-left"
                onClick={() => { setPendingDeleteId(undefined); void ops.openConversation(item.id); }}
              >
                <b className="block truncate text-xs font-medium text-slate-700 dark:text-slate-200">{item.symptom}</b>
                <small className="mt-1 block text-[10px] text-slate-400 dark:text-slate-500">
                  {new Date(item.createdAt).toLocaleString()} · {t(`ops.context.sessionMode${modeName(item.mode ?? 'incident')}`)} · {item.environment ?? 'default'} · {statusLabel(item.status)}
                </small>
                {(item.usage.inputTokens + item.usage.outputTokens + item.usage.cacheReadTokens + item.usage.cacheWriteTokens) > 0 && (
                  <small className="mt-0.5 block font-mono text-[9px] text-slate-400 dark:text-slate-500">
                    {t('ops.context.sessionUsage', {
                      input: formatTokens(item.usage.inputTokens),
                      output: formatTokens(item.usage.outputTokens),
                      cache: formatTokens(item.usage.cacheReadTokens + item.usage.cacheWriteTokens),
                    })}
                  </small>
                )}
              </button>
              <button
                type="button"
                aria-label={t('ops.context.deleteSession')}
                title={t('ops.context.deleteSession')}
                disabled={item.status === 'running'}
                className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 dark:text-slate-500 dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
                onClick={() => setPendingDeleteId(confirming ? undefined : item.id)}
              >
                <X size={12} />
              </button>
              {confirming && (
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-rose-200/70 pt-2 dark:border-rose-500/30">
                  <span className="text-[10px] text-rose-600 dark:text-rose-400">{t('ops.context.confirmDeleteSession')}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="rounded-md bg-rose-600 px-2 py-0.5 text-[10px] font-medium text-white transition-colors hover:bg-rose-500"
                      onClick={() => { setPendingDeleteId(undefined); void ops.removeSession(item.id); }}
                    >
                      {t('ops.common.delete')}
                    </button>
                    <button
                      type="button"
                      className="rounded-md border border-slate-200 px-2 py-0.5 text-[10px] text-slate-500 transition-colors hover:bg-slate-50 dark:border-slate-700/50 dark:text-slate-400 dark:hover:bg-slate-700/50"
                      onClick={() => setPendingDeleteId(undefined)}
                    >
                      {t('ops.common.cancel')}
                    </button>
                  </div>
                </div>
              )}
            </div>
            );
          })}
        </div>
        <Pager page={currentPage} pageCount={pageCount} total={filteredSessions.length} onChange={setPage} />
        {!ops.projectSessions.length ? (
          <p className="mt-2 rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
            {t('ops.context.noSessions', { noun: t(`ops.context.noSessionsNoun${variant}`) })}
          </p>
        ) : !filteredSessions.length && hasFilter ? (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-dashed border-slate-200 px-3 py-2 text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
            <span>{t('ops.context.noMatchedSessions')}</span>
            <button
              type="button"
              className="text-blue-600 hover:underline dark:text-blue-400"
              onClick={() => { setQuery(''); setModeFilter('all'); setStatusFilter('all'); }}
            >
              {t('ops.context.clearFilter')}
            </button>
          </div>
        ) : null}
      </section>

      <section className={`${card} p-4`}>
        <span className={eyebrow}>{t('ops.context.sourcesEyebrow')}</span>
        <h2 className={`${sectionTitle} mt-0.5`}>{t('ops.context.sourcesTitle')}</h2>
        <div className="mt-2">
          {ops.environmentResources.length ? ops.environmentResources.map(resource => (
            <div key={resource.id} className="flex items-center gap-2.5 border-b border-slate-100 py-2 last:border-b-0 dark:border-slate-700/40">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-slate-100 text-slate-500 dark:bg-obsidian-700 dark:text-slate-300">
                {renderResourceIcon(resource.kind)}
              </span>
              <div className="min-w-0">
                <b className="block truncate text-xs font-medium text-slate-700 dark:text-slate-200">{resource.name}</b>
                <small className="block truncate font-mono text-[9px] text-slate-400 dark:text-slate-500">
                  {resource.kind.toUpperCase()} · {resource.environment ?? 'default'} · {formatResourceEndpoint(resource, t)} · {t('ops.common.verified')}
                </small>
              </div>
            </div>
          )) : (
            <p className="rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-[10px] leading-relaxed text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
              {t('ops.context.noSources')}
            </p>
          )}
        </div>
        <button type="button" className={`${btnSecondary} mt-2.5 w-full`} onClick={() => { ops.setShowModelSettings(false); ops.setSection('environments'); }}>
          <Server size={12} />
          {t('ops.context.manageEnvironments')}
        </button>
      </section>
    </aside>
  );
}
