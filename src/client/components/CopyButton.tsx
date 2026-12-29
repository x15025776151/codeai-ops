import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** 复制文本到剪贴板；在非 HTTPS 局域网环境自动降级为 textarea + execCommand。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级到 execCommand
  }
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export function CopyButton({ text, label, copiedLabel, title, className = '', iconOnly = false, onCopy }: {
  text: string;
  label?: string;
  copiedLabel?: string;
  title?: string;
  className?: string;
  iconOnly?: boolean;
  onCopy?: () => Promise<string | undefined>;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  async function handleClick(event: React.MouseEvent) {
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    try {
      const value = onCopy ? await onCopy() : text;
      if (!value) return;
      if (await copyTextToClipboard(value)) {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1800);
      }
    } finally {
      setBusy(false);
    }
  }

  const displayLabel = copied ? (copiedLabel ?? t('ops.common.copied')) : (label ?? t('ops.common.copy'));

  return (
    <button
      type="button"
      disabled={busy}
      aria-label={displayLabel}
      title={title ?? displayLabel}
      onClick={event => void handleClick(event)}
      className={`inline-flex items-center gap-1 rounded-md border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 disabled:opacity-50 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400 ${
        copied ? 'border-emerald-300 text-emerald-600 dark:border-emerald-500/40 dark:text-emerald-400' : ''
      } ${className}`}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      {!iconOnly && <span>{displayLabel}</span>}
    </button>
  );
}
