import { useState } from 'react';
import type { Project, Resource } from '../shared/contracts.js';
import { DEFAULT_ENVIRONMENT } from '../shared/contracts.js';
import { runtimeDefaultBasePath, type RuntimeProviderId } from '../shared/runtime.js';
import type { K8sApiType } from '../shared/kubernetes.js';

export type ApiRequest = <T>(url: string, init?: RequestInit) => Promise<T>;

/** 环境管理表单的局部状态与动作；依赖 useOpsApp 的项目列表与请求函数，返回结构与 OpsState 兼容。 */
export function useResourceForm({ projects, request, refresh, setBusy, setError }: {
  projects: Project[];
  request: ApiRequest;
  refresh: () => Promise<void>;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
}) {
  const [resourceKind, setResourceKind] = useState<Resource['kind']>('ssh');
  const [resourceProvider, setResourceProvider] = useState<RuntimeProviderId>('go-pprof');
  const [resourceScheme, setResourceScheme] = useState<'http' | 'https'>('http');
  const [resourceBasePath, setResourceBasePath] = useState('/debug/pprof');
  const [resourceAuth, setResourceAuth] = useState<'none' | 'basic' | 'bearer'>('none');
  const [resourceNamespace, setResourceNamespace] = useState('default');
  const [resourceWorkloads, setResourceWorkloads] = useState('');
  const [resourceApi, setResourceApi] = useState<K8sApiType>('dashboard');
  const [resourceLogFiles, setResourceLogFiles] = useState('');
  const [resourceDockerTransport, setResourceDockerTransport] = useState<'socket' | 'tcp'>('socket');
  const [resourceSocketPath, setResourceSocketPath] = useState('/var/run/docker.sock');
  const [resourceContainers, setResourceContainers] = useState('');
  const [resourceTlsServerName, setResourceTlsServerName] = useState('');
  const [resourceCaCert, setResourceCaCert] = useState('');
  const [resourceName, setResourceName] = useState('');
  const [resourceHost, setResourceHost] = useState('');
  const [resourcePort, setResourcePort] = useState(22);
  const [resourceUser, setResourceUser] = useState('');
  const [resourceSecret, setResourceSecret] = useState('');
  const [fingerprint, setFingerprint] = useState('');
  const [logs, setLogs] = useState('');
  const [units, setUnits] = useState('');
  const [via, setVia] = useState('');
  const [database, setDatabase] = useState('');
  const [resourceDb, setResourceDb] = useState(0);
  const [resourceValidation, setResourceValidation] = useState('');
  const [environmentFormProject, setEnvironmentFormProject] = useState('');
  const [editingResource, setEditingResource] = useState<Resource>();
  const [resourceGroup, setResourceGroup] = useState(DEFAULT_ENVIRONMENT);

  function buildConfig() {
    if (resourceKind === 'docker') {
      const common = {
        kind: 'docker' as const,
        name: resourceName,
        containers: resourceContainers.split(/[,\s]+/).map(item => item.trim()).filter(Boolean),
        logFiles: resourceLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
        environment: resourceGroup.trim() || DEFAULT_ENVIRONMENT,
        ...(via ? { via } : {}),
      };
      if (resourceDockerTransport === 'socket') {
        return { ...common, transport: 'socket' as const, socketPath: resourceSocketPath.trim() || '/var/run/docker.sock' };
      }
      return {
        ...common,
        transport: 'tcp' as const,
        host: resourceHost,
        port: resourcePort,
        scheme: resourceScheme,
        ...(resourceTlsServerName.trim() ? { tlsServerName: resourceTlsServerName.trim() } : {}),
        ...(resourceCaCert.trim() ? { caCert: resourceCaCert.trim() } : {}),
      };
    }
    const base = { kind: resourceKind, name: resourceName, host: resourceHost, port: resourcePort, environment: resourceGroup.trim() || DEFAULT_ENVIRONMENT };
    if (resourceKind === 'kubernetes') {
      return {
        ...base,
        api: resourceApi,
        scheme: resourceScheme,
        basePath: resourceBasePath,
        namespace: resourceNamespace.trim() || 'default',
        workloads: resourceWorkloads.split(/[,\s]+/).map(item => item.trim()).filter(Boolean),
        logFiles: resourceLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
        ...(resourceTlsServerName.trim() ? { tlsServerName: resourceTlsServerName.trim() } : {}),
        ...(resourceCaCert.trim() ? { caCert: resourceCaCert.trim() } : {}),
      };
    }
    const target = { ...base, username: resourceUser };
    return resourceKind === 'ssh'
      ? { ...target, fingerprint, logs: logs.split('\n').map(item => item.trim()).filter(Boolean), units: units.split(',').map(item => item.trim()).filter(Boolean) }
      : resourceKind === 'runtime' ? { ...target, username: resourceUser.trim() || undefined, provider: resourceProvider, scheme: resourceScheme, basePath: resourceBasePath, auth: resourceAuth, ...(via ? { via } : {}) }
      : resourceKind === 'redis' ? { ...target, username: resourceUser.trim() || undefined, db: resourceDb, ...(via ? { via } : {}) }
      : { ...target, ...(via ? { via } : {}), database };
  }

  async function addResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject) return;
    setBusy(true); setError('');
    try {
      const config = buildConfig();
      setResourceValidation('validating');
      await request(`/api/v1/projects/${targetProject.id}/resources`, { method: 'POST', body: JSON.stringify({ config, ...(resourceSecret ? { secret: resourceSecret } : {}) }) });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) { setError(String(reason)); setResourceValidation(String(reason)); } finally { setBusy(false); }
  }
  function resetResourceForm() {
    setResourceKind('ssh'); setResourcePort(22); setEditingResource(undefined); setResourceName(''); setResourceHost(''); setResourceUser(''); setResourceSecret(''); setFingerprint(''); setLogs(''); setUnits(''); setVia(''); setDatabase(''); setResourceDb(0); setResourceValidation('');
    setResourceProvider('go-pprof'); setResourceScheme('http'); setResourceBasePath(runtimeDefaultBasePath('go-pprof')); setResourceAuth('none');
    setResourceNamespace('default'); setResourceWorkloads(''); setResourceTlsServerName(''); setResourceCaCert('');
    setResourceApi('dashboard'); setResourceLogFiles('');
    setResourceDockerTransport('socket'); setResourceSocketPath('/var/run/docker.sock'); setResourceContainers('');
    setResourceGroup(DEFAULT_ENVIRONMENT);
  }
  function editResource(resource: Resource) {
    resetResourceForm();
    setEditingResource(resource);
    setResourceKind(resource.kind); setResourceName(resource.name);
    if ('host' in resource) { setResourceHost(resource.host); setResourcePort(resource.port); }
    setResourceGroup(resource.environment ?? DEFAULT_ENVIRONMENT);
    setResourceUser('username' in resource ? resource.username ?? '' : '');
    setVia(resource.kind === 'ssh' || resource.kind === 'kubernetes' ? '' : resource.via ?? '');
    if (resource.kind === 'ssh') { setFingerprint(resource.fingerprint); setLogs(resource.logs.join('\n')); setUnits(resource.units.join(', ')); }
    if (resource.kind === 'mysql' || resource.kind === 'postgresql') setDatabase(resource.database);
    if (resource.kind === 'redis') setResourceDb(resource.db ?? 0);
    if (resource.kind === 'runtime') { setResourceProvider(resource.provider); setResourceScheme(resource.scheme); setResourceBasePath(resource.basePath); setResourceAuth(resource.auth); }
    if (resource.kind === 'kubernetes') {
      setResourceApi(resource.api ?? 'dashboard');
      setResourceScheme(resource.scheme); setResourceBasePath(resource.basePath); setResourceNamespace(resource.namespace);
      setResourceWorkloads(resource.workloads.join(', '));
      setResourceLogFiles((resource.logFiles ?? []).join('\n'));
      setResourceTlsServerName(resource.tlsServerName ?? ''); setResourceCaCert(resource.caCert ?? '');
    }
    if (resource.kind === 'docker') {
      setResourceDockerTransport(resource.transport);
      if (resource.transport === 'socket') {
        setResourceSocketPath(resource.socketPath);
        setResourcePort(2375);
      } else {
        setResourceScheme(resource.scheme);
        setResourceTlsServerName(resource.tlsServerName ?? ''); setResourceCaCert(resource.caCert ?? '');
      }
      setResourceContainers(resource.containers.join(', '));
      setResourceLogFiles((resource.logFiles ?? []).join('\n'));
    }
    setResourceSecret(''); setResourceValidation('');
  }
  async function updateResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject || !editingResource) return;
    setBusy(true); setResourceValidation('validating-edit'); setError('');
    try {
      const config = buildConfig();
      await request(`/api/v1/projects/${targetProject.id}/resources/${editingResource.id}`, { method: 'PUT', body: JSON.stringify({ config, ...(resourceSecret ? { secret: resourceSecret } : {}) }) });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) { setError(String(reason)); setResourceValidation(String(reason)); }
    finally { setBusy(false); }
  }
  async function fetchSshFingerprint() {
    setResourceValidation('fingerprint-progress');
    try {
      const result = await request<{ fingerprint: string }>('/api/v1/ssh/fingerprint', { method: 'POST', body: JSON.stringify({ host: resourceHost, port: resourcePort }) });
      setFingerprint(result.fingerprint);
      setResourceValidation('fingerprint-done');
    } catch (reason) {
      setResourceValidation(String(reason));
    }
  }

  return {
    resourceKind, setResourceKind,
    resourceProvider, setResourceProvider,
    resourceScheme, setResourceScheme,
    resourceBasePath, setResourceBasePath,
    resourceAuth, setResourceAuth,
    resourceNamespace, setResourceNamespace,
    resourceWorkloads, setResourceWorkloads,
    resourceApi, setResourceApi,
    resourceLogFiles, setResourceLogFiles,
    resourceDockerTransport, setResourceDockerTransport,
    resourceSocketPath, setResourceSocketPath,
    resourceContainers, setResourceContainers,
    resourceTlsServerName, setResourceTlsServerName,
    resourceCaCert, setResourceCaCert,
    resourceName, setResourceName,
    resourceGroup, setResourceGroup,
    resourceHost, setResourceHost,
    resourcePort, setResourcePort,
    resourceUser, setResourceUser,
    resourceSecret, setResourceSecret,
    fingerprint, setFingerprint,
    logs, setLogs, units, setUnits, via, setVia,
    database, setDatabase, resourceDb, setResourceDb,
    resourceValidation, setResourceValidation,
    environmentFormProject, setEnvironmentFormProject,
    editingResource,
    addResource, resetResourceForm, editResource, updateResource, fetchSshFingerprint,
  };
}
