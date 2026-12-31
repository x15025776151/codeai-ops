import { useTranslation } from 'react-i18next';
import { KAFKA_AUTH_MECHANISMS, normalizeEnvironmentName, type KafkaAuthMechanism, type Project, type Resource } from '../../shared/contracts.js';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';

/** Kafka 资源的专属表单字段：Brokers、SASL 认证、TLS、可选 SSH 跳板机与消息抽样开关。 */
export function KafkaResourceFields({ form, project, selectedGroup }: {
  form: ResourceFormState;
  project: Project;
  selectedGroup: string;
}) {
  const { t } = useTranslation();
  const jumpHosts = project.resources.filter(
    (resource): resource is Extract<Resource, { kind: 'ssh' }> =>
      resource.kind === 'ssh' && (!selectedGroup || normalizeEnvironmentName(resource.environment ?? 'default') === selectedGroup),
  );
  return (
    <>
      <div className="md:col-span-2">
        <textarea
          aria-label={t('ops.environments.kafkaBrokers')}
          className={`${textarea} min-h-20 font-mono`}
          placeholder={t('ops.environments.kafkaBrokersPlaceholder')}
          value={form.kafkaBrokers}
          onChange={event => form.setKafkaBrokers(event.target.value)}
          required
        />
        <p className={`${hint} mt-1`}>{t('ops.environments.kafkaBrokersHelp')}</p>
      </div>
      <label className={`${label} space-y-1.5`}>
        <span>{t('ops.environments.kafkaAuth')}</span>
        <select
          aria-label={t('ops.environments.kafkaAuth')}
          className={input}
          value={form.kafkaAuth}
          onChange={event => form.setKafkaAuth(event.target.value as KafkaAuthMechanism)}
        >
          {KAFKA_AUTH_MECHANISMS.map(option => <option key={option} value={option}>{t(`ops.environments.kafkaAuth_${option}`)}</option>)}
        </select>
      </label>
      <label className={`${label} space-y-1.5`}>
        <span>{t('ops.environments.viaJumpHost')}</span>
        <select aria-label={t('ops.environments.viaJumpHost')} className={input} value={form.via} onChange={event => form.setVia(event.target.value)}>
          <option value="">{t('ops.environments.directConnect')}</option>
          {jumpHosts.map(resource => <option key={resource.id} value={resource.id}>{resource.name} ({resource.host})</option>)}
        </select>
      </label>
      {form.kafkaAuth !== 'none' && (
        <>
          <input
            aria-label={t('ops.environments.username')}
            className={input}
            placeholder={t('ops.environments.username')}
            value={form.resourceUser}
            onChange={event => form.setResourceUser(event.target.value)}
            required
          />
          <input
            aria-label={t('ops.environments.secret')}
            autoComplete="new-password"
            className={input}
            type="password"
            placeholder={form.editingResource ? t('ops.environments.secretKeep') : t('ops.environments.secretDefault')}
            value={form.resourceSecret}
            onChange={event => form.setResourceSecret(event.target.value)}
            required={!form.editingResource}
          />
        </>
      )}
      <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.kafkaTls} onChange={event => form.setKafkaTls(event.target.checked)} />
        {t('ops.environments.kafkaTls')}
      </label>
      {form.kafkaTls && (
        <>
          <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
            <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.kafkaInsecureTls} onChange={event => form.setKafkaInsecureTls(event.target.checked)} />
            {t('ops.environments.kafkaInsecure')}
          </label>
          <textarea
            aria-label={t('ops.environments.kafkaCaCert')}
            className={`${textarea} min-h-16 font-mono md:col-span-2`}
            placeholder={t('ops.environments.kafkaCaCert')}
            value={form.kafkaCaCert}
            onChange={event => form.setKafkaCaCert(event.target.value)}
          />
        </>
      )}
      <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.kafkaAllowPeek} onChange={event => form.setKafkaAllowPeek(event.target.checked)} />
        {t('ops.environments.kafkaAllowPeek')}
      </label>
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.kafkaHelp')}</p>
    </>
  );
}
