import { useEffect, useState } from 'react';
import { ExternalLink, Link2, Loader2, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SHARE_EXPIRY_PRESETS, type RunShareSummary, type ShareExpiryPreset } from '../../shared/contracts.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';
import { useOpsHost } from '../host.js';
import { btnPrimary, btnSecondary, cardMuted, eyebrow, hint, input, label } from '../styles.js';
import { CopyButton } from './CopyButton.js';

export function ShareRunDialog({ runId, defaultTitle, onClose, onNotify }: {
  runId: string;
  defaultTitle: string;
  onClose: () => void;
  onNotify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const host = useOpsHost();
  const [shares, setShares] = useState<RunShareSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [expiresIn, setExpiresIn] = useState<ShareExpiryPreset>('7d');
  const [includeEvidence, setIncludeEvidence] = useState(true);
  const [title, setTitle] = useState(defaultTitle.slice(0, 120));
  const [latest, setLatest] = useState<RunShareSummary>();

  const buildUrl = (token: string) => host.buildShareUrl
    ? host.buildShareUrl(token)
    : `${window.location.origin}/share/${token}`;

  async function refreshShares() {
    setLoading(true);
    try {
      const list = await request<RunShareSummary[]>(`/api/v1/runs/${runId}/shares`);
      setShares(list);
      setError('');
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refreshShares(); }, [runId]);

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const created = await request<RunShareSummary>(`/api/v1/runs/${runId}/shares`, {
        method: 'POST',
        body: JSON.stringify({
          expiresIn,
          includeEvidence,
          ...(title.trim() ? { title: title.trim() } : {}),
        }),
      });
      setLatest(created);
      setShares(prev => [created, ...prev]);
      onNotify(t('ops.share.createdToast'));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRevoke(shareId: string) {
    setError('');
    try {
      await request<void>(`/api/v1/runs/${runId}/shares/${shareId}`, { method: 'DELETE' });
      setShares(prev => prev.filter(item => item.id !== shareId));
      if (latest?.id === shareId) setLatest(undefined);
      onNotify(t('ops.share.revokedToast'));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs" role="dialog" aria-modal="true" aria-label={t('ops.share.dialogTitle')}>
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl dark:border-slate-700/50 dark:bg-obsidian-800 dark:shadow-none">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5 dark:border-slate-700/40">
          <div>
            <span className={eyebrow}>{t('ops.share.eyebrow')}</span>
            <h2 className="mt-0.5 text-sm font-semibold text-slate-800 dark:text-slate-100">{t('ops.share.dialogTitle')}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label={t('ops.common.close')} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700/50 dark:hover:text-slate-200">
            <X size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <p className={hint}>{t('ops.share.securityNote')}</p>

          <form onSubmit={e => void handleCreate(e)} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-700/40 dark:bg-obsidian-900">
            <label className={`${label} block space-y-1.5`}>
              <span>{t('ops.share.titleLabel')}</span>
              <input className={input} value={title} maxLength={200} onChange={e => setTitle(e.target.value)} placeholder={defaultTitle} />
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={`${label} space-y-1.5`}>
                <span>{t('ops.share.expiryLabel')}</span>
                <select className={input} value={expiresIn} onChange={e => setExpiresIn(e.target.value as ShareExpiryPreset)}>
                  {SHARE_EXPIRY_PRESETS.map(preset => (
                    <option key={preset} value={preset}>{t(`ops.share.expiry_${preset}`)}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2 self-end pb-2 text-xs text-slate-600 dark:text-slate-300">
                <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={includeEvidence} onChange={e => setIncludeEvidence(e.target.checked)} />
                {t('ops.share.includeEvidence')}
              </label>
            </div>
            <button type="submit" disabled={submitting} className={`${btnPrimary} h-9 w-full`}>
              {submitting ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
              {t('ops.share.createButton')}
            </button>
          </form>

          {latest && (
            <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 dark:border-emerald-500/30 dark:bg-emerald-500/10">
              <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">{t('ops.share.latestReady')}</span>
              <div className="flex items-center gap-2">
                <input readOnly className={`${input} h-8 font-mono text-[11px]`} value={buildUrl(latest.token)} onFocus={e => e.currentTarget.select()} />
                <CopyButton text={buildUrl(latest.token)} label={t('ops.share.copyLink')} className="h-8 shrink-0 px-2.5" />
                <a
                  href={buildUrl(latest.token)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${btnSecondary} h-8 shrink-0 px-2.5 text-[11px]`}
                >
                  <ExternalLink size={12} />
                  {t('ops.share.openPreview')}
                </a>
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
              {error}
            </div>
          )}

          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t('ops.share.activeList', { count: shares.length })}
            </h3>
            {loading ? (
              <div className="flex items-center gap-2 py-4 text-xs text-slate-400"><Loader2 size={13} className="animate-spin" />{t('ops.common.loading')}</div>
            ) : !shares.length ? (
              <p className="text-xs text-slate-400 dark:text-slate-500">{t('ops.share.emptyList')}</p>
            ) : (
              <div className="space-y-2">
                {shares.map(item => {
                  const url = buildUrl(item.token);
                  return (
                    <div key={item.id} className={`${cardMuted} flex flex-wrap items-center gap-2 p-2.5`}>
                      <div className="min-w-0 flex-1">
                        <b className="block truncate text-xs font-medium text-slate-700 dark:text-slate-200">{item.title}</b>
                        <span className="block font-mono text-[10px] text-slate-400 dark:text-slate-500">
                          {item.expiresAt
                            ? t('ops.share.expiresAt', { time: new Date(item.expiresAt).toLocaleString() })
                            : t('ops.share.neverExpires')}
                          {' · '}
                          {item.includeEvidence ? t('ops.share.withEvidenceTag') : t('ops.share.reportOnlyTag')}
                        </span>
                      </div>
                      <CopyButton text={url} label={t('ops.share.copyLink')} className="px-2 py-1" />
                      <a href={url} target="_blank" rel="noopener noreferrer" aria-label={t('ops.share.openPreview')} className="rounded-md border border-slate-200 p-1.5 text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:text-slate-400">
                        <ExternalLink size={11} />
                      </a>
                      <button
                        type="button"
                        onClick={() => void handleRevoke(item.id)}
                        title={t('ops.share.revoke')}
                        aria-label={t('ops.share.revoke')}
                        className="rounded-md border border-slate-200 p-1.5 text-slate-400 hover:border-rose-300 hover:text-rose-600 dark:border-slate-700/50 dark:hover:border-rose-500/40 dark:hover:text-rose-400"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
