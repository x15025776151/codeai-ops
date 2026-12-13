import { FolderGit2, GitCommitHorizontal, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { OpsState } from '../useOpsApp.js';
import { btnDanger, btnPrimary, btnSecondary, card, cardMuted, eyebrow, input, label } from '../styles.js';

export function RepositoriesPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div>
        <span className={eyebrow}>{t('ops.repositories.eyebrow')}</span>
        <h2 className="mt-0.5 text-lg font-semibold text-slate-800 dark:text-slate-200">{t('ops.repositories.title')}</h2>
        <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.repositories.intro')}</p>
      </div>

      <form onSubmit={ops.addProject} className={`${card} grid grid-cols-1 items-end gap-3 p-4 md:grid-cols-2 xl:grid-cols-[minmax(0,0.8fr)_minmax(0,1.4fr)_minmax(0,0.9fr)_auto]`}>
        <label className="space-y-1.5">
          <span className={label}>{t('ops.repositories.name')}</span>
          <input className={input} placeholder={t('ops.repositories.namePlaceholder')} value={ops.name} onChange={event => ops.setName(event.target.value)} required />
        </label>
        <label className="space-y-1.5">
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
        <button disabled={ops.busy} className={`${btnPrimary} h-9`}>
          {ops.busy ? t('ops.repositories.adding') : t('ops.repositories.add')}
        </button>
      </form>

      <div className="space-y-3">
        {ops.projects.map(item => (
          <article key={item.id} className={`${card} p-4 ${item.id === ops.selected ? 'ring-1 ring-blue-200 dark:ring-blue-500/30' : ''}`}>
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500 dark:bg-obsidian-700 dark:text-slate-300">
                <FolderGit2 size={16} />
              </div>
              <div className="min-w-0 flex-1">
                <b className="block truncate text-sm font-semibold text-slate-800 dark:text-slate-200">{item.name}</b>
                <p className="mt-1 break-all font-mono text-[10px] text-slate-400 dark:text-slate-500">{item.path}</p>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  {t('ops.repositories.productionCommitValue', { commit: item.productionCommit ?? t('ops.common.notRecorded') })}
                </p>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <button className={btnSecondary} onClick={() => { ops.setSelected(item.id); ops.setScan(undefined); }}>{t('ops.common.select')}</button>
              <button disabled={ops.busy} className={btnSecondary} onClick={() => void ops.inspectProject(item.id)}>
                <RefreshCw size={12} />
                {t('ops.repositories.scan')}
              </button>
              <button disabled={ops.busy} className={btnSecondary} onClick={() => ops.setCommitEditor({ id: item.id, value: item.productionCommit ?? '' })}>
                <GitCommitHorizontal size={12} />
                {t('ops.repositories.editProduction')}
              </button>
              <button className={btnDanger} onClick={() => void ops.removeProject(item.id)}>
                <Trash2 size={12} />
                {t('ops.common.remove')}
              </button>
            </div>

            {ops.commitEditor?.id === item.id && (
              <form className="mt-3 flex flex-wrap gap-2" onSubmit={ops.updateProjectCommit}>
                <input
                  autoFocus
                  className={`${input} min-w-44 flex-1`}
                  placeholder={t('ops.repositories.commitPlaceholder')}
                  aria-label={t('ops.repositories.commitAria')}
                  value={ops.commitEditor.value}
                  maxLength={40}
                  onChange={event => ops.setCommitEditor({ id: item.id, value: event.target.value })}
                />
                <button className={btnPrimary} disabled={ops.busy}>{t('ops.common.save')}</button>
                <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => ops.setCommitEditor(undefined)}>{t('ops.common.cancel')}</button>
              </form>
            )}

            {item.id === ops.selected && ops.scan && (
              <div className={`${cardMuted} mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 p-3 text-[11px] text-slate-500 dark:text-slate-400`}>
                <b className="basis-full font-mono text-[10px] text-blue-600 dark:text-blue-400">
                  {t('ops.repositories.head', { commit: ops.scan.commit.slice(0, 8) })}
                </b>
                <span>{ops.scan.stacks.join(' · ') || t('ops.repositories.techStackEmpty')}</span>
                <span>{t('ops.repositories.clues', { count: ops.scan.candidates.length })}</span>
                <span>{t('ops.repositories.services', { services: ops.scan.services.join(' · ') || t('ops.repositories.noServices') })}</span>
                {ops.scan.suggestions.map(suggestion => (
                  <button
                    key={suggestion.kind}
                    type="button"
                    onClick={() => ops.applySuggestion(item.id, suggestion)}
                    className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[10px] text-slate-600 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-300 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                  >
                    {suggestion.kind} · {suggestion.host}:{suggestion.port}
                  </button>
                ))}
              </div>
            )}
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
