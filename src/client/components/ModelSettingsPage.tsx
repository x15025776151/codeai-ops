import { ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PublicModelConfig } from '../../shared/modelConfig.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input, label } from '../styles.js';

const MESSAGE_KEYS: Record<string, string> = {
  saving: 'ops.model.saving',
  saved: 'ops.model.saved',
  testing: 'ops.model.testing',
};

export function ModelSettingsPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const sourceKey = ops.modelConfig.source === 'prototype'
    ? 'ops.model.sourcePrototype'
    : ops.modelConfig.source === 'claude-settings' ? 'ops.model.sourceClaude' : 'ops.model.sourceMissing';
  const messageKey = MESSAGE_KEYS[ops.modelMessage];
  const message = messageKey ? t(messageKey) : ops.modelMessage;

  return (
    <div className={`${card} mx-auto w-full max-w-2xl p-6`}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <span className={eyebrow}>{t('ops.model.eyebrow')}</span>
          <h2 className="mt-0.5 text-lg font-semibold text-slate-800 dark:text-slate-200">{t('ops.model.title')}</h2>
        </div>
        <span className={`rounded-md border px-2 py-1 font-mono text-[10px] ${
          ops.modelConfig.keyConfigured
            ? 'border-emerald-200 text-emerald-600 dark:border-emerald-500/30 dark:text-emerald-400'
            : 'border-slate-200 text-slate-400 dark:border-slate-700/50 dark:text-slate-500'
        }`}>
          {t(sourceKey)}
        </span>
      </div>
      <p className="mt-3 max-w-xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.model.intro')}</p>

      <form className="mt-5 grid gap-4" onSubmit={ops.saveModelConfig}>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.protocol')}</span>
          <select
            className={input}
            value={ops.modelConfig.protocol}
            onChange={event => ops.setModelConfig({ ...ops.modelConfig, protocol: event.target.value as PublicModelConfig['protocol'] })}
          >
            <option value="anthropic-messages">{t('ops.model.protocolAnthropic')}</option>
            <option value="openai-chat">{t('ops.model.protocolOpenai')}</option>
          </select>
          <small className={hint}>{t('ops.model.protocolHelp')}</small>
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.provider')}</span>
          <input className={input} value={ops.modelConfig.provider} placeholder={t('ops.model.providerPlaceholder')} required onChange={event => ops.setModelConfig({ ...ops.modelConfig, provider: event.target.value })} />
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.baseUrl')}</span>
          <input className={input} type="url" value={ops.modelConfig.baseUrl} placeholder={t('ops.model.baseUrlPlaceholder')} required onChange={event => ops.setModelConfig({ ...ops.modelConfig, baseUrl: event.target.value })} />
          <small className={hint}>{ops.modelConfig.protocol === 'openai-chat' ? t('ops.model.baseUrlHelpOpenai') : t('ops.model.baseUrlHelp')}</small>
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.model')}</span>
          <input className={input} value={ops.modelConfig.model} placeholder={t('ops.model.modelPlaceholder')} required onChange={event => ops.setModelConfig({ ...ops.modelConfig, model: event.target.value })} />
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.apiKey')}</span>
          <input
            className={input}
            type="password"
            value={ops.modelApiKey}
            placeholder={ops.modelConfig.keyConfigured ? t('ops.model.apiKeyKeep') : t('ops.model.apiKeyPlaceholder')}
            autoComplete="new-password"
            required={!ops.modelConfig.keyConfigured}
            onChange={event => ops.setModelApiKey(event.target.value)}
          />
        </label>
        <div className="flex gap-2 pt-1">
          <button type="button" className={`${btnSecondary} h-9`} disabled={ops.modelBusy} onClick={() => void ops.testModelConfig()}>{t('ops.model.test')}</button>
          <button className={`${btnPrimary} h-9`} disabled={ops.modelBusy}>{ops.modelBusy ? t('ops.model.saving') : t('ops.model.save')}</button>
        </div>
        {ops.modelMessage && (
          <div className="rounded-lg border-l-2 border-blue-400 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:border-blue-500 dark:bg-blue-500/10 dark:text-slate-300">
            {message}
          </div>
        )}
      </form>

      <div className="mt-6 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700/40 dark:bg-obsidian-900">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <ShieldCheck size={14} />
          {t('ops.model.compatibility')}
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.model.compatibilityBody')}</p>
      </div>
    </div>
  );
}
