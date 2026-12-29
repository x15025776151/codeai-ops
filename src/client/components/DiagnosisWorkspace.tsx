import { ArrowUpRight, ChevronDown, Download, FolderGit2, Loader2, MessageSquare, Play, RotateCcw, Sparkles, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RUN_MODES, type ConversationTurn, type DiagnosticEvent, type Report, type SkillRecommendation } from '../../shared/contracts.js';
import { request } from '../api.js';
import { CollectionTrace } from '../CollectionTrace.js';
import { modeName, modeVariant } from '../modeCopy.js';
import { CONTEXT_WINDOW_TOKENS, contextUsage, currentTruncation, formatTokens } from '../trace.js';
import { ContextSidebar } from './ContextSidebar.js';
import { SkillDraftDialog } from './SkillDraftDialog.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, card, cardMuted, eyebrow, hint, sectionTitle, textarea } from '../styles.js';

const CONFIDENCE_STYLE: Record<Report['findings'][number]['confidence'], string> = {
  high: 'border-emerald-200 text-emerald-600 dark:border-emerald-500/30 dark:text-emerald-400',
  medium: 'border-amber-200 text-amber-600 dark:border-amber-500/30 dark:text-amber-400',
  low: 'border-slate-200 text-slate-500 dark:border-slate-700/50 dark:text-slate-400',
};

const envSelect =
  'h-7 w-auto cursor-pointer appearance-none rounded-lg border border-slate-200 bg-white pl-2.5 pr-7 text-[11px] font-medium text-slate-700 outline-none transition-colors hover:border-slate-300 focus:border-blue-400 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-200 dark:hover:border-slate-600 dark:focus:border-blue-500';

function DraftList({ drafts, labels }: {
  drafts: Report['changeDrafts'];
  labels: { target: string; impact: string; verification: string; rollback: string };
}) {
  return (
    <>
      {drafts.map((item, index) => typeof item === 'string' ? (
        <pre key={index} className="mt-1 whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-white p-2 font-mono text-[10px] leading-relaxed text-slate-600 dark:border-slate-700/40 dark:bg-obsidian-800 dark:text-slate-300">{item}</pre>
      ) : (
        <div key={index} className="mt-1 space-y-1 rounded-lg border border-slate-200 bg-white p-2 text-[10px] leading-relaxed text-slate-600 dark:border-slate-700/40 dark:bg-obsidian-800 dark:text-slate-300">
          <b className="block text-slate-700 dark:text-slate-200">{item.title}</b>
          <p><b className="text-slate-700 dark:text-slate-200">{labels.target}: </b>{item.target}</p>
          <pre className="whitespace-pre-wrap break-words rounded border border-slate-200 bg-slate-50 p-1.5 font-mono dark:border-slate-700/40 dark:bg-obsidian-900">{item.proposal}</pre>
          <p><b className="text-slate-700 dark:text-slate-200">{labels.impact}: </b>{item.impact}</p>
          <p><b className="text-slate-700 dark:text-slate-200">{labels.verification}: </b>{item.verification}</p>
          <p><b className="text-slate-700 dark:text-slate-200">{labels.rollback}: </b>{item.rollback}</p>
        </div>
      ))}
    </>
  );
}

function NextStepList({ steps }: { steps: string[] }) {
  return (
    <>
      {steps.map((item, index) => (
        <p key={index} className="mt-1 flex gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
          <b className="font-mono text-[10px] text-blue-600 dark:text-blue-400">{String(index + 1).padStart(2, '0')}</b>
          <span>{item}</span>
        </p>
      ))}
    </>
  );
}

export function DiagnosisWorkspace({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const variant = modeVariant(ops.activeMode);
  const isIncident = ops.activeMode === 'incident';
  const modeLabel = modeName(ops.activeMode);
  const running = ops.run?.status === 'running';
  const usage = contextUsage(ops.events);
  const contextWindow = ops.modelConfig.contextWindow || CONTEXT_WINDOW_TOKENS;
  const usagePct = Math.min(100, Math.round((usage.contextTokens / contextWindow) * 100));
  const usageStyle = usagePct >= 85
    ? 'border-rose-200 text-rose-600 dark:border-rose-500/30 dark:text-rose-400'
    : usagePct >= 60
      ? 'border-amber-200 text-amber-600 dark:border-amber-500/30 dark:text-amber-400'
      : 'border-slate-200 text-slate-400 dark:border-slate-700/50 dark:text-slate-500';
  const confidenceLabel = (value: Report['findings'][number]['confidence']) =>
    value === 'high' ? t('ops.diagnosis.confidenceHigh') : value === 'medium' ? t('ops.diagnosis.confidenceMedium') : t('ops.diagnosis.confidenceLow');
  const resourceNameById = new Map((ops.project?.resources ?? []).map(resource => [resource.id, resource.name]));
  const evidenceById = new Map(ops.events
    .filter((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence')
    .map(event => [event.evidence.id, event.evidence]));
  const truncation = currentTruncation(ops.events);
  const truncationParts = truncation
    ? [
        ...(truncation.turns > 0 ? [t('ops.diagnosis.contextTruncatedTurns', { turns: truncation.turns })] : []),
        ...(truncation.evidence > 0 ? [t('ops.diagnosis.contextTruncatedEvidence', { evidence: truncation.evidence })] : []),
      ]
    : [];
  const statusOf = (turn: ConversationTurn) => turn.status ?? 'completed';
  const completedRounds = (ops.run?.turns ?? []).filter(turn => turn.role === 'assistant' && statusOf(turn) === 'completed').length;
  const [skillDraftOpen, setSkillDraftOpen] = useState(false);
  const [skillRecommendation, setSkillRecommendation] = useState<SkillRecommendation>();
  const runId = ops.run?.id;
  const runStatus = ops.run?.status;
  // 已完成会话拉取确定性沉淀推荐（纯规则计算，不调模型）；失败静默降级为不显示徽标。
  useEffect(() => {
    if (!runId || runStatus !== 'completed') { setSkillRecommendation(undefined); return; }
    let cancelled = false;
    request<SkillRecommendation>(`/api/v1/runs/${runId}/skill-recommendation`)
      .then(value => { if (!cancelled) setSkillRecommendation(value); })
      .catch(() => { if (!cancelled) setSkillRecommendation(undefined); });
    return () => { cancelled = true; };
  }, [runId, runStatus]);

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <div className="order-1 min-w-0 space-y-4 xl:order-2">
        <section className={`${card} flex items-start gap-4 overflow-hidden p-5`}>
          <div className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-400 via-blue-400 to-indigo-400 text-white shadow-sm dark:shadow-none sm:flex">
            <Sparkles size={20} />
          </div>
          <div className="min-w-0">
            <span className={eyebrow}>{t(`ops.diagnosis.intro${variant}Eyebrow`)}</span>
            <h2 className="mt-1 text-lg font-semibold leading-snug text-slate-800 dark:text-slate-200">
              {t(`ops.diagnosis.intro${variant}Title`)}
            </h2>
            <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              {t(`ops.diagnosis.intro${variant}Body`)}
            </p>
          </div>
        </section>

        {!ops.run && (
          <form className={`${card} p-4`} onSubmit={ops.startDiagnosis}>
            <div className="flex flex-wrap items-center gap-3">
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
                    {item === 'incident' ? t('ops.diagnosis.modeIncident') : item === 'data' ? t('ops.diagnosis.modeData') : t('ops.diagnosis.modeGeneral')}
                  </button>
                ))}
              </div>
              {!!ops.projectEnvironments.length && (
                <label className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400" htmlFor="diagnosis-environment">
                  {t('ops.diagnosis.environmentLabel')}
                  <span className="relative inline-flex items-center">
                    <select
                      id="diagnosis-environment"
                      className={envSelect}
                      value={ops.environment}
                      onChange={event => ops.setEnvironment(event.target.value)}
                    >
                      {ops.projectEnvironments.map(group => <option key={group} value={group}>{group}</option>)}
                    </select>
                    <ChevronDown size={12} className="pointer-events-none absolute right-2 text-slate-400 dark:text-slate-500" aria-hidden="true" />
                  </span>
                </label>
              )}
            </div>
            {!!ops.projectEnvironments.length && (
              <p className={`${hint} mt-1.5`}>{t('ops.diagnosis.environmentHelp')}</p>
            )}
            <label htmlFor="symptom" className="mt-4 block text-xs font-medium text-slate-600 dark:text-slate-300">
              {t(`ops.diagnosis.symptomLabel${variant}`)}
            </label>
            <textarea
              id="symptom"
              className={`${textarea} mt-2 min-h-28`}
              required
              minLength={5}
              maxLength={4000}
              placeholder={t(`ops.diagnosis.symptomPlaceholder${variant}`)}
              value={ops.symptom}
              onChange={event => ops.setSymptom(event.target.value)}
            />
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <label className="flex max-w-xl items-start gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                <input type="checkbox" className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-blue-600" checked={ops.modelConsent} onChange={event => ops.setModelConsent(event.target.checked)} />
                <span>
                  {t('ops.diagnosis.consent', {
                    noun: t(`ops.diagnosis.consentNoun${modeLabel}`),
                    engine: t(`ops.diagnosis.consentEngine${modeLabel}`),
                  })}
                </span>
              </label>
              <button className={`${btnPrimary} h-9 shrink-0`} disabled={!ops.project || !ops.modelConsent || ops.starting}>
                <Play size={13} />
                {t(`ops.diagnosis.start${variant}`)}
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

        {truncationParts.length > 0 && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            <span className="min-w-0 break-words">
              {t('ops.diagnosis.contextTruncated', { items: truncationParts.join(' / ') })}
            </span>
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
                <span className={eyebrow}>{t(`ops.diagnosis.conversation${variant}Eyebrow`)}</span>
                <h2 className={`${sectionTitle} mt-0.5`}>{t('ops.diagnosis.conversationTitle')}</h2>
              </div>
              <div className="flex items-center">
                <span className="rounded-md border border-slate-200 px-2 py-1 font-mono text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                  {t('ops.diagnosis.environmentBound', { environment: ops.run.environment ?? 'default' })}
                </span>
                <span className="ml-2 rounded-md border border-slate-200 px-2 py-1 font-mono text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                  {t('ops.diagnosis.rounds', { count: completedRounds })}
                </span>
                {usage.contextTokens > 0 && (
                  <span
                    className={`ml-2 rounded-md border px-2 py-1 font-mono text-[10px] ${usageStyle}`}
                    title={t('ops.diagnosis.contextUsageTitle', { total: formatTokens(usage.contextTokens + usage.outputTokens) })}
                  >
                    {t('ops.diagnosis.contextUsage', { used: formatTokens(usage.contextTokens), max: formatTokens(contextWindow), pct: usagePct })}
                  </span>
                )}
                {ops.run?.id && (
                  <button
                    type="button"
                    onClick={() => void ops.exportMarkdown()}
                    className="ml-2 inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                  >
                    <Download size={11} />
                    {t('ops.diagnosis.exportMarkdown')}
                  </button>
                )}
                {ops.run?.status === 'completed' && (
                  <button
                    type="button"
                    disabled={ops.busy}
                    title={skillRecommendation?.recommended ? t('ops.diagnosis.skillRecommendTooltip', { reasons: skillRecommendation.reasons.join('；') }) : undefined}
                    onClick={() => setSkillDraftOpen(true)}
                    className="ml-2 inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                  >
                    <Sparkles size={11} />
                    {t('ops.diagnosis.saveAsSkill')}
                    {skillRecommendation?.recommended && (
                      <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:bg-amber-500/10 dark:text-amber-400">
                        {t('ops.diagnosis.skillRecommendBadge')}
                      </span>
                    )}
                  </button>
                )}
              </div>
            </div>
            <div className="mt-3 space-y-3">
              {ops.run.turns.map((turn, index) => {
                const failed = turn.role === 'assistant' && (turn.status === 'failed' || turn.status === 'cancelled');
                const retryTarget = failed ? ops.run?.turns?.[index - 1] : undefined;
                return (
                <article
                  key={turn.id}
                  className={`rounded-xl border-l-2 px-3 py-2.5 ${
                    turn.role === 'user'
                      ? 'border-blue-400 bg-blue-50/60 dark:border-blue-500 dark:bg-blue-500/10'
                      : failed
                        ? 'border-red-300 bg-red-50/60 dark:border-red-500/40 dark:bg-red-500/10'
                        : 'border-slate-200 bg-slate-50 dark:border-slate-600 dark:bg-obsidian-900'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    <span className={`flex items-center gap-1.5 text-[10px] font-medium ${failed ? 'text-red-600 dark:text-red-400' : 'text-blue-600 dark:text-blue-400'}`}>
                      <MessageSquare size={11} />
                      {turn.role === 'user' ? t('ops.diagnosis.you') : t(`ops.diagnosis.agent${variant}`)}
                    </span>
                    <time className="ml-auto font-mono text-[10px] text-slate-400 dark:text-slate-500" dateTime={turn.at} title={new Date(turn.at).toLocaleString()}>
                      {new Date(turn.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </time>
                  </div>
                  <p className={`mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed ${failed ? 'text-red-700 dark:text-red-300' : 'text-slate-700 dark:text-slate-300'}`}>{failed ? (turn.error ?? turn.content) : turn.content}</p>
                  {failed && (
                    <div className="mt-2 flex items-center gap-2">
                      <span className="text-[11px] text-red-600 dark:text-red-400">{turn.status === 'failed' ? t('ops.diagnosis.turnFailed') : t('ops.diagnosis.turnCancelled')}</span>
                      {retryTarget && (
                        <button
                          type="button"
                          disabled={ops.submitting || running}
                          onClick={() => void ops.retryTurn(retryTarget.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-red-300 px-2 py-0.5 text-[10px] text-red-600 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-500/20"
                        >
                          <RotateCcw size={10} />
                          {t('ops.diagnosis.retry')}
                        </button>
                      )}
                    </div>
                  )}
                  {turn.report?.summary && (
                    <div className="mt-2 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 dark:border-blue-500/30 dark:bg-blue-500/10">
                      <span className="text-[10px] font-semibold tracking-wide text-blue-600 dark:text-blue-400">{t('ops.diagnosis.conclusion')}</span>
                      <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-700 dark:text-slate-200">{turn.report.summary}</p>
                    </div>
                  )}
                  {turn.report && isIncident && (turn.report.changeDrafts.length > 0 || turn.report.nextSteps.length > 0) && (
                    <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 dark:border-emerald-500/30 dark:bg-emerald-500/10">
                      <span className="text-[10px] font-semibold tracking-wide text-emerald-700 dark:text-emerald-400">{t('ops.diagnosis.remediation')}</span>
                      {turn.report.changeDrafts.length > 0 && (
                        <div className="mt-1.5">
                          <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.drafts')}</h3>
                          <DraftList
                            drafts={turn.report.changeDrafts}
                            labels={{
                              target: t('ops.diagnosis.draftTarget'),
                              impact: t('ops.diagnosis.draftImpact'),
                              verification: t('ops.diagnosis.draftVerification'),
                              rollback: t('ops.diagnosis.draftRollback'),
                            }}
                          />
                        </div>
                      )}
                      {turn.report.nextSteps.length > 0 && (
                        <div className="mt-2">
                          <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.nextSteps')}</h3>
                          <NextStepList steps={turn.report.nextSteps} />
                        </div>
                      )}
                    </div>
                  )}
                  {turn.report && (
                    <details className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <summary className="cursor-pointer text-blue-600 dark:text-blue-400">{t('ops.diagnosis.viewTurnReport')}</summary>
                      <div className="mt-2 space-y-2">
                        {turn.report.findings.map((finding, index) => (
                          <article key={index} className={`${cardMuted} p-3`}>
                            <span className={`inline-flex rounded-md border px-1.5 py-0.5 font-mono text-[9px] ${CONFIDENCE_STYLE[finding.confidence]}`}>
                              {confidenceLabel(finding.confidence)}
                            </span>
                            {finding.title && <b className="mt-1.5 block text-xs font-semibold leading-snug text-slate-800 dark:text-slate-200">{finding.title}</b>}
                            <p className={`${finding.title ? 'mt-1' : 'mt-1.5'} text-xs leading-relaxed text-slate-700 dark:text-slate-300`}>{finding.cause}</p>
                            {finding.evidenceIds.length > 0 ? (
                              <details className="mt-1.5">
                                <summary className="cursor-pointer font-mono text-[10px] text-slate-400 dark:text-slate-500">{t('ops.diagnosis.evidenceCount', { count: finding.evidenceIds.length })}</summary>
                                <div className="mt-1.5 space-y-1.5">
                                  {finding.evidenceIds.map(id => {
                                    const evidence = evidenceById.get(id);
                                    return evidence ? (
                                      <div key={id} className="rounded-md border border-slate-200 bg-white p-1.5 dark:border-slate-700/40 dark:bg-obsidian-800">
                                        <b className="block font-mono text-[10px] text-slate-500 dark:text-slate-400">{`${evidence.operation}${evidence.resourceId ? ` · ${resourceNameById.get(evidence.resourceId) ?? evidence.resourceId}` : ''}`}</b>
                                        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-slate-600 dark:text-slate-300">{evidence.excerpt}</pre>
                                      </div>
                                    ) : null;
                                  })}
                                </div>
                              </details>
                            ) : (
                              <small className="mt-1 block font-mono text-[10px] text-slate-400 dark:text-slate-500">{t('ops.diagnosis.evidenceCount', { count: 0 })}</small>
                            )}
                          </article>
                        ))}
                      </div>
                      {turn.report.gaps.length > 0 && (
                        <div className={`${cardMuted} mt-2 p-3`}>
                          <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t(`ops.diagnosis.gaps${variant}`)}</h3>
                          {turn.report.gaps.map((text, index) => <p key={index} className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">{text}</p>)}
                        </div>
                      )}
                      {!isIncident && (
                        <div className={`${cardMuted} mt-2 p-3`}>
                          <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.nextSteps')}</h3>
                          <NextStepList steps={turn.report.nextSteps} />
                        </div>
                      )}
                      {!isIncident && turn.report.changeDrafts.length > 0 && (
                        <div className={`${cardMuted} mt-2 p-3`}>
                          <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t(`ops.diagnosis.drafts${variant}`)}</h3>
                          <DraftList
                            drafts={turn.report.changeDrafts}
                            labels={{
                              target: t('ops.diagnosis.draftTarget'),
                              impact: t('ops.diagnosis.draftImpact'),
                              verification: t('ops.diagnosis.draftVerification'),
                              rollback: t('ops.diagnosis.draftRollback'),
                            }}
                          />
                        </div>
                      )}
                    </details>
                  )}
                </article>
                );
              })}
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
                  placeholder={t(`ops.diagnosis.followupPlaceholder${variant}`)}
                  maxLength={4000}
                  required
                />
                <button className={`${btnPrimary} h-8 self-end`} disabled={ops.submitting || !ops.followup.trim()}>{t('ops.diagnosis.followup')}</button>
              </form>
            )}
          </section>
        ) : null}

        <CollectionTrace events={ops.events} resources={ops.project?.resources ?? []} running={running} mode={ops.activeMode} />
      </div>

      <ContextSidebar ops={ops} />
      {skillDraftOpen && ops.run && (
        <SkillDraftDialog
          projectId={ops.run.projectId}
          runId={ops.run.id}
          onClose={() => setSkillDraftOpen(false)}
          onSaved={() => { setSkillDraftOpen(false); void ops.refresh(); }}
        />
      )}
    </div>
  );
}
