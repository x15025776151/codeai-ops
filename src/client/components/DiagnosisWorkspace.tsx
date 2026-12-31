import { ChevronDown, Download, Link2, Loader2, Play, Sparkles, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RUN_MODES, type ConversationTurn, type DiagnosticEvent, type SkillRecommendation } from '../../shared/contracts.js';
import { request } from '../api.js';
import { CollectionTrace } from '../CollectionTrace.js';
import { useOpsHost } from '../host.js';
import { modeName, modeVariant } from '../modeCopy.js';
import { CONTEXT_WINDOW_TOKENS, contextUsage, currentTruncation, formatTokens } from '../trace.js';
import { ContextSidebar } from './ContextSidebar.js';
import { CopyButton } from './CopyButton.js';
import { OnboardingChecklist } from './OnboardingChecklist.js';
import { RunMemoryBar } from './RunMemoryBar.js';
import { ShareRunDialog } from './ShareRunDialog.js';
import { SkillDraftDialog } from './SkillDraftDialog.js';
import { StarterPrompts } from './StarterPrompts.js';
import { TurnReportCard } from './TurnReportCard.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, card, eyebrow, hint, sectionTitle, textarea } from '../styles.js';

const envSelect =
  'h-7 w-auto cursor-pointer appearance-none rounded-lg border border-slate-200 bg-white pl-2.5 pr-7 text-[11px] font-medium text-slate-700 outline-none transition-colors hover:border-slate-300 focus:border-blue-400 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-200 dark:hover:border-slate-600 dark:focus:border-blue-500';

export function DiagnosisWorkspace({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const host = useOpsHost();
  const variant = modeVariant(ops.activeMode);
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
  const turns = ops.run?.turns ?? [];
  const completedRounds = turns.filter(turn => turn.role === 'assistant' && statusOf(turn) === 'completed').length;
  let lastReportTurnIndex = -1;
  turns.forEach((turn, index) => { if (turn.report) lastReportTurnIndex = index; });

  const [skillDraftOpen, setSkillDraftOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [skillRecommendation, setSkillRecommendation] = useState<SkillRecommendation>();
  const [locateRequest, setLocateRequest] = useState<{ evidenceId: string; nonce: number }>();
  const symptomRef = useRef<HTMLTextAreaElement>(null);
  const followupRef = useRef<HTMLTextAreaElement>(null);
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

  function handleShortcutSubmit(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  function handleSelectStarter(prompt: string) {
    ops.setSymptom(prompt);
    requestAnimationFrame(() => symptomRef.current?.focus());
  }

  function handleQuickFollowup(text: string) {
    ops.setFollowup(text);
    requestAnimationFrame(() => {
      followupRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      followupRef.current?.focus();
    });
  }

  function handleLocateEvidence(evidenceId: string) {
    setLocateRequest(previous => ({ evidenceId, nonce: (previous?.nonce ?? 0) + 1 }));
  }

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
              ref={symptomRef}
              id="symptom"
              className={`${textarea} mt-2 min-h-28`}
              required
              minLength={5}
              maxLength={4000}
              placeholder={t(`ops.diagnosis.symptomPlaceholder${variant}`)}
              value={ops.symptom}
              onChange={event => ops.setSymptom(event.target.value)}
              onKeyDown={handleShortcutSubmit}
            />
            <StarterPrompts mode={ops.mode} onSelect={handleSelectStarter} />
            {ops.mode === 'data' && !!ops.project?.dataCatalog?.templates.length && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-medium text-slate-400 dark:text-slate-500">{t('ops.diagnosis.dataTemplatesTitle')}</span>
                {ops.project.dataCatalog.templates.map(tpl => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => handleSelectStarter(t('ops.diagnosis.dataTemplatePrompt', { name: tpl.name, description: tpl.description }))}
                    className="rounded-md border border-blue-200 bg-blue-50/70 px-2 py-0.5 text-[10px] font-medium text-blue-700 transition-colors hover:bg-blue-100 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300 dark:hover:bg-blue-500/20"
                  >
                    {tpl.name}
                  </button>
                ))}
              </div>
            )}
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
                <kbd className="ml-1 hidden rounded bg-blue-500/40 px-1 py-0.5 font-mono text-[9px] text-blue-50 sm:inline">{t('ops.diagnosis.shortcutHint')}</kbd>
              </button>
            </div>
          </form>
        )}

        {!ops.run && <OnboardingChecklist ops={ops} />}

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

        {turns.length ? (
          <section className={`${card} p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className={eyebrow}>{t(`ops.diagnosis.conversation${variant}Eyebrow`)}</span>
                <h2 className={`${sectionTitle} mt-0.5`}>{t('ops.diagnosis.conversationTitle')}</h2>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-md border border-slate-200 px-2 py-1 font-mono text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                  {t('ops.diagnosis.environmentBound', { environment: ops.run?.environment ?? 'default' })}
                </span>
                <span className="rounded-md border border-slate-200 px-2 py-1 font-mono text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                  {t('ops.diagnosis.rounds', { count: completedRounds })}
                </span>
                {usage.contextTokens > 0 && (
                  <span
                    className={`rounded-md border px-2 py-1 font-mono text-[10px] ${usageStyle}`}
                    title={t('ops.diagnosis.contextUsageTitle', { total: formatTokens(usage.contextTokens + usage.outputTokens) })}
                  >
                    {t('ops.diagnosis.contextUsage', { used: formatTokens(usage.contextTokens), max: formatTokens(contextWindow), pct: usagePct })}
                  </span>
                )}
                {ops.run?.id && (
                  <>
                    <CopyButton
                      text=""
                      label={t('ops.diagnosis.copyReport')}
                      onCopy={ops.fetchMarkdownReport}
                      className="px-2 py-1"
                    />
                    <button
                      type="button"
                      onClick={() => void ops.exportMarkdown().then(() => ops.notify(t('ops.toast.reportExported')))}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                    >
                      <Download size={11} />
                      {t('ops.diagnosis.exportMarkdown')}
                    </button>
                    {!running && !host.disableShare && (
                      <button
                        type="button"
                        onClick={() => setShareOpen(true)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                      >
                        <Link2 size={11} />
                        {t('ops.share.button')}
                      </button>
                    )}
                  </>
                )}
                {ops.run?.status === 'completed' && (
                  <button
                    type="button"
                    disabled={ops.busy}
                    title={skillRecommendation?.recommended ? t('ops.diagnosis.skillRecommendTooltip', { reasons: skillRecommendation.reasons.join('；') }) : undefined}
                    onClick={() => setSkillDraftOpen(true)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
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
              {turns.map((turn, index) => (
                <TurnReportCard
                  key={turn.id}
                  turn={turn}
                  mode={ops.activeMode}
                  defaultExpanded={index === lastReportTurnIndex}
                  running={running}
                  submitting={ops.submitting}
                  retryTarget={turns[index - 1]}
                  evidenceById={evidenceById}
                  resourceNameById={resourceNameById}
                  onRetry={id => void ops.retryTurn(id)}
                  onQuickFollowup={handleQuickFollowup}
                  onLocateEvidence={handleLocateEvidence}
                />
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
                  ref={followupRef}
                  aria-label={t('ops.diagnosis.followup')}
                  className={`${textarea} min-h-20`}
                  value={ops.followup}
                  onChange={event => ops.setFollowup(event.target.value)}
                  onKeyDown={handleShortcutSubmit}
                  placeholder={t(`ops.diagnosis.followupPlaceholder${variant}`)}
                  maxLength={4000}
                  required
                />
                <button className={`${btnPrimary} h-8 self-end`} disabled={ops.submitting || !ops.followup.trim()}>
                  {t('ops.diagnosis.followup')}
                  <kbd className="ml-1 hidden rounded bg-blue-500/40 px-1 py-0.5 font-mono text-[9px] text-blue-50 sm:inline">{t('ops.diagnosis.shortcutHint')}</kbd>
                </button>
              </form>
            )}
          </section>
        ) : null}

        <RunMemoryBar ops={ops} />

        <CollectionTrace
          events={ops.events}
          resources={ops.project?.resources ?? []}
          running={running}
          mode={ops.activeMode}
          locateRequest={locateRequest}
        />
      </div>

      <ContextSidebar ops={ops} />
      {skillDraftOpen && ops.run && (
        <SkillDraftDialog
          projectId={ops.run.projectId}
          runId={ops.run.id}
          onClose={() => setSkillDraftOpen(false)}
          onSaved={() => { setSkillDraftOpen(false); ops.notify(t('ops.toast.skillSaved')); void ops.refresh(); }}
        />
      )}
      {shareOpen && ops.run && (
        <ShareRunDialog
          runId={ops.run.id}
          defaultTitle={ops.run.symptom}
          onClose={() => setShareOpen(false)}
          onNotify={ops.notify}
        />
      )}
    </div>
  );
}
