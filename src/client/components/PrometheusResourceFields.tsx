import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';

const AUTH_OPTIONS = ['none', 'bearer', 'basic'] as const;

/** Prometheus 资源的专属表单字段：地址、鉴权、可选固定请求头（如 X-Scope-OrgID）、TLS 选项。 */
export function PrometheusResourceFields({ form }: { form: ResourceFormState }) {
  const { t } = useTranslation();
  return (
    <>
      <input
        aria-label={t('ops.environments.prometheusBaseUrl')}
        className={`${input} font-mono md:col-span-2`}
        placeholder={t('ops.environments.prometheusBaseUrlPlaceholder')}
        value={form.prometheusBaseUrl}
        onChange={event => form.setPrometheusBaseUrl(event.target.value)}
        required
      />
      <label className={`${label} space-y-1.5`}>
        <span>{t('ops.environments.prometheusAuth')}</span>
        <select
          aria-label={t('ops.environments.prometheusAuth')}
          className={input}
          value={form.prometheusAuth}
          onChange={event => form.setPrometheusAuth(event.target.value as typeof form.prometheusAuth)}
        >
          {AUTH_OPTIONS.map(option => <option key={option} value={option}>{t(`ops.environments.prometheusAuth_${option}`)}</option>)}
        </select>
      </label>
      {form.prometheusAuth !== 'none' && (
        <input
          aria-label={t('ops.environments.prometheusSecret')}
          autoComplete="new-password"
          className={input}
          type="password"
          placeholder={form.editingResource ? t('ops.environments.secretKeep') : form.prometheusAuth === 'basic' ? t('ops.environments.prometheusSecretBasic') : t('ops.environments.prometheusSecret')}
          value={form.resourceSecret}
          onChange={event => form.setResourceSecret(event.target.value)}
          required={!form.editingResource}
        />
      )}
      <textarea
        aria-label={t('ops.environments.prometheusHeaders')}
        className={`${textarea} min-h-16 font-mono md:col-span-2`}
        placeholder={t('ops.environments.prometheusHeadersPlaceholder')}
        value={form.prometheusHeaders}
        onChange={event => form.setPrometheusHeaders(event.target.value)}
      />
      <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.prometheusInsecureTls} onChange={event => form.setPrometheusInsecureTls(event.target.checked)} />
        {t('ops.environments.prometheusInsecure')}
      </label>
      <textarea
        aria-label={t('ops.environments.prometheusCaCert')}
        className={`${textarea} min-h-16 font-mono md:col-span-2`}
        placeholder={t('ops.environments.prometheusCaCert')}
        value={form.prometheusCaCert}
        onChange={event => form.setPrometheusCaCert(event.target.value)}
      />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.prometheusHelp')}</p>
    </>
  );
}
