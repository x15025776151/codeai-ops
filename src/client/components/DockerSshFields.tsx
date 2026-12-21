import { Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { OpsState } from '../useOpsApp.js';
import { btnSecondary, hint, input, label } from '../styles.js';

/** Docker 资源的连接方式与内嵌 SSH 连接信息（主机即运行 Docker 的机器）。 */
export function DockerSshFields({ ops, socket, editing }: { ops: OpsState; socket: boolean; editing: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.connectionMode')}</span>
        <select
          className={input}
          value={ops.dockerSshEnabled ? 'ssh' : 'direct'}
          onChange={event => ops.setDockerSshEnabled(event.target.value === 'ssh')}
        >
          <option value="direct">{socket ? t('ops.environments.dockerDirectLocal') : t('ops.environments.dockerDirectTcp')}</option>
          <option value="ssh">{t('ops.environments.dockerViaSsh')}</option>
        </select>
        <small className={hint}>{ops.dockerSshEnabled ? t('ops.environments.dockerViaSshHelp') : t('ops.environments.dockerDirectHelp')}</small>
      </label>

      {ops.dockerSshEnabled && (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)_92px] gap-2.5 md:col-span-2">
            <input aria-label={t('ops.environments.dockerSshHost')} className={input} placeholder={t('ops.environments.dockerSshHost')} value={ops.dockerSshHost} onChange={event => ops.setDockerSshHost(event.target.value)} required />
            <input aria-label={t('ops.environments.dockerSshPort')} className={input} type="number" min="1" max="65535" value={ops.dockerSshPort} onChange={event => ops.setDockerSshPort(Number(event.target.value))} required />
          </div>
          <input aria-label={t('ops.environments.dockerSshUsername')} className={input} placeholder={t('ops.environments.dockerSshUsername')} value={ops.dockerSshUser} onChange={event => ops.setDockerSshUser(event.target.value)} required />
          <input
            aria-label={t('ops.environments.dockerSshSecret')}
            autoComplete="new-password"
            className={input}
            type="password"
            placeholder={editing ? t('ops.environments.secretKeep') : t('ops.environments.dockerSshSecret')}
            value={ops.dockerSshSecret}
            onChange={event => ops.setDockerSshSecret(event.target.value)}
            required={!editing}
          />
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 md:col-span-2">
            <input className={`${input} font-mono`} placeholder={t('ops.environments.fingerprint')} value={ops.dockerSshFingerprint} onChange={event => ops.setDockerSshFingerprint(event.target.value)} required />
            <button type="button" className={`${btnSecondary} whitespace-nowrap`} disabled={!ops.dockerSshHost || ops.busy} onClick={() => void ops.fetchSshFingerprint()}>
              <Fingerprint size={12} />
              {t('ops.environments.fetchFingerprint')}
            </button>
          </div>
          <small className={`${hint} md:col-span-2`}>{t('ops.environments.dockerSshHelp')}</small>
        </>
      )}
    </>
  );
}
