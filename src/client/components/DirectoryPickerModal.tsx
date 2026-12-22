import { ArrowUp, Folder, HardDrive, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DirectoryListing } from '../../shared/directoryBrowser.js';
import { request } from '../api.js';
import { btnPrimary, btnSecondary, card, hint } from '../styles.js';

/** 网页内浏览服务器本机目录并选择，避免依赖服务端原生对话框（Windows/LAN 下不可见）。 */
export function DirectoryPickerModal({ title, initialPath, onSelect, onClose }: {
  title: string;
  initialPath?: string;
  onSelect: (dir: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [listing, setListing] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function load(dir?: string) {
    setLoading(true);
    setError('');
    try {
      const query = dir ? `?path=${encodeURIComponent(dir)}` : '';
      setListing(await request<DirectoryListing>(`/api/v1/fs/directories${query}`));
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : t('ops.directoryPicker.loadFailed'));
    } finally { setLoading(false); }
  }

  useEffect(() => { void load(initialPath); }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
      <div className={`${card} flex w-full max-w-lg flex-col gap-3 p-4 shadow-lg dark:shadow-none`} role="dialog" aria-modal="true" aria-label={title}>
        <b className="text-sm font-semibold text-slate-800 dark:text-slate-200">{title}</b>
        <code className="break-all rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-700 dark:border-slate-700/40 dark:bg-obsidian-900 dark:text-slate-200">
          {listing?.path ?? initialPath ?? t('ops.directoryPicker.loading')}
        </code>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className={btnSecondary} disabled={!listing?.parent || loading} onClick={() => listing?.parent && void load(listing.parent)}>
            <ArrowUp size={12} />
            {t('ops.directoryPicker.parent')}
          </button>
          {listing?.roots.map(root => (
            <button key={root} type="button" className={btnSecondary} disabled={loading || root === listing.path} onClick={() => void load(root)}>
              <HardDrive size={12} />
              {root}
            </button>
          ))}
        </div>
        {error && (
          <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
            {error}
          </div>
        )}
        <div className="max-h-64 min-h-24 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-1.5 dark:border-slate-700/40">
          {loading ? (
            <p className={`${hint} flex items-center gap-1.5 px-1.5 py-1`}><Loader2 size={12} className="animate-spin" />{t('ops.directoryPicker.loading')}</p>
          ) : listing && listing.directories.length === 0 ? (
            <p className={`${hint} px-1.5 py-1`}>{t('ops.directoryPicker.empty')}</p>
          ) : listing?.directories.map(entry => (
            <button
              key={entry.path}
              type="button"
              className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700/50"
              onClick={() => void load(entry.path)}
            >
              <Folder size={12} className="shrink-0 text-blue-500 dark:text-blue-400" />
              <span className="truncate">{entry.name}</span>
            </button>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('ops.common.cancel')}</button>
          <button type="button" className={btnPrimary} disabled={!listing || loading} onClick={() => listing && onSelect(listing.path)}>
            {t('ops.directoryPicker.selectCurrent')}
          </button>
        </div>
      </div>
    </div>
  );
}
