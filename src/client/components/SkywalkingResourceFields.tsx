import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';

const AUTH_OPTIONS = ['none', 'bearer', 'basic'] as const;

/** SkyWalking 资源的专属表单字段：OAP 地址、鉴权、TLS 选项（go / java agent 共用同一 OAP）。 */
export function SkywalkingResourceFields({ form }: { form: ResourceFormState }) {
  const { t } = useTranslation();
  return (
    <>
      <input
        aria-label={t('ops.environments.skywalkingBaseUrl')}
        className={`${input} font-mono md:col-span-2`}
        placeholder={t('ops.environments.skywalkingBaseUrlPlaceholder')}
        value={form.skywalkingBaseUrl}
        onChange={event => form.setSkywalkingBaseUrl(event.target.value)}
        required
      />
      <label className={`${label} space-y-1.5`}>
        <span>{t('ops.environments.skywalkingAuth')}</span>
        <select aria-label={t('ops.environments.skywalkingAuth')} className={input} value={form.skywalkingAuth} onChange={event => form.setSkywalkingAuth(event.target.value as typeof form.skywalkingAuth)}>
          {AUTH_OPTIONS.map(option => <option key={option} value={option}>{t(`ops.environments.skywalkingAuth_${option}`)}</option>)}
        </select>
      </label>
      {form.skywalkingAuth !== 'none' && (
        <input
          aria-label={t('ops.environments.skywalkingSecret')}
          autoComplete="new-password"
          className={input}
          type="password"
          placeholder={form.editingResource ? t('ops.environments.secretKeep') : form.skywalkingAuth === 'basic' ? t('ops.environments.skywalkingSecretBasic') : t('ops.environments.skywalkingSecret')}
          value={form.resourceSecret}
          onChange={event => form.setResourceSecret(event.target.value)}
          required={!form.editingResource}
        />
      )}
      <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.skywalkingInsecureTls} onChange={event => form.setSkywalkingInsecureTls(event.target.checked)} />
        {t('ops.environments.skywalkingInsecure')}
      </label>
      <textarea
        aria-label={t('ops.environments.skywalkingCaCert')}
        className={`${textarea} min-h-16 font-mono md:col-span-2`}
        placeholder={t('ops.environments.skywalkingCaCert')}
        value={form.skywalkingCaCert}
        onChange={event => form.setSkywalkingCaCert(event.target.value)}
      />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.skywalkingHelp')}</p>
    </>
  );
}
