import { Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { btnSecondary, hint, input, label, textarea } from '../styles.js';

/** nginx 资源的专属表单字段：SSH 主机指纹、stub_status 端点、日志白名单与二进制名。 */
export function NginxResourceFields({ form, busy }: { form: ResourceFormState; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 md:col-span-2">
        <input aria-label={t('ops.environments.fingerprint')} className={input} placeholder={t('ops.environments.fingerprint')} value={form.fingerprint} onChange={event => form.setFingerprint(event.target.value)} required />
        <button type="button" className={`${btnSecondary} whitespace-nowrap`} disabled={!form.resourceHost || busy} onClick={() => void form.fetchSshFingerprint()}>
          <Fingerprint size={12} />
          {t('ops.environments.fetchFingerprint')}
        </button>
      </div>
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.fingerprintHelp')}</p>

      <div className="grid grid-cols-[92px_minmax(0,1fr)] gap-2.5 md:col-span-2">
        <input
          aria-label={t('ops.environments.nginxStubStatusPort')}
          className={input}
          type="number"
          min="1"
          max="65535"
          placeholder={t('ops.environments.nginxStubStatusPortPlaceholder')}
          value={form.nginxStubPort}
          onChange={event => form.setNginxStubPort(event.target.value)}
        />
        <input
          aria-label={t('ops.environments.nginxStubStatusPath')}
          className={`${input} font-mono`}
          placeholder={t('ops.environments.nginxStubStatusPathPlaceholder')}
          value={form.nginxStubPath}
          onChange={event => form.setNginxStubPath(event.target.value)}
        />
      </div>
      <small className={`${hint} md:col-span-2`}>{t('ops.environments.nginxStubStatusHelp')}</small>

      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.nginxLogFiles')}</span>
        <textarea
          aria-label={t('ops.environments.nginxLogFiles')}
          className={`${textarea} min-h-20 font-mono`}
          placeholder={'/var/log/nginx/access.log\n/var/log/nginx/error.log'}
          value={form.nginxLogFiles}
          onChange={event => form.setNginxLogFiles(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.nginxLogFilesHelp')}</small>
      </label>

      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.nginxBinary')}</span>
        <input
          aria-label={t('ops.environments.nginxBinary')}
          className={`${input} font-mono`}
          placeholder="nginx"
          value={form.nginxBinary}
          onChange={event => form.setNginxBinary(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.nginxBinaryHelp')}</small>
      </label>

      <p className={`${hint} md:col-span-2`}>{t('ops.environments.nginxHelp')}</p>
    </>
  );
}
