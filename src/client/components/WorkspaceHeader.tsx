import { useTranslation } from 'react-i18next';
import type { PublicModelConfig } from '../../shared/modelConfig.js';
import { eyebrow as eyebrowClass } from '../styles.js';

export function WorkspaceHeader({ eyebrow, title, modelConfig, onOpenModelSettings }: {
  eyebrow: string;
  title: string;
  modelConfig: PublicModelConfig;
  onOpenModelSettings: () => void;
}) {
  const { t } = useTranslation();
  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-slate-100 px-4 dark:border-slate-700/40">
      <div className="min-w-0">
        <div className={eyebrowClass}>{eyebrow}</div>
        <h1 className="truncate text-base font-semibold text-slate-800 dark:text-slate-200">{title}</h1>
      </div>
      <button
        type="button"
        title={t('ops.header.openModelSettings')}
        onClick={onOpenModelSettings}
        className="flex shrink-0 items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 transition-colors hover:border-blue-300 hover:bg-blue-50/40 dark:border-slate-700/50 dark:bg-obsidian-900 dark:hover:border-blue-500/40 dark:hover:bg-blue-500/10"
      >
        <span className={`h-1.5 w-1.5 rounded-full ${modelConfig.keyConfigured ? 'bg-emerald-500' : 'bg-amber-400 dark:bg-amber-500'}`} />
        <span className="text-[11px] text-slate-500 dark:text-slate-400">
          {modelConfig.provider || t('ops.header.modelUnconfigured')}
        </span>
        <span className="rounded-md border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:border-slate-700/50 dark:text-slate-400">
          {modelConfig.model || t('ops.header.modelSetup')}
        </span>
      </button>
    </header>
  );
}
