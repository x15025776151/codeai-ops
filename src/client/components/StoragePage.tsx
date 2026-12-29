import { FolderOpen, HardDrive } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { StorageInfo, StorageMigrationResult } from '../../shared/storage.js';
import { request } from '../api.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input, label, sectionTitle } from '../styles.js';
import { DirectoryPickerModal } from './DirectoryPickerModal.js';

export function StoragePage() {
  const { t } = useTranslation();
  const [info, setInfo] = useState<StorageInfo>();
  const [loadError, setLoadError] = useState('');
  const [targetDir, setTargetDir] = useState('');
  const [picking, setPicking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<StorageMigrationResult>();

  useEffect(() => {
    void request<StorageInfo>('/api/v1/storage').then(setInfo).catch(reason => setLoadError(reason instanceof Error ? reason.message : String(reason)));
  }, []);

  async function handleMigrate() {
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const migrated = await request<StorageMigrationResult>('/api/v1/storage/migrate', { method: 'POST', body: JSON.stringify({ targetDir: targetDir.trim() }) });
      setResult(migrated);
      const refreshed = await request<StorageInfo>('/api/v1/storage').catch(() => undefined);
      setInfo(previous => refreshed ?? (previous ? { ...previous, dataDir: migrated.dataDir, source: migrated.dataDir === previous.defaultDir ? 'default' : 'pointer' } : previous));
      setTargetDir('');
      setConfirming(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }

  const sourceKey = info?.source === 'pointer'
    ? 'ops.storage.sourcePointer'
    : info?.source === 'env' ? 'ops.storage.sourceEnv' : 'ops.storage.sourceDefault';
  const locked = !!info?.envLocked;
  const disabled = locked || picking || busy || !targetDir.trim();

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <section className={`${card} p-5`}>
        <span className={eyebrow}>{t('ops.storage.eyebrow')}</span>
        <h2 className={`${sectionTitle} mt-1 flex items-center gap-1.5`}>
          <HardDrive size={14} />
          {t('ops.storage.title')}
        </h2>
        <p className={`${hint} mt-1`}>{t('ops.storage.intro')}</p>
        {loadError && (
          <div role="alert" className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
            {loadError}
          </div>
        )}
        {info && (
          <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900">
            <span className={eyebrow}>{t('ops.storage.current')}</span>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
              <code className="break-all font-mono text-xs text-slate-700 dark:text-slate-200">{info.dataDir}</code>
              <span className="rounded-md border border-slate-200 px-2 py-0.5 text-[10px] text-slate-500 dark:border-slate-700/50 dark:text-slate-400">
                {t(sourceKey)}
              </span>
            </div>
          </div>
        )}
      </section>

      <section className={`${card} p-5`}>
        <h2 className={sectionTitle}>{t('ops.storage.migrateTitle')}</h2>
        {locked && (
          <div className="mt-3 rounded-lg border-l-2 border-amber-400 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-700 dark:border-amber-500 dark:bg-amber-500/10 dark:text-amber-300">
            {t('ops.storage.envLockedHint')}
          </div>
        )}
        <div className="mt-3 space-y-3">
          <div className="space-y-1.5">
            <label className={label} htmlFor="storage-target">{t('ops.storage.targetLabel')}</label>
            <div className="flex items-center gap-2">
              <input
                id="storage-target"
                className={input}
                value={targetDir}
                disabled={locked || busy}
                placeholder={t('ops.storage.targetPlaceholder')}
                onChange={event => { setTargetDir(event.target.value); setConfirming(false); }}
              />
              <button type="button" className={`${btnSecondary} shrink-0`} disabled={locked || picking || busy} onClick={() => setPicking(true)}>
                <FolderOpen size={12} />
                {t('ops.storage.pick')}
              </button>
            </div>
          </div>
          {picking && (
            <DirectoryPickerModal
              title={t('ops.storage.pick')}
              initialPath={targetDir.trim() || info?.dataDir}
              onSelect={dir => { setTargetDir(dir); setPicking(false); }}
              onClose={() => setPicking(false)}
            />
          )}

          {!confirming ? (
            <button type="button" className={btnPrimary} disabled={disabled} onClick={() => setConfirming(true)}>
              {t('ops.storage.migrate')}
            </button>
          ) : (
            <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-500/30 dark:bg-amber-500/10">
              <b className="block text-xs text-amber-700 dark:text-amber-300">{t('ops.storage.confirmTitle')}</b>
              <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">{t('ops.storage.confirmBody')}</p>
              <div className="flex gap-2">
                <button type="button" className={btnPrimary} disabled={busy} onClick={() => void handleMigrate()}>
                  {busy ? t('ops.storage.migrating') : t('ops.storage.confirm')}
                </button>
                <button type="button" className={btnSecondary} disabled={busy} onClick={() => setConfirming(false)}>
                  {t('ops.storage.cancel')}
                </button>
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
              {error}
            </div>
          )}
          {result && (
            <div className="space-y-1 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400">
              <p>{t('ops.storage.success', { count: result.migratedFiles, dir: result.dataDir })}</p>
              <p>{t('ops.storage.oldDirKept', { dir: result.previousDir })}</p>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
