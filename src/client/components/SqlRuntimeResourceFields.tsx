import { useTranslation } from 'react-i18next';
import { normalizeEnvironmentName, type Project } from '../../shared/contracts.js';
import { RUNTIME_PROVIDERS, runtimeDefaultBasePath, type RuntimeProviderId } from '../../shared/runtime.js';
import type { ResourceFormState } from '../useResourceForm.js';
import { hint, input, label } from '../styles.js';

/** 支持 SSH 跳板机的资源（MySQL / PostgreSQL / Redis / Runtime）专属字段。 */
export function SqlRuntimeResourceFields({ form, project, selectedGroup }: { form: ResourceFormState; project: Project; selectedGroup: string }) {
  const { t } = useTranslation();
  return (
    <>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.connectionMode')}</span>
        <select
          className={input}
          value={form.via ? `ssh:${form.via}` : 'direct'}
          onChange={event => form.setVia(event.target.value === 'direct' ? '' : event.target.value.slice(4))}
        >
          <option value="direct">{t('ops.environments.direct')}</option>
          {project.resources
            .filter(resource => resource.kind === 'ssh' && normalizeEnvironmentName(resource.environment ?? 'default') === selectedGroup)
            .map(resource => (
              <option key={resource.id} value={`ssh:${resource.id}`}>{t('ops.environments.viaSsh', { name: resource.name })}</option>
            ))}
        </select>
        <small className={hint}>{form.via ? t('ops.environments.viaSshHelp') : t('ops.environments.directHelp')}</small>
      </label>

      {form.resourceKind === 'runtime' && (
        <>
          <select
            aria-label={t('ops.environments.runtimeProvider')}
            className={input}
            value={form.resourceProvider}
            onChange={event => {
              const previous = form.resourceProvider;
              const next = event.target.value as RuntimeProviderId;
              form.setResourceProvider(next);
              if (!form.resourceBasePath || form.resourceBasePath === runtimeDefaultBasePath(previous)) {
                form.setResourceBasePath(runtimeDefaultBasePath(next));
              }
            }}
          >
            {Object.entries(RUNTIME_PROVIDERS).map(([id, meta]) => <option key={id} value={id}>{meta.label}</option>)}
          </select>
          <select aria-label={t('ops.environments.scheme')} className={input} value={form.resourceScheme} onChange={event => form.setResourceScheme(event.target.value as 'http' | 'https')}>
            <option value="http">http</option>
            <option value="https">https</option>
          </select>
          <input aria-label={t('ops.environments.basePath')} className={input} placeholder={t('ops.environments.basePath')} value={form.resourceBasePath} onChange={event => form.setResourceBasePath(event.target.value)} required />
          <select aria-label={t('ops.environments.auth')} className={input} value={form.resourceAuth} onChange={event => form.setResourceAuth(event.target.value as 'none' | 'basic' | 'bearer')}>
            <option value="none">{t('ops.environments.authNone')}</option>
            <option value="basic">{t('ops.environments.authBasic')}</option>
            <option value="bearer">{t('ops.environments.authBearer')}</option>
          </select>
          <p className={`${hint} md:col-span-2`}>{t(form.resourceProvider === 'vllm-metrics' ? 'ops.environments.runtimeHelpVllmMetrics' : 'ops.environments.runtimeHelp')}</p>
        </>
      )}

      {(form.resourceKind === 'mysql' || form.resourceKind === 'postgresql') && (
        <>
          <input aria-label={t('ops.environments.database')} className={`${input} md:col-span-2`} placeholder={t('ops.environments.database')} value={form.database} onChange={event => form.setDatabase(event.target.value)} required />
          <p className={`${hint} md:col-span-2`}>{t('ops.environments.databaseHelp')}</p>
          {form.resourceKind === 'postgresql' && (
            <>
              <input aria-label={t('ops.environments.schema')} className={`${input} md:col-span-2`} placeholder={t('ops.environments.schemaPlaceholder')} value={form.resourceSchema} onChange={event => form.setResourceSchema(event.target.value)} />
              <p className={`${hint} md:col-span-2`}>{t('ops.environments.schemaHelp')}</p>
            </>
          )}
        </>
      )}
    </>
  );
}
