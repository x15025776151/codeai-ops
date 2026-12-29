import { useTranslation } from 'react-i18next';
import { RESOURCE_DEFAULT_PORTS } from '../../shared/resourceKinds.js';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';
import { DockerSshFields } from './DockerSshFields.js';

/** Docker 资源的专属表单字段：传输方式、socket/TCP TLS、容器与日志白名单、内嵌 SSH。 */
export function DockerResourceFields({ form, socket, busy }: { form: ResourceFormState; socket: boolean; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.dockerTransport')}</span>
        <select
          aria-label={t('ops.environments.dockerTransport')}
          className={input}
          value={form.resourceDockerTransport}
          onChange={event => {
            const next = event.target.value as 'socket' | 'tcp';
            form.setResourceDockerTransport(next);
            if (next === 'tcp' && form.resourcePort === 22) form.setResourcePort(RESOURCE_DEFAULT_PORTS.docker);
            form.setResourceValidation(null);
          }}
        >
          <option value="socket">{t('ops.environments.dockerTransportSocket')}</option>
          <option value="tcp">{t('ops.environments.dockerTransportTcp')}</option>
        </select>
      </label>

      {socket ? (
        <>
          <input
            aria-label={t('ops.environments.dockerSocketPath')}
            className={`${input} font-mono md:col-span-2`}
            placeholder={t('ops.environments.dockerSocketPath')}
            value={form.resourceSocketPath}
            onChange={event => form.setResourceSocketPath(event.target.value)}
            required
          />
          <p className={`${hint} md:col-span-2`}>{t('ops.environments.dockerSocketPathHelp')}</p>
        </>
      ) : (
        <>
          <select aria-label={t('ops.environments.scheme')} className={input} value={form.resourceScheme} onChange={event => form.setResourceScheme(event.target.value as 'http' | 'https')}>
            <option value="http">http</option>
            <option value="https">https</option>
          </select>
          {form.resourceScheme === 'https' && (
            <>
              <input aria-label={t('ops.environments.dockerTlsServerName')} className={input} placeholder={t('ops.environments.dockerTlsServerName')} value={form.resourceTlsServerName} onChange={event => form.setResourceTlsServerName(event.target.value)} />
              <textarea
                aria-label={t('ops.environments.dockerCaCert')}
                className={`${textarea} min-h-20 font-mono md:col-span-2`}
                placeholder={t('ops.environments.dockerCaCert')}
                value={form.resourceCaCert}
                onChange={event => form.setResourceCaCert(event.target.value)}
              />
              <p className={`${hint} md:col-span-2`}>{t('ops.environments.dockerCaCertHelp')}</p>
            </>
          )}
        </>
      )}

      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.dockerContainers')}</span>
        <input
          aria-label={t('ops.environments.dockerContainers')}
          className={input}
          placeholder={t('ops.environments.dockerContainersPlaceholder')}
          value={form.resourceContainers}
          onChange={event => form.setResourceContainers(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.dockerContainersHelp')}</small>
      </label>

      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.dockerLogFiles')}</span>
        <textarea
          aria-label={t('ops.environments.dockerLogFiles')}
          className={`${textarea} min-h-20 font-mono`}
          placeholder={t('ops.environments.dockerLogFilesPlaceholder')}
          value={form.resourceLogFiles}
          onChange={event => form.setResourceLogFiles(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.dockerLogFilesHelp')}</small>
      </label>

      <DockerSshFields form={form} socket={socket} editing={Boolean(form.editingResource)} busy={busy} />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.dockerHelp')}</p>
    </>
  );
}
