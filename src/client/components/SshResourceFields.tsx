import { Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { btnSecondary, hint, input, textarea } from '../styles.js';

/** SSH 主机资源的专属表单字段：主机指纹、日志路径白名单与 systemd 单元白名单。 */
export function SshResourceFields({ form, busy }: { form: ResourceFormState; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 md:col-span-2">
        <input className={input} placeholder={t('ops.environments.fingerprint')} value={form.fingerprint} onChange={event => form.setFingerprint(event.target.value)} required />
        <button type="button" className={`${btnSecondary} whitespace-nowrap`} disabled={!form.resourceHost || busy} onClick={() => void form.fetchSshFingerprint()}>
          <Fingerprint size={12} />
          {t('ops.environments.fetchFingerprint')}
        </button>
      </div>
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.fingerprintHelp')}</p>
      <textarea className={`${textarea} min-h-20 md:col-span-2`} placeholder={t('ops.environments.logsPlaceholder')} value={form.logs} onChange={event => form.setLogs(event.target.value)} />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.logsHelp')}</p>
      <input className={`${input} md:col-span-2`} placeholder={t('ops.environments.units')} value={form.units} onChange={event => form.setUnits(event.target.value)} />
    </>
  );
}
