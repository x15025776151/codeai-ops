import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';

/** Kubernetes 资源的专属表单字段：API 类型、协议、命名空间、工作负载、容器日志白名单与 TLS 选项。 */
export function KubernetesResourceFields({ form }: { form: ResourceFormState }) {
  const { t } = useTranslation();
  return (
    <>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.kubernetesApi')}</span>
        <select
          aria-label={t('ops.environments.kubernetesApi')}
          className={input}
          value={form.resourceApi}
          onChange={event => {
            const next = event.target.value as typeof form.resourceApi;
            form.setResourceApi(next);
            if (next === 'apiserver' && form.resourcePort === 443) form.setResourcePort(6443);
            else if (next === 'dashboard' && form.resourcePort === 6443) form.setResourcePort(443);
            form.setResourceValidation(null);
          }}
        >
          <option value="dashboard">{t('ops.environments.kubernetesApiDashboard')}</option>
          <option value="apiserver">{t('ops.environments.kubernetesApiApiserver')}</option>
        </select>
        <small className={hint}>{t('ops.environments.kubernetesApiHelp')}</small>
      </label>
      <select aria-label={t('ops.environments.scheme')} className={input} value={form.resourceScheme} onChange={event => form.setResourceScheme(event.target.value as 'http' | 'https')}>
        <option value="http">http</option>
        <option value="https">https</option>
      </select>
      {form.resourceApi === 'dashboard' && (
        <input aria-label={t('ops.environments.kubernetesBasePath')} className={input} placeholder={t('ops.environments.kubernetesBasePath')} value={form.resourceBasePath} onChange={event => form.setResourceBasePath(event.target.value)} />
      )}
      <input aria-label={t('ops.environments.kubernetesNamespace')} className={input} placeholder={t('ops.environments.kubernetesNamespace')} value={form.resourceNamespace} onChange={event => form.setResourceNamespace(event.target.value)} required />
      <input aria-label={t('ops.environments.kubernetesWorkloads')} className={input} placeholder={t('ops.environments.kubernetesWorkloads')} value={form.resourceWorkloads} onChange={event => form.setResourceWorkloads(event.target.value)} />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.kubernetesWorkloadsHelp')}</p>
      <input aria-label={t('ops.environments.kubernetesTlsServerName')} className={input} placeholder={t('ops.environments.kubernetesTlsServerName')} value={form.resourceTlsServerName} onChange={event => form.setResourceTlsServerName(event.target.value)} />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.kubernetesHelp')}</p>
      {form.resourceApi === 'apiserver' && (
        <label className={`${label} space-y-1.5 md:col-span-2`}>
          <span>{t('ops.environments.kubernetesLogFiles')}</span>
          <textarea
            aria-label={t('ops.environments.kubernetesLogFiles')}
            className={`${textarea} min-h-20 font-mono`}
            placeholder={t('ops.environments.kubernetesLogFilesPlaceholder')}
            value={form.resourceLogFiles}
            onChange={event => form.setResourceLogFiles(event.target.value)}
          />
          <small className={hint}>{t('ops.environments.kubernetesLogFilesHelp')}</small>
        </label>
      )}
      <textarea aria-label={t('ops.environments.kubernetesCaCert')} className={`${textarea} min-h-20 font-mono md:col-span-2`} placeholder={t('ops.environments.kubernetesCaCert')} value={form.resourceCaCert} onChange={event => form.setResourceCaCert(event.target.value)} />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.kubernetesCaCertHelp')}</p>
    </>
  );
}
