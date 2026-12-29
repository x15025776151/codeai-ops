import { useTranslation } from 'react-i18next';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label, textarea } from '../styles.js';

export function RedisResourceFields({ form, cluster }: { form: ResourceFormState; cluster: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.redisMode')}</span>
        <select
          aria-label={t('ops.environments.redisMode')}
          className={input}
          value={form.resourceRedisMode}
          onChange={event => { form.setResourceRedisMode(event.target.value as 'standalone' | 'cluster'); form.setResourceValidation(null); }}
        >
          <option value="standalone">{t('ops.environments.redisModeStandalone')}</option>
          <option value="cluster">{t('ops.environments.redisModeCluster')}</option>
        </select>
      </label>
      {cluster && (
        <label className={`${label} space-y-1.5 md:col-span-2`}>
          <span>{t('ops.environments.redisSeeds')}</span>
          <textarea
            aria-label={t('ops.environments.redisSeeds')}
            className={`${textarea} min-h-20 font-mono`}
            placeholder={t('ops.environments.redisSeedsPlaceholder')}
            value={form.resourceRedisSeeds}
            onChange={event => form.setResourceRedisSeeds(event.target.value)}
            required
          />
          <small className={hint}>{t('ops.environments.redisSeedsHelp')}</small>
        </label>
      )}
    </>
  );
}
