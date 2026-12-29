import { Check, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ModelMessageKey } from '../hooks/useModelSettings.js';
import type { OpsState } from '../useOpsApp.js';
import { formatContextWindow } from '../../shared/modelConfig.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input, label } from '../styles.js';

const MESSAGE_KEYS: Record<ModelMessageKey, string> = {
  saving: 'ops.model.saving',
  saved: 'ops.model.saved',
  testing: 'ops.model.testing',
  removed: 'ops.model.removed',
  contextWindowInvalid: 'ops.model.contextWindowInvalid',
};

export function ModelSettingsPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const sourceKey = ops.modelConfig.source === 'prototype'
    ? 'ops.model.sourcePrototype'
    : ops.modelConfig.source === 'claude-settings' ? 'ops.model.sourceClaude' : 'ops.model.sourceMissing';
  const message = !ops.modelMessage ? ''
    : ops.modelMessage.kind === 'status' ? t(MESSAGE_KEYS[ops.modelMessage.key])
      : ops.modelMessage.kind === 'detail' ? ops.modelMessage.text
        : ops.modelMessage.message;
  const editingProfile = ops.modelProfiles.find(profile => profile.id === ops.editingProfileId);
  const protocolLabel = (protocol: string) => protocol === 'openai-chat' ? t('ops.model.protocolOpenai') : t('ops.model.protocolAnthropic');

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
      {ops.modelConfig.keyError && (
        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-700 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300">
          {t('ops.model.keyErrorHint')}（{ops.modelConfig.keyError}）
        </p>
      )}

      <section className="mt-5">
        <div className="flex items-center justify-between gap-2">
          <span className={label}>{t('ops.model.profileList')}</span>
          <button type="button" className={`${btnSecondary} h-8 px-2.5`} disabled={ops.modelBusy} aria-expanded={ops.modelFormOpen} onClick={ops.startNewModelProfile}>
            <Plus size={12} />
            {ops.modelFormOpen && !ops.editingProfileId ? t('ops.model.collapseForm') : t('ops.model.add')}
          </button>
        </div>
        {ops.modelProfiles.length ? (
          <div className="mt-2 space-y-2">
            {ops.modelProfiles.map(profile => {
              const active = profile.id === ops.activeModelProfileId;
              return (
                <article
                  key={profile.id}
                  className={`rounded-xl border p-3 ${
                    active
                      ? 'border-blue-300 bg-blue-50/60 dark:border-blue-500/40 dark:bg-blue-500/10'
                      : 'border-slate-200 bg-white dark:border-slate-700/40 dark:bg-obsidian-900'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <b className="truncate text-xs font-semibold text-slate-800 dark:text-slate-200">{profile.name}</b>
                    {active && (
                      <span className="rounded-md border border-blue-200 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:border-blue-500/40 dark:text-blue-400">
                        {t('ops.model.active')}
                      </span>
                    )}
                    <span className={`ml-auto font-mono text-[10px] ${profile.keyConfigured ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-slate-500'}`}>
                      {profile.keyConfigured ? t('ops.model.keyConfigured') : t('ops.model.keyUnconfigured')}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                    {profile.provider} · {protocolLabel(profile.protocol)} · {profile.model} · {formatContextWindow(profile.contextWindow)}
                  </p>
                  <p className="mt-0.5 break-all font-mono text-[10px] text-slate-400 dark:text-slate-500">{profile.baseUrl}</p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button type="button" className={`${btnSecondary} h-7 px-2 text-[11px]`} disabled={ops.modelBusy} onClick={() => ops.editModelProfile(profile.id)}>
                      <Pencil size={11} />
                      {t('ops.model.edit')}
                    </button>
                    <button type="button" className={`${btnSecondary} h-7 px-2 text-[11px]`} disabled={ops.modelBusy} onClick={() => void ops.testModelConfig(profile.id)}>
                      {t('ops.model.test')}
                    </button>
                    <button type="button" className={`${btnSecondary} h-7 px-2 text-[11px]`} disabled={ops.modelBusy || active} onClick={() => void ops.activateModelProfile(profile.id)}>
                      <Check size={11} />
                      {t('ops.model.activate')}
                    </button>
                    <button
                      type="button"
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-200 px-2 text-[11px] text-rose-600 transition-colors hover:bg-rose-50 disabled:opacity-50 dark:border-rose-500/30 dark:text-rose-400 dark:hover:bg-rose-500/10"
                      disabled={ops.modelBusy}
                      onClick={() => { if (window.confirm(t('ops.model.confirmRemove', { name: profile.name }))) void ops.deleteModelProfile(profile.id); }}
                    >
                      <Trash2 size={11} />
                      {t('ops.model.remove')}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="mt-2 rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-[11px] leading-relaxed text-slate-500 dark:border-slate-700/50 dark:text-slate-400">
            {t('ops.model.empty')}
          </p>
        )}
      </section>

      {ops.modelMessage && (
        <div className="mt-4 rounded-lg border-l-2 border-blue-400 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:border-blue-500 dark:bg-blue-500/10 dark:text-slate-300">
          {message}
        </div>
      )}

      {ops.modelFormOpen && (
      <form className="mt-5 grid gap-4 border-t border-slate-100 pt-5 dark:border-slate-700/40" onSubmit={ops.saveModelProfile}>
        <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200">
          {ops.editingProfileId ? t('ops.model.editTitle') : t('ops.model.createTitle')}
        </h3>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.name')}</span>
          <input className={input} value={ops.modelDraft.name} placeholder={t('ops.model.namePlaceholder')} required onChange={event => ops.setModelDraft({ ...ops.modelDraft, name: event.target.value })} />
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.protocol')}</span>
          <select
            className={input}
            value={ops.modelDraft.protocol}
            onChange={event => ops.setModelDraft({ ...ops.modelDraft, protocol: event.target.value as typeof ops.modelDraft.protocol })}
          >
            <option value="anthropic-messages">{t('ops.model.protocolAnthropic')}</option>
            <option value="openai-chat">{t('ops.model.protocolOpenai')}</option>
          </select>
          <small className={hint}>{t('ops.model.protocolHelp')}</small>
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.provider')}</span>
          <input className={input} value={ops.modelDraft.provider} placeholder={t('ops.model.providerPlaceholder')} required onChange={event => ops.setModelDraft({ ...ops.modelDraft, provider: event.target.value })} />
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.baseUrl')}</span>
          <input className={input} type="url" value={ops.modelDraft.baseUrl} placeholder={t('ops.model.baseUrlPlaceholder')} required onChange={event => ops.setModelDraft({ ...ops.modelDraft, baseUrl: event.target.value })} />
          <small className={hint}>{ops.modelDraft.protocol === 'openai-chat' ? t('ops.model.baseUrlHelpOpenai') : t('ops.model.baseUrlHelp')}</small>
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.model')}</span>
          <input className={input} value={ops.modelDraft.model} placeholder={t('ops.model.modelPlaceholder')} required onChange={event => ops.setModelDraft({ ...ops.modelDraft, model: event.target.value })} />
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.contextWindow')}</span>
          <input
            className={input}
            value={ops.modelDraft.contextWindow}
            placeholder={t('ops.model.contextWindowPlaceholder')}
            onChange={event => ops.setModelDraft({ ...ops.modelDraft, contextWindow: event.target.value })}
          />
          <small className={hint}>{t('ops.model.contextWindowHelp')}</small>
        </label>
        <label className="grid gap-1.5">
          <span className={label}>{t('ops.model.apiKey')}</span>
          <input
            className={input}
            type="password"
            value={ops.modelApiKey}
            placeholder={editingProfile?.keyConfigured ? t('ops.model.apiKeyKeep') : t('ops.model.apiKeyPlaceholder')}
            autoComplete="new-password"
            required={!ops.editingProfileId || (!!editingProfile && !editingProfile.keyConfigured)}
            onChange={event => ops.setModelApiKey(event.target.value)}
          />
        </label>
        <div className="flex flex-wrap gap-2 pt-1">
          <button type="button" className={`${btnSecondary} h-9`} disabled={ops.modelBusy} onClick={() => void ops.testModelConfig()}>{t('ops.model.test')}</button>
          <button className={`${btnPrimary} h-9`} disabled={ops.modelBusy}>{ops.modelBusy ? t('ops.model.saving') : t('ops.model.save')}</button>
          {ops.editingProfileId && (
            <button type="button" className={`${btnSecondary} h-9`} disabled={ops.modelBusy} onClick={ops.cancelModelEdit}>{t('ops.model.cancelEdit')}</button>
          )}
        </div>
      </form>
      )}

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
