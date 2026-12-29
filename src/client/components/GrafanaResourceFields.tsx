import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';

const AUTH_OPTIONS = ['none', 'bearer', 'basic'] as const;

/** Grafana 资源的专属表单字段：地址、鉴权、组织 ID、看板与数据源白名单、TLS 选项。 */
export function GrafanaResourceFields({ form }: { form: ResourceFormState }) {
  const { t } = useTranslation();
  return (
    <>
      <input
        aria-label={t('ops.environments.grafanaBaseUrl')}
        className={`${input} font-mono md:col-span-2`}
        placeholder={t('ops.environments.grafanaBaseUrlPlaceholder')}
        value={form.grafanaBaseUrl}
        onChange={event => form.setGrafanaBaseUrl(event.target.value)}
        required
      />
      <label className={`${label} space-y-1.5`}>
        <span>{t('ops.environments.grafanaAuth')}</span>
        <select aria-label={t('ops.environments.grafanaAuth')} className={input} value={form.grafanaAuth} onChange={event => form.setGrafanaAuth(event.target.value as typeof form.grafanaAuth)}>
          {AUTH_OPTIONS.map(option => <option key={option} value={option}>{t(`ops.environments.grafanaAuth_${option}`)}</option>)}
        </select>
      </label>
      {form.grafanaAuth !== 'none' && (
        <input
          aria-label={t('ops.environments.grafanaSecret')}
          autoComplete="new-password"
          className={input}
          type="password"
          placeholder={form.editingResource ? t('ops.environments.secretKeep') : form.grafanaAuth === 'basic' ? t('ops.environments.grafanaSecretBasic') : t('ops.environments.grafanaSecret')}
          value={form.resourceSecret}
          onChange={event => form.setResourceSecret(event.target.value)}
          required={!form.editingResource}
        />
      )}
      <input
        aria-label={t('ops.environments.grafanaOrgId')}
        className={input}
        type="number"
        min={1}
        placeholder={t('ops.environments.grafanaOrgId')}
        value={form.grafanaOrgId}
        onChange={event => form.setGrafanaOrgId(event.target.value)}
      />
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.grafanaAllowedDashboards')}</span>
        <textarea
          aria-label={t('ops.environments.grafanaAllowedDashboards')}
          className={`${textarea} min-h-20 font-mono`}
          placeholder={'abc123def\nxyz789'}
          value={form.grafanaAllowedDashboards}
          onChange={event => form.setGrafanaAllowedDashboards(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.grafanaAllowedDashboardsHelp')}</small>
      </label>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.grafanaAllowedDatasources')}</span>
        <textarea
          aria-label={t('ops.environments.grafanaAllowedDatasources')}
          className={`${textarea} min-h-20 font-mono`}
          placeholder={'*\nprometheus-uid'}
          value={form.grafanaAllowedDatasources}
          onChange={event => form.setGrafanaAllowedDatasources(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.grafanaAllowedDatasourcesHelp')}</small>
      </label>
      <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.grafanaInsecureTls} onChange={event => form.setGrafanaInsecureTls(event.target.checked)} />
        {t('ops.environments.grafanaInsecure')}
      </label>
      <textarea
        aria-label={t('ops.environments.grafanaCaCert')}
        className={`${textarea} min-h-16 font-mono md:col-span-2`}
        placeholder={t('ops.environments.grafanaCaCert')}
        value={form.grafanaCaCert}
        onChange={event => form.setGrafanaCaCert(event.target.value)}
      />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.grafanaHelp')}</p>
    </>
  );
}
