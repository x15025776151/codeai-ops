import { ArrowUpRight, FolderGit2, Loader2, MessageSquare, Play, Sparkles, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RUN_MODES, type Report } from '../../shared/contracts.js';
import { CollectionTrace } from '../CollectionTrace.js';
import { ContextSidebar } from './ContextSidebar.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, card, cardMuted, eyebrow, sectionTitle, textarea } from '../styles.js';

const CONFIDENCE_STYLE: Record<Report['findings'][number]['confidence'], string> = {
  high: 'border-emerald-200 text-emerald-600 dark:border-emerald-500/30 dark:text-emerald-400',
  medium: 'border-amber-200 text-amber-600 dark:border-amber-500/30 dark:text-amber-400',
  low: 'border-slate-200 text-slate-500 dark:border-slate-700/50 dark:text-slate-400',
};

export function DiagnosisWorkspace({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const general = ops.general;
  const running = ops.run?.status === 'running';
  const confidenceLabel = (value: Report['findings'][number]['confidence']) =>
    value === 'high' ? t('ops.diagnosis.confidenceHigh') : value === 'medium' ? t('ops.diagnosis.confidenceMedium') : t('ops.diagnosis.confidenceLow');

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0 space-y-4">
        <section className={`${card} flex items-start gap-4 overflow-hidden p-5`}>
          <div className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-400 via-blue-400 to-indigo-400 text-white shadow-sm dark:shadow-none sm:flex">
            <Sparkles size={20} />
          </div>
          <div className="min-w-0">
            <span className={eyebrow}>{general ? t('ops.diagnosis.introGeneralEyebrow') : t('ops.diagnosis.introEyebrow')}</span>
            <h2 className="mt-1 text-lg font-semibold leading-snug text-slate-800 dark:text-slate-200">
              {general ? t('ops.diagnosis.introGeneralTitle') : t('ops.diagnosis.introTitle')}
            </h2>
            <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              {general ? t('ops.diagnosis.introGeneralBody') : t('ops.diagnosis.introBody')}
            </p>
          </div>
        </section>

        {!ops.run && (
          <form className={`${card} p-4`} onSubmit={ops.startDiagnosis}>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700/50 dark:bg-obsidian-900">
              {RUN_MODES.map(item => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={ops.mode === item}
                  onClick={() => ops.setMode(item)}
                  className={`rounded-md px-3 py-1 text-[11px] font-medium transition-colors ${
                    ops.mode === item
                      ? 'bg-white text-blue-600 shadow-sm dark:bg-obsidian-700 dark:text-blue-400'
                      : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {item === 'incident' ? t('ops.diagnosis.modeIncident') : t('ops.diagnosis.modeGeneral')}
                </button>
              ))}
            </div>
            <label htmlFor="symptom" className="mt-4 block text-xs font-medium text-slate-600 dark:text-slate-300">
              {general ? t('ops.diagnosis.symptomLabelGeneral') : t('ops.diagnosis.symptomLabel')}
            </label>
            <textarea
              id="symptom"
              className={`${textarea} mt-2 min-h-28`}
              required
              minLength={5}
              maxLength={4000}
              placeholder={general ? t('ops.diagnosis.symptomPlaceholderGeneral') : t('ops.diagnosis.symptomPlaceholder')}
              value={ops.symptom}
              onChange={event => ops.setSymptom(event.target.value)}
            />
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <label className="flex max-w-xl items-start gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                <input type="checkbox" className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-blue-600" checked={ops.modelConsent} onChange={event => ops.setModelConsent(event.target.checked)} />
                <span>
                  {t('ops.diagnosis.consent', {
                    noun: general ? t('ops.diagnosis.consentNounGeneral') : t('ops.diagnosis.consentNounIncident'),
                    engine: general ? t('ops.diagnosis.consentEngineGeneral') : t('ops.diagnosis.consentEngineIncident'),
                  })}
                </span>
              </label>
              <button className={`${btnPrimary} h-9 shrink-0`} disabled={!ops.project || !ops.modelConsent || ops.busy}>
                <Play size={13} />
                {general ? t('ops.diagnosis.startGeneral') : t('ops.diagnosis.start')}
              </button>
            </div>
          </form>
        )}

        {!ops.projects.length && (
          <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700/40 dark:bg-obsidian-900 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.firstProjectTitle')}</b>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">{t('ops.diagnosis.firstProjectBody')}</p>
            </div>
            <button type="button" className={`${btnPrimary} h-9 shrink-0`} onClick={ops.openRepositoryManagement}>
              <FolderGit2 size={13} />
              {t('ops.diagnosis.goRepositories')}
              <ArrowUpRight size={13} />
            </button>
          </div>
        )}

        {running && (
          <div className="flex items-center gap-2.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300">
            <Loader2 size={13} className="animate-spin" />
            {t('ops.diagnosis.running')}
            <button type="button" className="ml-auto inline-flex items-center gap-1 rounded-md border border-blue-300 px-2 py-1 text-[11px] text-blue-700 transition-colors hover:bg-blue-100 dark:border-blue-500/40 dark:text-blue-300 dark:hover:bg-blue-500/20" onClick={() => void ops.cancel()}>
              <Square size={10} />
              {t('ops.common.cancel')}
            </button>
          </div>
        )}

        {ops.run?.turns?.length ? (
          <section className={`${card} p-4`}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <span className={eyebrow}>{general ? t('ops.diagnosis.conversationGeneralEyebrow') : t('ops.diagnosis.conversationEyebrow')}</span>
                <h2 className={`${sectionTitle} mt-0.5`}>{t('ops.diagnosis.conversationTitle')}</h2>
              </div>
              <span className="rounded-md border border-slate-200 px-2 py-1 font-mono text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                {t('ops.diagnosis.rounds', { count: Math.floor(ops.run.turns.length / 2) })}
              </span>
            </div>
            <div className="mt-3 space-y-3">
              {ops.run.turns.map(turn => (
                <article
                  key={turn.id}
                  className={`rounded-xl border-l-2 px-3 py-2.5 ${
                    turn.role === 'user'
                      ? 'border-blue-400 bg-blue-50/60 dark:border-blue-500 dark:bg-blue-500/10'
                      : 'border-slate-200 bg-slate-50 dark:border-slate-600 dark:bg-obsidian-900'
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                    <MessageSquare size={11} />
                    {turn.role === 'user' ? t('ops.diagnosis.you') : general ? t('ops.diagnosis.agentGeneral') : t('ops.diagnosis.agent')}
                  </span>
                  <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-700 dark:text-slate-300">{turn.content}</p>
                  {turn.report && (
                    <details className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <summary className="cursor-pointer text-blue-600 dark:text-blue-400">{t('ops.diagnosis.viewTurnReport')}</summary>
                      {turn.report.findings.map((finding, index) => (
                        <p key={index} className="mt-1">{finding.cause} · {confidenceLabel(finding.confidence)} · {t('ops.diagnosis.evidenceCount', { count: finding.evidenceIds.length })}</p>
                      ))}
                      {turn.report.gaps.length > 0 && (
                        <>
                          <h3 className="mt-3 text-xs font-semibold text-slate-700 dark:text-slate-200">{general ? t('ops.diagnosis.gapsGeneral') : t('ops.diagnosis.gaps')}</h3>
                          {turn.report.gaps.map((text, index) => <p key={index} className="mt-1">{text}</p>)}
                        </>
                      )}
                      <h3 className="mt-3 text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.nextSteps')}</h3>
                      {turn.report.nextSteps.map((text, index) => <p key={index} className="mt-1">{text}</p>)}
                      {turn.report.changeDrafts.length > 0 && (
                        <>
                          <h3 className="mt-3 text-xs font-semibold text-slate-700 dark:text-slate-200">{general ? t('ops.diagnosis.draftsGeneral') : t('ops.diagnosis.drafts')}</h3>
                          {turn.report.changeDrafts.map((text, index) => <pre key={index} className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-white p-2 font-mono text-[10px] leading-relaxed text-slate-600 dark:bg-obsidian-800 dark:text-slate-300">{text}</pre>)}
                        </>
                      )}
                    </details>
                  )}
                </article>
              ))}
            </div>
            {running ? (
              <div className="mt-3 flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                <Loader2 size={12} className="animate-spin" />
                {t('ops.diagnosis.continuing')}
              </div>
            ) : (
              <form className="mt-3 flex flex-col gap-2" onSubmit={ops.sendFollowup}>
                <textarea
                  aria-label={t('ops.diagnosis.followup')}
                  className={`${textarea} min-h-20`}
                  value={ops.followup}
                  onChange={event => ops.setFollowup(event.target.value)}
                  placeholder={general ? t('ops.diagnosis.followupPlaceholderGeneral') : t('ops.diagnosis.followupPlaceholder')}
                  maxLength={4000}
                  required
                />
                <button className={`${btnPrimary} h-8 self-end`} disabled={ops.busy || !ops.followup.trim()}>{t('ops.diagnosis.followup')}</button>
              </form>
            )}
          </section>
        ) : null}

        {ops.report && (
          <section className={`${card} p-4`}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <span className={eyebrow}>{general ? t('ops.diagnosis.reportGeneralEyebrow') : t('ops.diagnosis.reportEyebrow')}</span>
                <h2 className={`${sectionTitle} mt-0.5`}>{general ? t('ops.diagnosis.reportTitleGeneral') : t('ops.diagnosis.reportTitle')}</h2>
              </div>
              <span className="rounded-md border border-emerald-200 px-2 py-1 font-mono text-[10px] text-emerald-600 dark:border-emerald-500/30 dark:text-emerald-400">
                {running ? t('ops.diagnosis.previousReport') : t('ops.diagnosis.latestReport')}
              </span>
            </div>

            <div className="mt-3 space-y-2">
              {ops.report.findings.map((finding, index) => (
                <article key={`${finding.cause}-${index}`} className={`${cardMuted} p-3`}>
                  <span className={`inline-flex rounded-md border px-1.5 py-0.5 font-mono text-[9px] ${CONFIDENCE_STYLE[finding.confidence]}`}>
                    {confidenceLabel(finding.confidence)}
                  </span>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">{finding.cause}</p>
                  <small className="mt-1 block font-mono text-[10px] text-slate-400 dark:text-slate-500">{t('ops.diagnosis.evidenceCount', { count: finding.evidenceIds.length })}</small>
                </article>
              ))}
            </div>

            {ops.report.gaps.length > 0 && (
              <div className={`${cardMuted} mt-3 p-3`}>
                <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{general ? t('ops.diagnosis.gapsGeneral') : t('ops.diagnosis.gaps')}</h3>
                {ops.report.gaps.map((item, index) => (
                  <p key={index} className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">{item}</p>
                ))}
              </div>
            )}

            <div className={`${cardMuted} mt-3 p-3`}>
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.nextSteps')}</h3>
              {ops.report.nextSteps.map((item, index) => (
                <p key={index} className="mt-1 flex gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  <b className="font-mono text-[10px] text-blue-600 dark:text-blue-400">{String(index + 1).padStart(2, '0')}</b>
                  <span>{item}</span>
                </p>
              ))}
            </div>

            {ops.report.changeDrafts.length > 0 && (
              <div className={`${cardMuted} mt-3 p-3`}>
                <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{general ? t('ops.diagnosis.draftsGeneral') : t('ops.diagnosis.drafts')}</h3>
                {ops.report.changeDrafts.map((item, index) => (
                  <pre key={index} className="mt-2 whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-white p-2 font-mono text-[10px] leading-relaxed text-slate-600 dark:border-slate-700/40 dark:bg-obsidian-800 dark:text-slate-300">{item}</pre>
                ))}
              </div>
            )}
          </section>
        )}

        <CollectionTrace events={ops.events} resources={ops.project?.resources ?? []} running={running} general={general} />
      </div>

      <ContextSidebar ops={ops} />
    </div>
  );
}
