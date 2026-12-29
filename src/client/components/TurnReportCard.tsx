import { CornerDownRight, Crosshair, MessageSquare, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ConversationTurn, Evidence, Report } from '../../shared/contracts.js';
import { cardMuted } from '../styles.js';
import { CopyButton } from './CopyButton.js';
import { MarkdownContent } from './MarkdownContent.js';

const CONFIDENCE_STYLE: Record<Report['findings'][number]['confidence'], string> = {
  high: 'border-emerald-200 text-emerald-600 dark:border-emerald-500/30 dark:text-emerald-400',
  medium: 'border-amber-200 text-amber-600 dark:border-amber-500/30 dark:text-amber-400',
  low: 'border-slate-200 text-slate-500 dark:border-slate-700/50 dark:text-slate-400',
};

function DraftList({ drafts, labels }: {
  drafts: Report['changeDrafts'];
  labels: { target: string; impact: string; verification: string; rollback: string; copyProposal: string };
}) {
  return (
    <>
      {drafts.map((item, index) => typeof item === 'string' ? (
        <div key={index} className="mt-1.5 rounded-lg border border-slate-200 bg-white p-2 dark:border-slate-700/40 dark:bg-obsidian-800">
          <div className="mb-1 flex justify-end">
            <CopyButton text={item} label={labels.copyProposal} />
          </div>
          <pre className="whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-slate-600 dark:text-slate-300">{item}</pre>
        </div>
      ) : (
        <div key={index} className="mt-1.5 space-y-1 rounded-lg border border-slate-200 bg-white p-2 text-[10px] leading-relaxed text-slate-600 dark:border-slate-700/40 dark:bg-obsidian-800 dark:text-slate-300">
          <div className="flex items-start justify-between gap-2">
            <b className="min-w-0 text-slate-700 dark:text-slate-200">{item.title}</b>
            <CopyButton text={item.proposal} label={labels.copyProposal} className="shrink-0" />
          </div>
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

function NextStepList({ steps, running, followupLabel, onQuickFollowup }: {
  steps: string[];
  running: boolean;
  followupLabel: string;
  onQuickFollowup?: (text: string) => void;
}) {
  return (
    <>
      {steps.map((item, index) => (
        <div key={index} className="mt-1.5 flex items-start gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
          <b className="mt-0.5 font-mono text-[10px] text-blue-600 dark:text-blue-400">{String(index + 1).padStart(2, '0')}</b>
          <span className="min-w-0 flex-1">{item}</span>
          {onQuickFollowup && (
            <button
              type="button"
              disabled={running}
              onClick={() => onQuickFollowup(item)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 disabled:opacity-50 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
            >
              <CornerDownRight size={10} />
              {followupLabel}
            </button>
          )}
        </div>
      ))}
    </>
  );
}

/** 单轮对话与结构化报告渲染：支持 Markdown、最新轮默认展开、一键复制、快捷追问与证据轨迹联动。 */
export function TurnReportCard({
  turn, variant, isIncident, defaultExpanded, running, submitting, retryTarget,
  evidenceById, resourceNameById, onRetry, onQuickFollowup, onLocateEvidence,
}: {
  turn: ConversationTurn;
  variant: string;
  isIncident: boolean;
  defaultExpanded: boolean;
  running: boolean;
  submitting: boolean;
  retryTarget?: ConversationTurn;
  evidenceById: Map<string, Evidence>;
  resourceNameById: Map<string, string>;
  onRetry: (userTurnId: string) => void;
  onQuickFollowup?: (text: string) => void;
  onLocateEvidence?: (evidenceId: string) => void;
}) {
  const { t } = useTranslation();
  const failed = turn.role === 'assistant' && (turn.status === 'failed' || turn.status === 'cancelled');
  const confidenceLabel = (value: Report['findings'][number]['confidence']) =>
    value === 'high' ? t('ops.diagnosis.confidenceHigh') : value === 'medium' ? t('ops.diagnosis.confidenceMedium') : t('ops.diagnosis.confidenceLow');
  const draftLabels = {
    target: t('ops.diagnosis.draftTarget'),
    impact: t('ops.diagnosis.draftImpact'),
    verification: t('ops.diagnosis.draftVerification'),
    rollback: t('ops.diagnosis.draftRollback'),
    copyProposal: t('ops.diagnosis.copyProposal'),
  };

  return (
    <article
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

      {turn.role === 'user' || failed ? (
        <p className={`mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed ${failed ? 'text-red-700 dark:text-red-300' : 'text-slate-700 dark:text-slate-300'}`}>
          {failed ? (turn.error ?? turn.content) : turn.content}
        </p>
      ) : (
        <MarkdownContent content={turn.content} className="mt-1" />
      )}

      {failed && (
        <div className="mt-2 flex items-center gap-2">
          <span className="text-[11px] text-red-600 dark:text-red-400">
            {turn.status === 'failed' ? t('ops.diagnosis.turnFailed') : t('ops.diagnosis.turnCancelled')}
          </span>
          {retryTarget && (
            <button
              type="button"
              disabled={submitting || running}
              onClick={() => onRetry(retryTarget.id)}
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
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold tracking-wide text-blue-600 dark:text-blue-400">{t('ops.diagnosis.conclusion')}</span>
            <CopyButton text={turn.report.summary} label={t('ops.diagnosis.copySummary')} className="bg-white/80 dark:bg-obsidian-800/80" />
          </div>
          <MarkdownContent content={turn.report.summary} className="mt-1" />
        </div>
      )}

      {turn.report && isIncident && (turn.report.changeDrafts.length > 0 || turn.report.nextSteps.length > 0) && (
        <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 dark:border-emerald-500/30 dark:bg-emerald-500/10">
          <span className="text-[10px] font-semibold tracking-wide text-emerald-700 dark:text-emerald-400">{t('ops.diagnosis.remediation')}</span>
          {turn.report.changeDrafts.length > 0 && (
            <div className="mt-1.5">
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.drafts')}</h3>
              <DraftList drafts={turn.report.changeDrafts} labels={draftLabels} />
            </div>
          )}
          {turn.report.nextSteps.length > 0 && (
            <div className="mt-2">
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.nextSteps')}</h3>
              <NextStepList
                steps={turn.report.nextSteps}
                running={running}
                followupLabel={t('ops.diagnosis.quickFollowup')}
                onQuickFollowup={onQuickFollowup}
              />
            </div>
          )}
        </div>
      )}

      {turn.report && (
        <details open={defaultExpanded} className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
          <summary className="cursor-pointer select-none text-blue-600 dark:text-blue-400">{t('ops.diagnosis.viewTurnReport')}</summary>
          <div className="mt-2 space-y-2">
            {turn.report.findings.map((finding, index) => (
              <article key={index} className={`${cardMuted} p-3`}>
                <span className={`inline-flex rounded-md border px-1.5 py-0.5 font-mono text-[9px] ${CONFIDENCE_STYLE[finding.confidence]}`}>
                  {confidenceLabel(finding.confidence)}
                </span>
                {finding.title && <b className="mt-1.5 block text-xs font-semibold leading-snug text-slate-800 dark:text-slate-200">{finding.title}</b>}
                <MarkdownContent content={finding.cause} className={finding.title ? 'mt-1' : 'mt-1.5'} />
                {finding.evidenceIds.length > 0 ? (
                  <details className="mt-1.5">
                    <summary className="cursor-pointer font-mono text-[10px] text-slate-400 dark:text-slate-500">
                      {t('ops.diagnosis.evidenceCount', { count: finding.evidenceIds.length })}
                    </summary>
                    <div className="mt-1.5 space-y-1.5">
                      {finding.evidenceIds.map(id => {
                        const evidence = evidenceById.get(id);
                        return evidence ? (
                          <div key={id} className="rounded-md border border-slate-200 bg-white p-2 dark:border-slate-700/40 dark:bg-obsidian-800">
                            <div className="flex items-center justify-between gap-2">
                              <b className="min-w-0 truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                                {`${evidence.operation}${evidence.resourceId ? ` · ${resourceNameById.get(evidence.resourceId) ?? evidence.resourceId}` : ''}`}
                              </b>
                              <div className="flex shrink-0 items-center gap-1">
                                {onLocateEvidence && (
                                  <button
                                    type="button"
                                    onClick={() => onLocateEvidence(id)}
                                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                                  >
                                    <Crosshair size={10} />
                                    {t('ops.diagnosis.locateInTrace')}
                                  </button>
                                )}
                                <CopyButton text={evidence.excerpt} iconOnly />
                              </div>
                            </div>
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
              {turn.report.gaps.map((text, index) => (
                <div key={index} className="mt-1.5 flex items-start gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  <span className="min-w-0 flex-1">{text}</span>
                  {onQuickFollowup && (
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => onQuickFollowup(text)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 disabled:opacity-50 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                    >
                      <CornerDownRight size={10} />
                      {t('ops.diagnosis.quickFollowup')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {!isIncident && turn.report.nextSteps.length > 0 && (
            <div className={`${cardMuted} mt-2 p-3`}>
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('ops.diagnosis.nextSteps')}</h3>
              <NextStepList
                steps={turn.report.nextSteps}
                running={running}
                followupLabel={t('ops.diagnosis.quickFollowup')}
                onQuickFollowup={onQuickFollowup}
              />
            </div>
          )}

          {!isIncident && turn.report.changeDrafts.length > 0 && (
            <div className={`${cardMuted} mt-2 p-3`}>
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t(`ops.diagnosis.drafts${variant}`)}</h3>
              <DraftList drafts={turn.report.changeDrafts} labels={draftLabels} />
            </div>
          )}
        </details>
      )}
    </article>
  );
}
