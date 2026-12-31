import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertCircle, Download, Languages, Loader2, Lock, Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Evidence, EvidenceOperation, SharedRunSnapshot } from '../../shared/contracts.js';
import { readLanguage, setLanguage, type Language } from '../i18n.js';
import { useTheme } from '../useTheme.js';
import { card, cardMuted, eyebrow } from '../styles.js';
import { CopyButton } from './CopyButton.js';
import { TurnReportCard } from './TurnReportCard.js';

export function SharedRunPage({ token }: { token: string }) {
  const { t, i18n } = useTranslation();
  const { theme, toggle: toggleTheme } = useTheme();
  const [language, setLanguageState] = useState<Language>(readLanguage);
  const [snapshot, setSnapshot] = useState<SharedRunSnapshot>();
  const [status, setStatus] = useState<'loading' | 'ok' | 'not_found' | 'expired' | 'error'>('loading');
  const [highlightedId, setHighlightedId] = useState<string>();
  const evidenceRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    void fetch(`/api/public/shares/${encodeURIComponent(token)}`)
      .then(async res => {
        if (cancelled) return;
        if (res.status === 404) { setStatus('not_found'); return; }
        if (res.status === 410) { setStatus('expired'); return; }
        if (!res.ok) { setStatus('error'); return; }
        const body = await res.json() as { data: SharedRunSnapshot };
        setSnapshot(body.data);
        setStatus('ok');
      })
      .catch(() => { if (!cancelled) setStatus('error'); });
    return () => { cancelled = true; };
  }, [token]);

  const toggleLanguage = () => {
    const next: Language = language === 'zh' ? 'en' : 'zh';
    setLanguage(next);
    setLanguageState(next);
  };

  const evidenceById = useMemo(() => {
    const map = new Map<string, Evidence>();
    for (const item of snapshot?.evidence ?? []) {
      map.set(item.id, {
        id: item.id,
        operation: item.operation as EvidenceOperation,
        ...(item.resourceLabel ? { resourceId: item.resourceLabel } : {}),
        at: item.at,
        excerpt: item.excerpt,
      });
    }
    return map;
  }, [snapshot]);

  const resourceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of snapshot?.evidence ?? []) {
      if (item.resourceLabel) map.set(item.resourceLabel, item.resourceLabel);
    }
    return map;
  }, [snapshot]);

  async function fetchSharedMarkdown() {
    const res = await fetch(`/api/public/shares/${encodeURIComponent(token)}/export.md`, {
      headers: { 'Accept-Language': i18n.language },
    });
    if (!res.ok) throw new Error('export failed');
    return res.text();
  }

  async function downloadMarkdown() {
    const md = await fetchSharedMarkdown();
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `shared-run-${snapshot?.shareId ?? 'report'}.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function locateEvidence(id: string) {
    setHighlightedId(id);
    evidenceRefs.current.get(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => setHighlightedId(curr => curr === id ? undefined : curr), 2600);
  }

  const turns = snapshot?.turns ?? [];
  let lastReportIdx = -1;
  turns.forEach((turn, idx) => { if (turn.report) lastReportIdx = idx; });

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 dark:bg-obsidian-950 dark:text-slate-200">
      <header className="sticky top-0 z-20 border-b border-slate-200/80 bg-white/90 backdrop-blur-sm dark:border-slate-700/40 dark:bg-obsidian-900/90">
        <div className="mx-auto flex h-13 max-w-4xl items-center justify-between gap-3 px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-400 via-blue-400 to-indigo-400 text-white">
              <Activity size={16} />
            </div>
            <div className="min-w-0">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                {t('ops.app.name')}
                <span className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300">
                  <Lock size={9} />
                  {t('ops.share.readonlyBadge')}
                </span>
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {status === 'ok' && (
              <>
                <CopyButton text="" label={t('ops.diagnosis.copyReport')} onCopy={fetchSharedMarkdown} className="px-2 py-1" />
                <button
                  type="button"
                  onClick={() => void downloadMarkdown()}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-600 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:text-slate-300 dark:hover:border-blue-500/40"
                >
                  <Download size={11} />
                  {t('ops.diagnosis.exportMarkdown')}
                </button>
              </>
            )}
            <button type="button" onClick={toggleTheme} aria-label={t('ops.nav.switchToDark')} className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700/50">
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <button type="button" onClick={toggleLanguage} aria-label={t('ops.nav.switchToEnglish')} className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700/50">
              <Languages size={14} />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-4 px-4 py-6">
        {status === 'loading' ? (
          <div className={`${card} flex items-center justify-center gap-2 p-12 text-xs text-slate-500`}>
            <Loader2 size={15} className="animate-spin" />
            {t('ops.common.loading')}
          </div>
        ) : status !== 'ok' || !snapshot ? (
          <div className={`${card} flex flex-col items-center gap-2 p-12 text-center`}>
            <AlertCircle size={26} className="text-rose-500" />
            <h1 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              {status === 'expired' ? t('ops.share.expiredTitle') : t('ops.share.notFoundTitle')}
            </h1>
            <p className="max-w-md text-xs text-slate-500 dark:text-slate-400">
              {status === 'expired' ? t('ops.share.expiredBody') : t('ops.share.notFoundBody')}
            </p>
          </div>
        ) : (
          <>
            <section className={`${card} p-5`}>
              <span className={eyebrow}>{snapshot.projectName} · {snapshot.environment}</span>
              <h1 className="mt-1 text-lg font-semibold leading-snug text-slate-800 dark:text-slate-100">{snapshot.title}</h1>
              <div className="mt-2.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-400 dark:text-slate-500">
                <span className="rounded border border-slate-200 px-1.5 py-0.5 dark:border-slate-700/50">{snapshot.mode}</span>
                <span>{t('ops.share.sharedAt', { time: new Date(snapshot.sharedAt).toLocaleString() })}</span>
                {snapshot.expiresAt && <span>· {t('ops.share.expiresAt', { time: new Date(snapshot.expiresAt).toLocaleString() })}</span>}
              </div>
            </section>

            <section className={`${card} space-y-3 p-4`}>
              {turns.map((turn, index) => (
                <TurnReportCard
                  key={turn.id}
                  turn={turn}
                  mode={snapshot.mode}
                  defaultExpanded={index === lastReportIdx}
                  running={false}
                  submitting={false}
                  evidenceById={evidenceById}
                  resourceNameById={resourceNameById}
                  onRetry={() => undefined}
                  onLocateEvidence={snapshot.includeEvidence ? locateEvidence : undefined}
                />
              ))}
            </section>

            {snapshot.includeEvidence && snapshot.evidence.length > 0 && (
              <section className={`${card} p-4`}>
                <span className={eyebrow}>{t('ops.share.evidenceSection')}</span>
                <h2 className="mt-0.5 text-sm font-semibold text-slate-800 dark:text-slate-100">
                  {t('ops.diagnosis.evidenceCount', { count: snapshot.evidence.length })}
                </h2>
                <div className="mt-3 space-y-2">
                  {snapshot.evidence.map(item => (
                    <div
                      key={item.id}
                      ref={el => { if (el) evidenceRefs.current.set(item.id, el); else evidenceRefs.current.delete(item.id); }}
                      className={`${cardMuted} p-3 transition-all ${highlightedId === item.id ? 'ring-2 ring-blue-500/70' : ''}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <b className="truncate font-mono text-[11px] text-slate-700 dark:text-slate-200">
                          {item.operation}{item.resourceLabel ? ` · ${item.resourceLabel}` : ''}
                        </b>
                        <CopyButton text={item.excerpt} iconOnly />
                      </div>
                      <pre className="mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-slate-600 dark:text-slate-300">
                        {item.excerpt}
                      </pre>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
