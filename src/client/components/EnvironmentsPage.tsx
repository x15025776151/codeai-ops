import { Fragment } from 'react';
import { Activity, Copy, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { normalizeEnvironmentName, projectEnvironmentNames } from '../../shared/contracts.js';
import { DOCKER_DEFAULT_SOCKET_PATH, RESOURCE_DEFAULT_PORTS, RESOURCE_KINDS } from '../../shared/resourceKinds.js';
import { request } from '../api.js';
import { useResourceHealth } from '../hooks/useResourceHealth.js';
import { useOpsHost } from '../host.js';
import { RESOURCE_KIND_UI, formatResourceEndpoint } from '../resourceKinds.js';
import type { OpsState } from '../useOpsApp.js';
import { useResourceForm, type ResourceValidationKey, type ResourceValidationStatus } from '../useResourceForm.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input } from '../styles.js';
import { DockerResourceFields } from './DockerResourceFields.js';
import { DuplicateResourcePanel } from './DuplicateResourcePanel.js';
import { GrafanaResourceFields } from './GrafanaResourceFields.js';
import { HttpResourceFields } from './HttpResourceFields.js';
import { KafkaResourceFields } from './KafkaResourceFields.js';
import { KubernetesResourceFields } from './KubernetesResourceFields.js';
import { NginxResourceFields } from './NginxResourceFields.js';
import { PrometheusResourceFields } from './PrometheusResourceFields.js';
import { RedisResourceFields } from './RedisResourceFields.js';
import { SkywalkingResourceFields } from './SkywalkingResourceFields.js';
import { SqlRuntimeResourceFields } from './SqlRuntimeResourceFields.js';
import { SshResourceFields } from './SshResourceFields.js';

const VALIDATION_KEYS: Record<ResourceValidationKey, string> = {
  validating: 'ops.environments.validating',
  'validating-edit': 'ops.environments.validatingEdit',
  testing: 'ops.environments.testingConnection',
  'test-passed': 'ops.environments.testPassed',
  'fingerprint-progress': 'ops.environments.fetchFingerprintProgress',
  'fingerprint-done': 'ops.environments.fetchFingerprintDone',
};

const URL_BASED_KINDS = new Set(['http', 'grafana', 'skywalking', 'prometheus']);

export function EnvironmentsPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const host = useOpsHost();
  const form = useResourceForm({ projects: ops.projects, request, refresh: ops.refresh, setBusy: ops.setBusy, setError: ops.setError });
  const health = useResourceHealth(ops.setError);
  const validationText = (status: ResourceValidationStatus) => {
    if (!status) return '';
    return status.kind === 'status' ? t(VALIDATION_KEYS[status.key]) : status.message;
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div>
        <span className={eyebrow}>{t('ops.environments.eyebrow')}</span>
        <h2 className="mt-0.5 text-lg font-semibold text-slate-800 dark:text-slate-200">{t('ops.environments.title')}</h2>
        <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.environments.intro')}</p>
      </div>

      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
        {ops.projects.map(item => {
          const formOpen = form.environmentFormProject === item.id;
          const groups = projectEnvironmentNames(item);
          const selectedGroup = normalizeEnvironmentName(form.resourceGroup);
          const dockerSocket = form.resourceKind === 'docker' && form.resourceDockerTransport === 'socket';
          const redisCluster = form.resourceKind === 'redis' && form.resourceRedisMode === 'cluster';
          const isKafka = form.resourceKind === 'kafka';
          const isUrlKind = URL_BASED_KINDS.has(form.resourceKind);
          return (
            <article key={item.id} className={`${card} min-w-0 p-4`}>
              <h3 className="truncate text-sm font-semibold text-slate-800 dark:text-slate-200">{item.name}</h3>
              <p className="mt-1 break-all font-mono text-[10px] text-slate-400 dark:text-slate-500">{item.repositories.map(repository => repository.name).join(' · ')}</p>

              <div className="mt-3 space-y-3">
                {groups.map(group => {
                  const resources = item.resources.filter(resource => normalizeEnvironmentName(resource.environment ?? 'default') === group);
                  const enabledIds = resources.filter(resource => resource.enabled !== false).map(resource => resource.id);
                  const groupChecking = health.isGroupChecking(item.id, group);
                  return (
                    <div key={group} className="space-y-2">
                      <div className="flex items-center justify-between gap-2 px-0.5">
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          {group}
                        </span>
                        <div className="flex items-center gap-2">
                          {enabledIds.length > 0 && (
                            <button
                              type="button"
                              disabled={groupChecking}
                              onClick={() => void health.checkGroup(item.id, group, enabledIds)}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 disabled:opacity-50 dark:border-slate-700/50 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                            >
                              {groupChecking ? <Loader2 size={10} className="animate-spin" /> : <Activity size={10} />}
                              {groupChecking ? t('ops.environments.checking') : t('ops.environments.checkGroup')}
                            </button>
                          )}
                          <span className="font-mono text-[9px] text-slate-400 dark:text-slate-500">{resources.length}</span>
                        </div>
                      </div>
                      {resources.map(resource => {
                        const enabled = resource.enabled !== false;
                        const meta = RESOURCE_KIND_UI[resource.kind];
                        const status = health.byResource[resource.id];
                        const duplicatingHere = ops.duplicatingResource?.projectId === item.id && ops.duplicatingResource.resource.id === resource.id ? ops.duplicatingResource : undefined;
                        return (
                          <Fragment key={resource.id}>
                            <div className={`rounded-lg border border-slate-100 px-2.5 py-2 dark:border-slate-700/40 ${enabled ? '' : 'opacity-60'}`}>
                              <div className="flex items-center gap-2.5">
                              <span className={`flex h-7 w-16 shrink-0 items-center justify-center rounded-md font-mono text-[9px] font-medium ${meta.badgeClass}`}>
                                {meta.badgeLabel}
                              </span>
                              <div className="min-w-0 flex-1">
                                <b className="flex items-center gap-1.5 truncate text-xs font-medium text-slate-700 dark:text-slate-200">
                                  {resource.name}
                                  {!enabled && (
                                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[9px] font-medium text-slate-500 dark:bg-obsidian-700 dark:text-slate-400">
                                      {t('ops.environments.resourceDisabled')}
                                    </span>
                                  )}
                                  {status?.checking ? (
                                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[9px] font-medium text-blue-600 dark:bg-blue-500/10 dark:text-blue-400">
                                      <Loader2 size={9} className="animate-spin" />
                                      {t('ops.environments.checking')}
                                    </span>
                                  ) : status?.result ? (
                                    <span
                                      title={t('ops.environments.checkedAt', { time: new Date(status.result.checkedAt).toLocaleTimeString() })}
                                      className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-medium ${
                                        status.result.ok
                                          ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400'
                                          : 'bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400'
                                      }`}
                                    >
                                      {status.result.ok
                                        ? t('ops.environments.healthOk', { ms: status.result.latencyMs })
                                        : t('ops.environments.healthFailed')}
                                    </span>
                                  ) : null}
                                </b>
                                <small className="block truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">
                                  {formatResourceEndpoint(resource, t, { includeDockerSsh: true })} · {t('ops.common.savedVerified')}
                                </small>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  title={t('ops.environments.checkResource')}
                                  aria-label={t('ops.environments.checkResource')}
                                  disabled={status?.checking}
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-blue-50 hover:text-blue-600 disabled:opacity-50 dark:text-slate-500 dark:hover:bg-blue-500/10 dark:hover:text-blue-400"
                                  onClick={() => void health.checkOne(item.id, resource.id)}
                                >
                                  {status?.checking ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
                                </button>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={enabled}
                                  aria-label={enabled ? t('ops.environments.toggleResourceOn', { name: resource.name }) : t('ops.environments.toggleResourceOff', { name: resource.name })}
                                  title={enabled ? t('ops.environments.toggleResourceOn', { name: resource.name }) : t('ops.environments.toggleResourceOff', { name: resource.name })}
                                  disabled={ops.busy}
                                  onClick={() => void ops.toggleResource(item.id, resource.id, !enabled)}
                                  className={`relative h-4 w-7 shrink-0 rounded-full transition-colors disabled:opacity-50 ${enabled ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-600'}`}
                                >
                                  <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-all ${enabled ? 'left-3.5' : 'left-0.5'}`} />
                                </button>
                                <button
                                  type="button"
                                  title={t('ops.environments.duplicateResource')}
                                  aria-label={t('ops.environments.duplicateResource')}
                                  disabled={ops.busy}
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:text-slate-500 dark:hover:bg-slate-700/50 dark:hover:text-slate-300"
                                  onClick={() => ops.setDuplicatingResource({ projectId: item.id, resource, environment: resource.environment ?? 'default' })}
                                >
                                  <Copy size={12} />
                                </button>
                                <button
                                  type="button"
                                  title={t('ops.environments.edit')}
                                  aria-label={t('ops.environments.edit')}
                                  disabled={ops.busy}
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:text-slate-500 dark:hover:bg-slate-700/50 dark:hover:text-slate-300"
                                  onClick={() => { form.setEnvironmentFormProject(item.id); form.editResource(resource); }}
                                >
                                  <Pencil size={12} />
                                </button>
                                <button
                                  type="button"
                                  title={t('ops.environments.deleteResource')}
                                  aria-label={t('ops.environments.deleteResource')}
                                  disabled={ops.busy}
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 dark:text-slate-500 dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
                                  onClick={() => { if (window.confirm(t('ops.environments.confirmRemoveResource', { name: resource.name }))) void ops.removeResource(item.id, resource.id); }}
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                              </div>
                              {status?.result && !status.result.ok && status.result.error && (
                                <p className="mt-1.5 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[10.5px] leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
                                  {status.result.error}
                                </p>
                              )}
                            </div>
                            {duplicatingHere && (
                              <DuplicateResourcePanel
                                duplicating={duplicatingHere}
                                datalistId={`env-${item.id}`}
                                busy={ops.busy}
                                onChange={ops.setDuplicatingResource}
                                onCancel={() => ops.setDuplicatingResource(undefined)}
                                onConfirm={async () => {
                                  const copy = await ops.duplicateResource(item.id, resource.id, duplicatingHere.environment.trim());
                                  if (copy) { form.setEnvironmentFormProject(item.id); form.editResource(copy); }
                                }}
                              />
                            )}
                          </Fragment>
                        );
                      })}
                    </div>
                  );
                })}
                {!groups.length && (
                  <div className="rounded-lg border border-dashed border-slate-200 px-3 py-4 text-[11px] leading-relaxed text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                    {t('ops.environments.emptyProject')}
                  </div>
                )}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={ops.busy}
                  aria-expanded={formOpen}
                  className="flex min-w-0 flex-1 items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-300 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                  onClick={() => { form.resetResourceForm(); form.setEnvironmentFormProject(formOpen ? '' : item.id); }}
                >
                  <span className="flex items-center gap-1.5"><Plus size={13} />{formOpen ? t('ops.environments.collapseForm') : t('ops.environments.addResource')}</span>
                </button>
                {host.renderEnvironmentActions?.({ project: item, busy: ops.busy, refresh: ops.refresh })}
              </div>

              {formOpen && (
                <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900">
                  <h4 className="mb-1 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {form.editingResource ? t('ops.environments.editResource', { name: form.editingResource.name }) : t('ops.environments.addResource')}
                  </h4>
                  <span className={eyebrow}>{form.editingResource ? t('ops.environments.editEyebrow') : t('ops.environments.addEyebrow')}</span>

                  <form className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2" onSubmit={form.editingResource ? form.updateResource : form.addResource}>
                    <select
                      aria-label={t('ops.environments.kind')}
                      disabled={!!form.editingResource}
                      className={`${input} md:col-span-2`}
                      value={form.resourceKind}
                      onChange={event => {
                        const next = event.target.value as typeof form.resourceKind;
                        form.setResourceKind(next);
                        form.setResourcePort(RESOURCE_DEFAULT_PORTS[next]);
                        if (next === 'kubernetes') { form.setResourceScheme('https'); form.setResourceBasePath(''); }
                        if (next === 'redis') form.setResourceRedisMode('standalone');
                        if (next === 'docker') { form.setResourceDockerTransport('socket'); form.setResourceScheme('http'); form.setResourceSocketPath(DOCKER_DEFAULT_SOCKET_PATH); form.setResourceContainers(''); }
                        form.setVia('');
                        form.setResourceValidation(null);
                      }}
                    >
                      {RESOURCE_KINDS.map(kind => (
                        <option key={kind} value={kind}>{t(RESOURCE_KIND_UI[kind].labelKey)}</option>
                      ))}
                    </select>
                    {form.resourceKind === 'redis' && <RedisResourceFields form={form} cluster={redisCluster} />}
                    <div className="md:col-span-2">
                      <input
                        aria-label={t('ops.environments.environment')}
                        className={input}
                        list={`env-${item.id}`}
                        placeholder={t('ops.environments.environmentPlaceholder')}
                        value={form.resourceGroup}
                        required
                        onChange={event => form.setResourceGroup(event.target.value)}
                      />
                      <datalist id={`env-${item.id}`}>
                        {groups.map(group => <option key={group} value={group} />)}
                      </datalist>
                      <p className={`${hint} mt-1`}>{t('ops.environments.environmentHelp')}</p>
                    </div>

                    <input aria-label={t('ops.environments.name')} className={`${input} ${dockerSocket || isKafka ? 'md:col-span-2' : ''}`} placeholder={t('ops.environments.name')} value={form.resourceName} onChange={event => form.setResourceName(event.target.value)} required />
                    {!dockerSocket && !redisCluster && !isUrlKind && !isKafka && <input aria-label={t('ops.environments.host')} className={input} placeholder={t('ops.environments.host')} value={form.resourceHost} onChange={event => form.setResourceHost(event.target.value)} required />}
                    {!dockerSocket && !isUrlKind && !isKafka && (
                      <div className={`grid gap-2.5 ${form.resourceKind === 'docker' || redisCluster ? '' : 'grid-cols-[92px_minmax(0,1fr)]'}`}>
                        {!redisCluster && <input aria-label={t('ops.environments.port')} className={input} type="number" min="1" max="65535" value={form.resourcePort} onChange={event => form.setResourcePort(Number(event.target.value))} required />}
                        {form.resourceKind !== 'kubernetes' && form.resourceKind !== 'docker' && (
                          <input
                            aria-label={t('ops.environments.username')}
                            className={input}
                            placeholder={form.resourceKind === 'redis' ? t('ops.environments.usernameRedis') : form.resourceKind === 'runtime' ? t('ops.environments.usernameRuntime') : t('ops.environments.username')}
                            value={form.resourceUser}
                            onChange={event => form.setResourceUser(event.target.value)}
                            required={form.resourceKind !== 'redis' && !(form.resourceKind === 'runtime' && form.resourceAuth !== 'basic')}
                          />
                        )}
                      </div>
                    )}

                    {form.resourceKind === 'redis' && !redisCluster && (
                      <div className="md:col-span-2">
                        <input aria-label={t('ops.environments.redisDb')} className={input} type="number" min="0" max="9999" value={form.resourceDb} onChange={event => form.setResourceDb(Number(event.target.value))} required />
                        <p className={`${hint} mt-1`}>{t('ops.environments.redisDbHelp')}</p>
                      </div>
                    )}

                    {(form.resourceKind !== 'runtime' || form.resourceAuth !== 'none') && form.resourceKind !== 'docker' && !isUrlKind && !isKafka && (
                      <input
                        aria-label={t('ops.environments.secret')}
                        autoComplete="new-password"
                        className={`${input} md:col-span-2`}
                        type="password"
                        placeholder={form.editingResource ? t('ops.environments.secretKeep') : form.resourceKind === 'kubernetes' ? t('ops.environments.secretKubernetes') : form.resourceKind === 'runtime' ? t('ops.environments.secretRuntime') : t('ops.environments.secretDefault')}
                        value={form.resourceSecret}
                        onChange={event => form.setResourceSecret(event.target.value)}
                        required={!form.editingResource}
                      />
                    )}

                    {form.resourceKind === 'ssh' && <SshResourceFields form={form} busy={ops.busy} />}
                    {form.resourceKind === 'kubernetes' && <KubernetesResourceFields form={form} />}
                    {form.resourceKind === 'docker' && <DockerResourceFields form={form} socket={dockerSocket} busy={ops.busy} />}
                    {form.resourceKind === 'http' && <HttpResourceFields form={form} />}
                    {form.resourceKind === 'grafana' && <GrafanaResourceFields form={form} />}
                    {form.resourceKind === 'nginx' && <NginxResourceFields form={form} busy={ops.busy} />}
                    {form.resourceKind === 'skywalking' && <SkywalkingResourceFields form={form} />}
                    {form.resourceKind === 'prometheus' && <PrometheusResourceFields form={form} />}
                    {form.resourceKind === 'kafka' && <KafkaResourceFields form={form} project={item} selectedGroup={selectedGroup} />}
                    {(form.resourceKind === 'mysql' || form.resourceKind === 'postgresql' || form.resourceKind === 'redis' || form.resourceKind === 'runtime') && (
                      <SqlRuntimeResourceFields form={form} project={item} selectedGroup={selectedGroup} />
                    )}

                    <div className="flex flex-wrap gap-2 pt-1 md:col-span-2">
                      <button type="button" className={`${btnSecondary} h-9`} disabled={ops.busy} onClick={() => void form.testResourceConnection()}>
                        <Activity size={12} />
                        {t('ops.environments.testConnection')}
                      </button>
                      <button className={`${btnPrimary} h-9`} disabled={ops.busy}>
                        {ops.busy ? t('ops.environments.verifying') : form.editingResource ? t('ops.environments.saveEdit') : t('ops.environments.verifyAdd')}
                      </button>
                      {form.editingResource && (
                        <button type="button" className={`${btnSecondary} h-9`} disabled={ops.busy} onClick={form.resetResourceForm}>{t('ops.common.cancel')}</button>
                      )}
                    </div>

                    {form.resourceValidation && (
                      <div className={`rounded-lg border-l-2 px-3 py-2 text-[11px] leading-relaxed md:col-span-2 ${
                        form.resourceValidation.kind === 'error'
                          ? 'border-rose-400 bg-rose-50 text-rose-600 dark:border-rose-500 dark:bg-rose-500/10 dark:text-rose-300'
                          : form.resourceValidation.key === 'test-passed'
                            ? 'border-emerald-400 bg-emerald-50 text-emerald-700 dark:border-emerald-500 dark:bg-emerald-500/10 dark:text-emerald-300'
                            : 'border-blue-400 bg-blue-50 text-slate-600 dark:border-blue-500 dark:bg-blue-500/10 dark:text-slate-300'
                      }`}>
                        {validationText(form.resourceValidation)}
                      </div>
                    )}
                  </form>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
