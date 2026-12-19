import { useEffect, useMemo, useState } from 'react';
import { BookOpen, FolderGit2, GitCommitHorizontal, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PROJECT_KNOWLEDGE_MAX, type CbmStatus } from '../../shared/contracts.js';
import { request } from '../api.js';
import type { OpsState } from '../useOpsApp.js';
import { btnDanger, btnPrimary, btnSecondary, card, eyebrow, input, label } from '../styles.js';

export function RepositoriesPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const [cbm, setCbm] = useState<Record<string, CbmStatus>>({});
  const [cbmError, setCbmError] = useState('');
  const repoEntries = useMemo(() => ops.projects.flatMap(project => project.repositories.map(repository => ({ projectId: project.id, repository }))), [ops.projects]);

  async function loadCbmStatus() {
    const loaded = await Promise.all(repoEntries.map(async ({ projectId, repository }) => {
      try {
        const status = await request<CbmStatus>(`/api/v1/projects/${projectId}/repositories/${repository.id}/codebase-memory`);
        return [repository.id, status] as const;
      } catch { return undefined; }
    }));
    const entries = loaded.filter((item): item is readonly [string, CbmStatus] => !!item);
    if (entries.length) setCbm(previous => ({ ...previous, ...Object.fromEntries(entries) }));
  }
  useEffect(() => { void loadCbmStatus(); }, [repoEntries]);
  const cbmRunning = Object.values(cbm).some(status => status.task?.state === 'running');
  useEffect(() => {
    if (!cbmRunning) return;
    const timer = setInterval(() => { void loadCbmStatus(); }, 2000);
    return () => clearInterval(timer);
  }, [cbmRunning, repoEntries]);

  async function indexRepository(projectId: string, repoId: string) {
    setCbmError('');
    try {
      const status = await request<CbmStatus>(`/api/v1/projects/${projectId}/repositories/${repoId}/codebase-memory/index`, { method: 'POST' });
      setCbm(previous => ({ ...previous, [repoId]: status }));
    } catch (reason) { setCbmError(reason instanceof Error ? reason.message : String(reason)); }
  }
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div>
        <span className={eyebrow}>{t('ops.repositories.eyebrow')}</span>
        <h2 className="mt-0.5 text-lg font-semibold text-slate-800 dark:text-slate-200">{t('ops.repositories.title')}</h2>
        <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.repositories.intro')}</p>
      </div>

      <form onSubmit={ops.addRepository} className={`${card} grid grid-cols-1 items-end gap-3 p-4 md:grid-cols-2 xl:grid-cols-3`}>
        <label className="space-y-1.5">
          <span className={label}>{t('ops.repositories.targetProject')}</span>
          <select className={input} value={ops.targetProject} onChange={event => ops.setTargetProject(event.target.value)}>
            <option value="">{t('ops.repositories.newProject')}</option>
            {ops.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        {!ops.targetProject && (
          <label className="space-y-1.5">
            <span className={label}>{t('ops.repositories.projectName')}</span>
            <input className={input} placeholder={t('ops.repositories.projectNamePlaceholder')} value={ops.projectName} onChange={event => ops.setProjectName(event.target.value)} maxLength={120} />
          </label>
        )}
        <label className="space-y-1.5">
          <span className={label}>{t('ops.repositories.name')}</span>
          <input className={input} placeholder={t('ops.repositories.namePlaceholder')} value={ops.name} onChange={event => ops.setName(event.target.value)} required />
        </label>
        <label className="space-y-1.5 md:col-span-2">
          <span className={label}>{t('ops.repositories.path')}</span>
          <div className="flex gap-2">
            <input className={input} placeholder={t('ops.repositories.pathPlaceholder')} value={ops.path} onChange={event => ops.setPath(event.target.value)} required />
            <button type="button" className={`${btnSecondary} shrink-0`} onClick={() => void ops.pickRepositoryDirectory()}>{t('ops.common.browse')}</button>
          </div>
        </label>
        <label className="space-y-1.5">
          <span className={label}>{t('ops.repositories.productionCommit')}</span>
          <input
            className={input}
            placeholder={t('ops.repositories.productionCommitPlaceholder')}
            title={t('ops.repositories.productionCommitTitle')}
            value={ops.productionCommit}
            maxLength={40}
            pattern="[0-9a-fA-F]{7,40}"
            onChange={event => ops.setProductionCommit(event.target.value)}
          />
        </label>
        <label className="space-y-1.5 md:col-span-2">
          <span className={label}>{t('ops.repositories.description')}</span>
          <input className={input} placeholder={t('ops.repositories.descriptionPlaceholder')} value={ops.description} maxLength={500} onChange={event => ops.setDescription(event.target.value)} />
        </label>
        <button disabled={ops.busy} className={`${btnPrimary} h-9`}>
          {ops.busy ? t('ops.repositories.adding') : t('ops.repositories.add')}
        </button>
      </form>

      <div className="space-y-3">
        {cbmError && <p className="text-xs text-rose-600 dark:text-rose-400">{cbmError}</p>}
        {ops.projects.map(item => (
          <article key={item.id} className={`${card} p-4 ${item.id === ops.selected ? 'ring-1 ring-blue-200 dark:ring-blue-500/30' : ''}`}>
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500 dark:bg-obsidian-700 dark:text-slate-300">
                <FolderGit2 size={16} />
              </div>
              <div className="min-w-0 flex-1">
                <b className="block truncate text-sm font-semibold text-slate-800 dark:text-slate-200">{item.name}</b>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">{t('ops.repositories.repoCount', { count: item.repositories.length })}</p>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <button className={btnSecondary} onClick={() => ops.setSelected(item.id)}>{t('ops.common.select')}</button>
                <button className={btnSecondary} onClick={() => ops.setKnowledgeEditor({ projectId: item.id, knowledge: item.knowledge ?? '' })}>
                  <BookOpen size={12} />
                  {t('ops.repositories.editKnowledge')}
                </button>
                <button className={btnDanger} onClick={() => void ops.removeProject(item.id)}>
                  <Trash2 size={12} />
                  {t('ops.common.remove')}
                </button>
              </div>
            </div>

            <div className="mt-3 rounded-lg border border-slate-100 p-3 dark:border-slate-700/40">
              <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400">{t('ops.repositories.knowledge')}</span>
              {ops.knowledgeEditor?.projectId === item.id ? (
                <form className="mt-2 flex flex-col gap-2" onSubmit={ops.updateProjectKnowledge}>
                  <textarea
                    autoFocus
                    className={`${input} min-h-24 resize-y`}
                    maxLength={PROJECT_KNOWLEDGE_MAX}
                    placeholder={t('ops.repositories.knowledgePlaceholder')}
                    aria-label={t('ops.repositories.knowledge')}
                    value={ops.knowledgeEditor.knowledge}
                    onChange={event => ops.setKnowledgeEditor({ ...ops.knowledgeEditor!, knowledge: event.target.value })}
                  />
                  <div className="flex gap-2">
                    <button className={btnPrimary} disabled={ops.busy}>{t('ops.common.save')}</button>
                    <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => ops.setKnowledgeEditor(undefined)}>{t('ops.common.cancel')}</button>
                  </div>
                </form>
              ) : (
                <p className={`mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed ${item.knowledge ? 'text-slate-600 dark:text-slate-300' : 'text-slate-400 dark:text-slate-500'}`}>
                  {item.knowledge || t('ops.repositories.knowledgeEmpty')}
                </p>
              )}
            </div>

            <div className="mt-3 space-y-2">
              {item.repositories.map(repository => {
                const enabled = repository.enabled !== false;
                return (
                <div key={repository.id} className={`rounded-lg border border-slate-100 p-3 dark:border-slate-700/40 ${enabled ? '' : 'opacity-60'}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <b className="flex items-center gap-1.5 truncate text-xs font-semibold text-slate-700 dark:text-slate-200">
                        {repository.name}
                        {!enabled && (
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[9px] font-medium text-slate-500 dark:bg-obsidian-700 dark:text-slate-400">
                            {t('ops.repositories.repositoryDisabled')}
                          </span>
                        )}
                      </b>
                      <p className={`mt-1 text-[11px] leading-relaxed ${repository.description ? 'text-slate-500 dark:text-slate-400' : 'text-slate-400 dark:text-slate-500'}`}>
                        {repository.description || t('ops.repositories.descriptionEmpty')}
                      </p>
                      <p className="mt-1 break-all font-mono text-[10px] text-slate-400 dark:text-slate-500">{repository.path}</p>
                      <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                        {t('ops.repositories.productionCommitValue', { commit: repository.productionCommit ?? t('ops.common.notRecorded') })}
                      </p>
                      {(() => {
                        const status = cbm[repository.id];
                        const running = status?.task?.state === 'running';
                        const failed = status?.task?.state === 'error';
                        return (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            <span className={`text-[11px] ${failed ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500 dark:text-slate-400'}`}>
                              {!status ? t('ops.repositories.cbmLoading')
                                : !status.available ? t('ops.repositories.cbmUnavailable')
                                : running ? t('ops.repositories.cbmIndexing')
                                : status.indexed ? t('ops.repositories.cbmIndexed', { nodes: status.nodeCount ?? 0, edges: status.edgeCount ?? 0 })
                                : t('ops.repositories.cbmNotIndexed')}
                              {failed && status.task?.message ? `: ${status.task.message}` : ''}
                            </span>
                            {status?.available && (
                              <button
                                type="button"
                                disabled={ops.busy || running}
                                className={btnSecondary}
                                onClick={() => void indexRepository(item.id, repository.id)}
                              >
                                {running ? t('ops.repositories.cbmIndexingButton') : status.indexed ? t('ops.repositories.cbmReindex') : t('ops.repositories.cbmIndex')}
                              </button>
                            )}
                            {status && !status.available && status.message && (
                              <span className="text-[10px] text-slate-400 dark:text-slate-500">{status.message}</span>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enabled}
                      aria-label={enabled ? t('ops.repositories.toggleRepositoryOn', { name: repository.name }) : t('ops.repositories.toggleRepositoryOff', { name: repository.name })}
                      title={enabled ? t('ops.repositories.toggleRepositoryOn', { name: repository.name }) : t('ops.repositories.toggleRepositoryOff', { name: repository.name })}
                      disabled={ops.busy}
                      onClick={() => void ops.toggleRepository(item.id, repository.id, !enabled)}
                      className={`relative mt-0.5 h-4 w-7 shrink-0 rounded-full transition-colors disabled:opacity-50 ${enabled ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-600'}`}
                    >
                      <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-all ${enabled ? 'left-3.5' : 'left-0.5'}`} />
                    </button>
                  </div>

                  <div className="mt-2 flex flex-wrap gap-2">
                    <button disabled={ops.busy} className={btnSecondary} onClick={() => ops.setRepoEditor({ projectId: item.id, repoId: repository.id, description: repository.description ?? '', productionCommit: repository.productionCommit ?? '' })}>
                      <GitCommitHorizontal size={12} />
                      {t('ops.repositories.edit')}
                    </button>
                    <button
                      disabled={ops.busy || item.repositories.length <= 1}
                      title={item.repositories.length <= 1 ? t('ops.repositories.lastRepositoryHint') : undefined}
                      className={`${btnDanger} disabled:cursor-not-allowed disabled:opacity-50`}
                      onClick={() => void ops.removeRepository(item.id, repository.id)}
                    >
                      <Trash2 size={12} />
                      {t('ops.repositories.removeRepository')}
                    </button>
                  </div>

                  {ops.repoEditor?.repoId === repository.id && (
                    <form className="mt-3 flex flex-wrap gap-2" onSubmit={ops.updateRepository}>
                      <input
                        autoFocus
                        className={`${input} min-w-48 flex-1`}
                        placeholder={t('ops.repositories.descriptionPlaceholder')}
                        aria-label={t('ops.repositories.description')}
                        value={ops.repoEditor.description}
                        maxLength={500}
                        onChange={event => ops.setRepoEditor({ ...ops.repoEditor!, description: event.target.value })}
                      />
                      <input
                        className={`${input} w-56`}
                        placeholder={t('ops.repositories.commitPlaceholder')}
                        aria-label={t('ops.repositories.commitAria')}
                        value={ops.repoEditor.productionCommit}
                        maxLength={40}
                        onChange={event => ops.setRepoEditor({ ...ops.repoEditor!, productionCommit: event.target.value })}
                      />
                      <button className={btnPrimary} disabled={ops.busy}>{t('ops.common.save')}</button>
                      <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => ops.setRepoEditor(undefined)}>{t('ops.common.cancel')}</button>
                    </form>
                  )}
                </div>
                );
              })}
            </div>
          </article>
        ))}
      </div>
      {!ops.projects.length && (
        <div className="rounded-xl border border-dashed border-slate-200 p-8 text-center text-xs text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
          {t('ops.repositories.empty')}
        </div>
      )}
    </div>
  );
}
