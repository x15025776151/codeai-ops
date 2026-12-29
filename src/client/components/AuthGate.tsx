import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { saveToken, verifyToken } from '../auth.js';
import { btnPrimary, card, hint, input, label, sectionTitle } from '../styles.js';

export function AuthGate({ verifying, overlay = false, onAuthenticated }: {
  verifying: boolean;
  overlay?: boolean;
  onAuthenticated: () => void;
}) {
  const { t } = useTranslation();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const value = token.trim();
    if (!value) { setError(t('ops.auth.empty')); return; }
    setBusy(true); setError('');
    try {
      if (await verifyToken(value)) { saveToken(value); setToken(''); onAuthenticated(); }
      else setError(t('ops.auth.invalid'));
    } catch { setError(t('ops.auth.network')); }
    finally { setBusy(false); }
  }

  return (
    <div
      className={
        overlay
          ? 'fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px] text-slate-800 dark:text-slate-200'
          : 'flex h-screen items-center justify-center bg-slate-50 p-4 text-slate-800 dark:bg-obsidian-950 dark:text-slate-200'
      }
      role={overlay ? 'dialog' : undefined}
      aria-modal={overlay || undefined}
      aria-label={overlay ? t('ops.auth.reauthTitle') : undefined}
    >
      <form onSubmit={submit} className={`${card} w-full max-w-sm space-y-4 p-6 shadow-lg dark:shadow-none`}>
        <div className="flex items-center gap-2">
          <KeyRound size={16} className="text-blue-600 dark:text-blue-400" />
          <h1 className={sectionTitle}>{overlay ? t('ops.auth.reauthTitle') : t('ops.auth.title')}</h1>
        </div>
        {verifying ? (
          <p className={hint}>{t('ops.auth.verifying')}</p>
        ) : (
          <>
            <p className={hint}>{overlay ? t('ops.auth.reauthHint') : t('ops.auth.hint')}</p>
            <label className="block space-y-1.5">
              <span className={label}>{t('ops.auth.label')}</span>
              <input type="password" autoFocus value={token} onChange={event => setToken(event.target.value)} placeholder={t('ops.auth.placeholder')} autoComplete="off" className={`${input} font-mono`} />
            </label>
            {error && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}
            <button type="submit" disabled={busy} className={`${btnPrimary} w-full`}>{busy ? t('ops.auth.verifying') : t('ops.auth.submit')}</button>
          </>
        )}
      </form>
    </div>
  );
}
