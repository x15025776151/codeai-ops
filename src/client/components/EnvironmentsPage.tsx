import { Fragment } from 'react';
import { Copy, Fingerprint, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RUNTIME_PROVIDERS, runtimeDefaultBasePath, type RuntimeProviderId } from '../../shared/runtime.js';
import { normalizeEnvironmentName, type Resource } from '../../shared/contracts.js';
import { DOCKER_DEFAULT_SOCKET_PATH, RESOURCE_DEFAULT_PORTS } from '../../shared/resourceKinds.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input, label, textarea } from '../styles.js';
import { DuplicateResourcePanel } from './DuplicateResourcePanel.js';
import { DockerSshFields } from './DockerSshFields.js';
import { GrafanaResourceFields } from './GrafanaResourceFields.js';
import { HttpResourceFields } from './HttpResourceFields.js';
import { NginxResourceFields } from './NginxResourceFields.js';
import { RedisResourceFields } from './RedisResourceFields.js'; import { SkywalkingResourceFields } from './SkywalkingResourceFields.js';

const KIND_BADGE: Record<Resource['kind'], string> = {
  ssh: 'bg-sky-50 text-sky-600 dark:bg-sky-500/10 dark:text-sky-400',
  mysql: 'bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400',
  postgresql: 'bg-violet-50 text-violet-600 dark:bg-violet-500/10 dark:text-violet-400',
  redis: 'bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400',
  runtime: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400',
  kubernetes: 'bg-blue-50 text-blue-600 dark:bg-blue-500/10 dark:text-blue-400',
  docker: 'bg-cyan-50 text-cyan-600 dark:bg-cyan-500/10 dark:text-cyan-400',
  http: 'bg-teal-50 text-teal-600 dark:bg-teal-500/10 dark:text-teal-400',
  nginx: 'bg-lime-50 text-lime-600 dark:bg-lime-500/10 dark:text-lime-400',
  grafana: 'bg-orange-50 text-orange-600 dark:bg-orange-500/10 dark:text-orange-400', skywalking: 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400',
};

const VALIDATION_KEYS: Record<string, string> = {
  validating: 'ops.environments.validating',
  'validating-edit': 'ops.environments.validatingEdit',
  'fingerprint-progress': 'ops.environments.fetchFingerprintProgress',
  'fingerprint-done': 'ops.environments.fetchFingerprintDone',
};

export function EnvironmentsPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const validationText = (value: string) => {
    const key = VALIDATION_KEYS[value];
    return key ? t(key) : value;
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
          const formOpen = ops.environmentFormProject === item.id;
          const groups = ['default', ...Array.from(new Set(item.resources.map(resource => normalizeEnvironmentName(resource.environment ?? 'default')))).filter(group => group !== 'default').sort()];
          const selectedGroup = normalizeEnvironmentName(ops.resourceGroup) || 'default';
          const dockerSocket = ops.resourceKind === 'docker' && ops.resourceDockerTransport === 'socket';
          const redisCluster = ops.resourceKind === 'redis' && ops.resourceRedisMode === 'cluster';
          return (
            <article key={item.id} className={`${card} min-w-0 p-4`}>
              <h3 className="truncate text-sm font-semibold text-slate-800 dark:text-slate-200">{item.name}</h3>
              <p className="mt-1 break-all font-mono text-[10px] text-slate-400 dark:text-slate-500">{item.repositories.map(repository => repository.name).join(' · ')}</p>

              <div className="mt-3 space-y-3">
                {groups.map(group => {
                  const resources = item.resources.filter(resource => normalizeEnvironmentName(resource.environment ?? 'default') === group);
                  return (
                    <div key={group} className="space-y-2">
                      <div className="flex items-center justify-between px-0.5">
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          {group === 'default' ? t('ops.environments.defaultGroup') : group}
                        </span>
                        <span className="font-mono text-[9px] text-slate-400 dark:text-slate-500">{resources.length}</span>
                      </div>
                      {resources.map(resource => {
                        const enabled = resource.enabled !== false;
                        const duplicatingHere = ops.duplicatingResource?.projectId === item.id && ops.duplicatingResource.resource.id === resource.id ? ops.duplicatingResource : undefined;
                        return (
                        <Fragment key={resource.id}>
                        <div className={`flex items-center gap-2.5 rounded-lg border border-slate-100 px-2.5 py-2 dark:border-slate-700/40 ${enabled ? '' : 'opacity-60'}`}>
                          <span className={`flex h-7 w-16 shrink-0 items-center justify-center rounded-md font-mono text-[9px] font-medium ${KIND_BADGE[resource.kind]}`}>
                            {resource.kind === 'runtime' ? 'RUNTIME' : resource.kind.toUpperCase()}
                          </span>
                          <div className="min-w-0 flex-1">
                            <b className="flex items-center gap-1.5 truncate text-xs font-medium text-slate-700 dark:text-slate-200">
                              {resource.name}
                              {!enabled && (
                                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[9px] font-medium text-slate-500 dark:bg-obsidian-700 dark:text-slate-400">
                                  {t('ops.environments.resourceDisabled')}
                                </span>
                              )}
                            </b>
                            <small className="block truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">
                              {resource.kind === 'redis' && resource.mode === 'cluster'
                                ? `${t('ops.environments.redisClusterTag')} · ${resource.seeds[0].host}:${resource.seeds[0].port}${resource.seeds.length > 1 ? ` +${resource.seeds.length - 1}` : ''}`
                                : resource.kind === 'docker' && resource.transport === 'socket'
                                  ? `${resource.socketPath}${resource.ssh ? ` · ${resource.ssh.host}` : ''}`
                                  : resource.kind === 'http' || resource.kind === 'grafana' || resource.kind === 'skywalking' ? resource.baseUrl : 'host' in resource ? `${resource.host}:${resource.port}` : ''} · {t('ops.common.connected')}
                            </small>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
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
                              onClick={() => { ops.setEnvironmentFormProject(item.id); ops.editResource(resource); }}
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
                        {duplicatingHere && (
                          <DuplicateResourcePanel
                            duplicating={duplicatingHere}
                            datalistId={`env-${item.id}`}
                            busy={ops.busy}
                            onChange={ops.setDuplicatingResource}
                            onCancel={() => ops.setDuplicatingResource(undefined)}
                            onConfirm={async () => {
                              const copy = await ops.duplicateResource(item.id, resource.id, duplicatingHere.environment.trim());
                              if (copy) { ops.setEnvironmentFormProject(item.id); ops.editResource(copy); }
                            }}
                          />
                        )}
                        </Fragment>
                        );
                      })}
                      {!resources.length && group === 'default' && (
                        <div className="rounded-lg border border-dashed border-slate-200 px-3 py-4 text-[11px] leading-relaxed text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
                          {t('ops.environments.emptyProject')}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                disabled={ops.busy}
                aria-expanded={formOpen}
                className="mt-3 flex w-full items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-300 dark:hover:border-blue-500/40 dark:hover:text-blue-400"
                onClick={() => {
                  ops.resetResourceForm();
                  ops.setEnvironmentFormProject(formOpen ? '' : item.id);
                }}
              >
                <span className="flex items-center gap-1.5"><Plus size={13} />{formOpen ? t('ops.environments.collapseForm') : t('ops.environments.addResource')}</span>
              </button>

              {formOpen && (
                <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900">
                  <h4 className="mb-1 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {ops.editingResource ? t('ops.environments.editResource', { name: ops.editingResource.name }) : t('ops.environments.addResource')}
                  </h4>
                  <span className={eyebrow}>{ops.editingResource ? t('ops.environments.editEyebrow') : t('ops.environments.addEyebrow')}</span>

                  <form className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2" onSubmit={ops.editingResource ? ops.updateResource : ops.addResource}>
                    <select
                      aria-label={t('ops.environments.kind')}
                      disabled={!!ops.editingResource}
                      className={`${input} md:col-span-2`}
                      value={ops.resourceKind}
                      onChange={event => {
                        const next = event.target.value as typeof ops.resourceKind;
                        ops.setResourceKind(next);
                        ops.setResourcePort(RESOURCE_DEFAULT_PORTS[next]);
                        if (next === 'kubernetes') { ops.setResourceScheme('https'); ops.setResourceBasePath(''); }
                        if (next === 'redis') ops.setResourceRedisMode('standalone');
                        if (next === 'docker') { ops.setResourceDockerTransport('socket'); ops.setResourceScheme('http'); ops.setResourceSocketPath(DOCKER_DEFAULT_SOCKET_PATH); ops.setResourceContainers(''); }
                        ops.setVia('');
                        ops.setResourceValidation('');
                      }}
                    >
                      <option value="ssh">{t('ops.environments.kindSsh')}</option>
                      <option value="mysql">{t('ops.environments.kindMysql')}</option>
                      <option value="postgresql">{t('ops.environments.kindPostgresql')}</option>
                      <option value="redis">{t('ops.environments.kindRedis')}</option>
                      <option value="runtime">{t('ops.environments.kindRuntime')}</option>
                      <option value="kubernetes">{t('ops.environments.kindKubernetes')}</option>
                      <option value="docker">{t('ops.environments.kindDocker')}</option>
                      <option value="http">{t('ops.environments.kindHttp')}</option>
                      <option value="nginx">{t('ops.environments.kindNginx')}</option>
                      <option value="grafana">{t('ops.environments.kindGrafana')}</option><option value="skywalking">{t('ops.environments.kindSkywalking')}</option>
                    </select>
                    {ops.resourceKind === 'redis' && <RedisResourceFields ops={ops} cluster={redisCluster} />}
                    <div className="md:col-span-2">
                      <input
                        aria-label={t('ops.environments.environment')}
                        className={input}
                        list={`env-${item.id}`}
                        placeholder={t('ops.environments.environmentPlaceholder')}
                        value={ops.resourceGroup}
                        onChange={event => ops.setResourceGroup(event.target.value)}
                      />
                      <datalist id={`env-${item.id}`}>
                        {groups.map(group => <option key={group} value={group} />)}
                      </datalist>
                      <p className={`${hint} mt-1`}>{t('ops.environments.environmentHelp')}</p>
                    </div>

                    <input aria-label={t('ops.environments.name')} className={`${input} ${dockerSocket ? 'md:col-span-2' : ''}`} placeholder={t('ops.environments.name')} value={ops.resourceName} onChange={event => ops.setResourceName(event.target.value)} required />
                    {!dockerSocket && !redisCluster && ops.resourceKind !== 'http' && ops.resourceKind !== 'grafana' && ops.resourceKind !== 'skywalking' && <input aria-label={t('ops.environments.host')} className={input} placeholder={t('ops.environments.host')} value={ops.resourceHost} onChange={event => ops.setResourceHost(event.target.value)} required />}
                    {!dockerSocket && ops.resourceKind !== 'http' && ops.resourceKind !== 'grafana' && ops.resourceKind !== 'skywalking' && (
                      <div className={`grid gap-2.5 ${ops.resourceKind === 'docker' || redisCluster ? '' : 'grid-cols-[92px_minmax(0,1fr)]'}`}>
                        {!redisCluster && <input aria-label={t('ops.environments.port')} className={input} type="number" min="1" max="65535" value={ops.resourcePort} onChange={event => ops.setResourcePort(Number(event.target.value))} required />}
                        {ops.resourceKind !== 'kubernetes' && ops.resourceKind !== 'docker' && (
                          <input
                            aria-label={t('ops.environments.username')}
                            className={input}
                            placeholder={ops.resourceKind === 'redis' ? t('ops.environments.usernameRedis') : ops.resourceKind === 'runtime' ? t('ops.environments.usernameRuntime') : t('ops.environments.username')}
                            value={ops.resourceUser}
                            onChange={event => ops.setResourceUser(event.target.value)}
                            required={ops.resourceKind !== 'redis' && !(ops.resourceKind === 'runtime' && ops.resourceAuth !== 'basic')}
                          />
                        )}
                      </div>
                    )}

                    {ops.resourceKind === 'redis' && !redisCluster && (
                      <div className="md:col-span-2">
                        <input aria-label={t('ops.environments.redisDb')} className={input} type="number" min="0" max="9999" value={ops.resourceDb} onChange={event => ops.setResourceDb(Number(event.target.value))} required />
                        <p className={`${hint} mt-1`}>{t('ops.environments.redisDbHelp')}</p>
                      </div>
                    )}

                    {(ops.resourceKind !== 'runtime' || ops.resourceAuth !== 'none') && ops.resourceKind !== 'docker' && ops.resourceKind !== 'http' && ops.resourceKind !== 'grafana' && ops.resourceKind !== 'skywalking' && (
                      <input
                        aria-label={t('ops.environments.secret')}
                        autoComplete="new-password"
                        className={`${input} md:col-span-2`}
                        type="password"
                        placeholder={ops.editingResource ? t('ops.environments.secretKeep') : ops.resourceKind === 'kubernetes' ? t('ops.environments.secretKubernetes') : ops.resourceKind === 'runtime' ? t('ops.environments.secretRuntime') : t('ops.environments.secretDefault')}
                        value={ops.resourceSecret}
                        onChange={event => ops.setResourceSecret(event.target.value)}
                        required={!ops.editingResource}
                      />
                    )}

                    {ops.resourceKind === 'ssh' ? (
                      <>
                        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 md:col-span-2">
                          <input className={input} placeholder={t('ops.environments.fingerprint')} value={ops.fingerprint} onChange={event => ops.setFingerprint(event.target.value)} required />
                          <button type="button" className={`${btnSecondary} whitespace-nowrap`} disabled={!ops.resourceHost || ops.busy} onClick={() => void ops.fetchSshFingerprint()}>
                            <Fingerprint size={12} />
                            {t('ops.environments.fetchFingerprint')}
                          </button>
                        </div>
                        <p className={`${hint} md:col-span-2`}>{t('ops.environments.fingerprintHelp')}</p>
                        <textarea className={`${textarea} min-h-20 md:col-span-2`} placeholder={t('ops.environments.logsPlaceholder')} value={ops.logs} onChange={event => ops.setLogs(event.target.value)} />
                        <p className={`${hint} md:col-span-2`}>{t('ops.environments.logsHelp')}</p>
                        <input className={`${input} md:col-span-2`} placeholder={t('ops.environments.units')} value={ops.units} onChange={event => ops.setUnits(event.target.value)} />
                      </>
                    ) : ops.resourceKind === 'kubernetes' ? (
                      <>
                        <label className={`${label} space-y-1.5 md:col-span-2`}>
                          <span>{t('ops.environments.kubernetesApi')}</span>
                          <select
                            aria-label={t('ops.environments.kubernetesApi')}
                            className={input}
                            value={ops.resourceApi}
                            onChange={event => {
                              const next = event.target.value as typeof ops.resourceApi;
                              ops.setResourceApi(next);
                              if (next === 'apiserver' && ops.resourcePort === 443) ops.setResourcePort(6443);
                              else if (next === 'dashboard' && ops.resourcePort === 6443) ops.setResourcePort(443);
                              ops.setResourceValidation('');
                            }}
                          >
                            <option value="dashboard">{t('ops.environments.kubernetesApiDashboard')}</option>
                            <option value="apiserver">{t('ops.environments.kubernetesApiApiserver')}</option>
                          </select>
                          <small className={hint}>{t('ops.environments.kubernetesApiHelp')}</small>
                        </label>
                        <select aria-label={t('ops.environments.scheme')} className={input} value={ops.resourceScheme} onChange={event => ops.setResourceScheme(event.target.value as 'http' | 'https')}>
                          <option value="http">http</option>
                          <option value="https">https</option>
                        </select>
                        {ops.resourceApi === 'dashboard' && (
                          <input aria-label={t('ops.environments.kubernetesBasePath')} className={input} placeholder={t('ops.environments.kubernetesBasePath')} value={ops.resourceBasePath} onChange={event => ops.setResourceBasePath(event.target.value)} />
                        )}
                        <input aria-label={t('ops.environments.kubernetesNamespace')} className={input} placeholder={t('ops.environments.kubernetesNamespace')} value={ops.resourceNamespace} onChange={event => ops.setResourceNamespace(event.target.value)} required />
                        <input aria-label={t('ops.environments.kubernetesWorkloads')} className={input} placeholder={t('ops.environments.kubernetesWorkloads')} value={ops.resourceWorkloads} onChange={event => ops.setResourceWorkloads(event.target.value)} />
                        <p className={`${hint} md:col-span-2`}>{t('ops.environments.kubernetesWorkloadsHelp')}</p>
                        <input aria-label={t('ops.environments.kubernetesTlsServerName')} className={input} placeholder={t('ops.environments.kubernetesTlsServerName')} value={ops.resourceTlsServerName} onChange={event => ops.setResourceTlsServerName(event.target.value)} />
                        <p className={`${hint} md:col-span-2`}>{t('ops.environments.kubernetesHelp')}</p>
                        {ops.resourceApi === 'apiserver' && (
                          <label className={`${label} space-y-1.5 md:col-span-2`}>
                            <span>{t('ops.environments.kubernetesLogFiles')}</span>
                            <textarea
                              aria-label={t('ops.environments.kubernetesLogFiles')}
                              className={`${textarea} min-h-20 font-mono`}
                              placeholder={t('ops.environments.kubernetesLogFilesPlaceholder')}
                              value={ops.resourceLogFiles}
                              onChange={event => ops.setResourceLogFiles(event.target.value)}
                            />
                            <small className={hint}>{t('ops.environments.kubernetesLogFilesHelp')}</small>
                          </label>
                        )}
                        <textarea aria-label={t('ops.environments.kubernetesCaCert')} className={`${textarea} min-h-20 font-mono md:col-span-2`} placeholder={t('ops.environments.kubernetesCaCert')} value={ops.resourceCaCert} onChange={event => ops.setResourceCaCert(event.target.value)} />
                        <p className={`${hint} md:col-span-2`}>{t('ops.environments.kubernetesCaCertHelp')}</p>
                      </>
                    ) : ops.resourceKind === 'docker' ? (
                      <>
                        <label className={`${label} space-y-1.5 md:col-span-2`}>
                          <span>{t('ops.environments.dockerTransport')}</span>
                          <select
                            aria-label={t('ops.environments.dockerTransport')}
                            className={input}
                            value={ops.resourceDockerTransport}
                            onChange={event => {
                              const next = event.target.value as 'socket' | 'tcp';
                              ops.setResourceDockerTransport(next);
                              if (next === 'tcp' && ops.resourcePort === 22) ops.setResourcePort(RESOURCE_DEFAULT_PORTS.docker);
                              ops.setResourceValidation('');
                            }}
                          >
                            <option value="socket">{t('ops.environments.dockerTransportSocket')}</option>
                            <option value="tcp">{t('ops.environments.dockerTransportTcp')}</option>
                          </select>
                        </label>

                        {dockerSocket ? (
                          <>
                            <input
                              aria-label={t('ops.environments.dockerSocketPath')}
                              className={`${input} font-mono md:col-span-2`}
                              placeholder={t('ops.environments.dockerSocketPath')}
                              value={ops.resourceSocketPath}
                              onChange={event => ops.setResourceSocketPath(event.target.value)}
                              required
                            />
                            <p className={`${hint} md:col-span-2`}>{t('ops.environments.dockerSocketPathHelp')}</p>
                          </>
                        ) : (
                          <>
                            <select aria-label={t('ops.environments.scheme')} className={input} value={ops.resourceScheme} onChange={event => ops.setResourceScheme(event.target.value as 'http' | 'https')}>
                              <option value="http">http</option>
                              <option value="https">https</option>
                            </select>
                            {ops.resourceScheme === 'https' && (
                              <>
                                <input aria-label={t('ops.environments.dockerTlsServerName')} className={input} placeholder={t('ops.environments.dockerTlsServerName')} value={ops.resourceTlsServerName} onChange={event => ops.setResourceTlsServerName(event.target.value)} />
                                <textarea
                                  aria-label={t('ops.environments.dockerCaCert')}
                                  className={`${textarea} min-h-20 font-mono md:col-span-2`}
                                  placeholder={t('ops.environments.dockerCaCert')}
                                  value={ops.resourceCaCert}
                                  onChange={event => ops.setResourceCaCert(event.target.value)}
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
                            value={ops.resourceContainers}
                            onChange={event => ops.setResourceContainers(event.target.value)}
                          />
                          <small className={hint}>{t('ops.environments.dockerContainersHelp')}</small>
                        </label>

                        <label className={`${label} space-y-1.5 md:col-span-2`}>
                          <span>{t('ops.environments.dockerLogFiles')}</span>
                          <textarea
                            aria-label={t('ops.environments.dockerLogFiles')}
                            className={`${textarea} min-h-20 font-mono`}
                            placeholder={t('ops.environments.dockerLogFilesPlaceholder')}
                            value={ops.resourceLogFiles}
                            onChange={event => ops.setResourceLogFiles(event.target.value)}
                          />
                          <small className={hint}>{t('ops.environments.dockerLogFilesHelp')}</small>
                        </label>

                        <DockerSshFields ops={ops} socket={dockerSocket} editing={Boolean(ops.editingResource)} />

                        <p className={`${hint} md:col-span-2`}>{t('ops.environments.dockerHelp')}</p>
                      </>
                    ) : ops.resourceKind === 'http' ? (
                      <HttpResourceFields ops={ops} />
                    ) : ops.resourceKind === 'grafana' ? <GrafanaResourceFields ops={ops} /> : ops.resourceKind === 'nginx' ? <NginxResourceFields ops={ops} /> : ops.resourceKind === 'skywalking' ? <SkywalkingResourceFields ops={ops} /> : (
                      <>
                        <label className={`${label} space-y-1.5 md:col-span-2`}>
                          <span>{t('ops.environments.connectionMode')}</span>
                          <select
                            className={input}
                            value={ops.via ? `ssh:${ops.via}` : 'direct'}
                            onChange={event => ops.setVia(event.target.value === 'direct' ? '' : event.target.value.slice(4))}
                          >
                            <option value="direct">{t('ops.environments.direct')}</option>
                            {item.resources.filter(resource => resource.kind === 'ssh' && normalizeEnvironmentName(resource.environment ?? 'default') === selectedGroup).map(resource => (
                              <option key={resource.id} value={`ssh:${resource.id}`}>{t('ops.environments.viaSsh', { name: resource.name })}</option>
                            ))}
                          </select>
                          <small className={hint}>{ops.via ? t('ops.environments.viaSshHelp') : t('ops.environments.directHelp')}</small>
                        </label>

                        {ops.resourceKind === 'runtime' && (
                          <>
                            <select
                              aria-label={t('ops.environments.runtimeProvider')}
                              className={input}
                              value={ops.resourceProvider}
                              onChange={event => {
                                const previous = ops.resourceProvider;
                                const next = event.target.value as RuntimeProviderId;
                                ops.setResourceProvider(next);
                                if (!ops.resourceBasePath || ops.resourceBasePath === runtimeDefaultBasePath(previous)) ops.setResourceBasePath(runtimeDefaultBasePath(next));
                              }}
                            >
                              {Object.entries(RUNTIME_PROVIDERS).map(([id, meta]) => <option key={id} value={id}>{meta.label}</option>)}
                            </select>
                            <select aria-label={t('ops.environments.scheme')} className={input} value={ops.resourceScheme} onChange={event => ops.setResourceScheme(event.target.value as 'http' | 'https')}>
                              <option value="http">http</option>
                              <option value="https">https</option>
                            </select>
                            <input aria-label={t('ops.environments.basePath')} className={input} placeholder={t('ops.environments.basePath')} value={ops.resourceBasePath} onChange={event => ops.setResourceBasePath(event.target.value)} required />
                            <select aria-label={t('ops.environments.auth')} className={input} value={ops.resourceAuth} onChange={event => ops.setResourceAuth(event.target.value as 'none' | 'basic' | 'bearer')}>
                              <option value="none">{t('ops.environments.authNone')}</option>
                              <option value="basic">{t('ops.environments.authBasic')}</option>
                              <option value="bearer">{t('ops.environments.authBearer')}</option>
                            </select>
                            <p className={`${hint} md:col-span-2`}>{t(ops.resourceProvider === 'vllm-metrics' ? 'ops.environments.runtimeHelpVllmMetrics' : 'ops.environments.runtimeHelp')}</p>
                          </>
                        )}

                        {(ops.resourceKind === 'mysql' || ops.resourceKind === 'postgresql') && (
                          <>
                            <input aria-label={t('ops.environments.database')} className={`${input} md:col-span-2`} placeholder={t('ops.environments.database')} value={ops.database} onChange={event => ops.setDatabase(event.target.value)} required />
                            <p className={`${hint} md:col-span-2`}>{t('ops.environments.databaseHelp')}</p>
                            {ops.resourceKind === 'postgresql' && (<><input aria-label={t('ops.environments.schema')} className={`${input} md:col-span-2`} placeholder={t('ops.environments.schemaPlaceholder')} value={ops.resourceSchema} onChange={event => ops.setResourceSchema(event.target.value)} /><p className={`${hint} md:col-span-2`}>{t('ops.environments.schemaHelp')}</p></>)}
                          </>
                        )}
                      </>
                    )}

                    <div className="flex flex-wrap gap-2 pt-1 md:col-span-2">
                      <button className={`${btnPrimary} h-9`} disabled={ops.busy}>
                        {ops.busy ? t('ops.environments.verifying') : ops.editingResource ? t('ops.environments.saveEdit') : t('ops.environments.verifyAdd')}
                      </button>
                      {ops.editingResource && (
                        <button type="button" className={`${btnSecondary} h-9`} disabled={ops.busy} onClick={ops.resetResourceForm}>{t('ops.common.cancel')}</button>
                      )}
                    </div>

                    {ops.resourceValidation && (
                      <div className="rounded-lg border-l-2 border-blue-400 bg-blue-50 px-3 py-2 text-[11px] leading-relaxed text-slate-600 dark:border-blue-500 dark:bg-blue-500/10 dark:text-slate-300 md:col-span-2">
                        {validationText(ops.resourceValidation)}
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
