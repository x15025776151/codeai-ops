import { useState } from 'react';
import type { Project, Resource } from '../shared/contracts.js';
import { DEFAULT_ENVIRONMENT, HTTP_HEADER_NAME_REGEX, normalizeEnvironmentName } from '../shared/contracts.js';
import { runtimeDefaultBasePath, type RuntimeProviderId } from '../shared/runtime.js';
import type { K8sApiType } from '../shared/kubernetes.js';
import { DOCKER_DEFAULT_SOCKET_PATH, RESOURCE_DEFAULT_PORTS, RESOURCE_FORM_DEFAULTS } from '../shared/resourceKinds.js';
import { errorMessage } from './errorMessage.js';

export type ApiRequest = <T>(url: string, init?: RequestInit) => Promise<T>;
export type ResourceValidationKey = 'validating' | 'validating-edit' | 'testing' | 'test-passed' | 'fingerprint-progress' | 'fingerprint-done';
export type ResourceValidationStatus = { kind: 'status'; key: ResourceValidationKey } | { kind: 'error'; message: string } | null;

function parseRedisSeeds(value: string) {
  return value.split(/[\s,]+/).map(item => item.trim()).filter(Boolean).map(item => {
    const separator = item.lastIndexOf(':');
    if (separator > 0 && item.indexOf(':') === separator) {
      return { host: item.slice(0, separator), port: Number(item.slice(separator + 1)) };
    }
    return { host: item, port: RESOURCE_DEFAULT_PORTS.redis };
  });
}

/** 环境管理表单的局部状态与动作；依赖 useOpsApp 的项目列表与请求函数，返回结构与 OpsState 兼容。 */
export function useResourceForm({ projects, request, refresh, setBusy, setError }: {
  projects: Project[];
  request: ApiRequest;
  refresh: () => Promise<void>;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
}) {
  const [resourceKind, setResourceKind] = useState<Resource['kind']>(RESOURCE_FORM_DEFAULTS.kind);
  const [resourceProvider, setResourceProvider] = useState<RuntimeProviderId>(RESOURCE_FORM_DEFAULTS.provider);
  const [resourceScheme, setResourceScheme] = useState<'http' | 'https'>(RESOURCE_FORM_DEFAULTS.scheme);
  const [resourceBasePath, setResourceBasePath] = useState(runtimeDefaultBasePath(RESOURCE_FORM_DEFAULTS.provider));
  const [resourceAuth, setResourceAuth] = useState<'none' | 'basic' | 'bearer'>(RESOURCE_FORM_DEFAULTS.auth);
  const [resourceNamespace, setResourceNamespace] = useState(RESOURCE_FORM_DEFAULTS.namespace);
  const [resourceWorkloads, setResourceWorkloads] = useState('');
  const [resourceApi, setResourceApi] = useState<K8sApiType>(RESOURCE_FORM_DEFAULTS.api);
  const [resourceLogFiles, setResourceLogFiles] = useState('');
  const [resourceDockerTransport, setResourceDockerTransport] = useState<'socket' | 'tcp'>(RESOURCE_FORM_DEFAULTS.dockerTransport);
  const [resourceSocketPath, setResourceSocketPath] = useState(DOCKER_DEFAULT_SOCKET_PATH);
  const [resourceContainers, setResourceContainers] = useState('');
  const [dockerSshEnabled, setDockerSshEnabled] = useState(false);
  const [dockerSshHost, setDockerSshHost] = useState('');
  const [dockerSshPort, setDockerSshPort] = useState(RESOURCE_DEFAULT_PORTS.ssh);
  const [dockerSshUser, setDockerSshUser] = useState('');
  const [dockerSshSecret, setDockerSshSecret] = useState('');
  const [dockerSshFingerprint, setDockerSshFingerprint] = useState('');
  const [resourceTlsServerName, setResourceTlsServerName] = useState('');
  const [resourceCaCert, setResourceCaCert] = useState('');
  const [resourceName, setResourceName] = useState('');
  const [resourceHost, setResourceHost] = useState('');
  const [resourcePort, setResourcePort] = useState(RESOURCE_DEFAULT_PORTS.ssh);
  const [resourceUser, setResourceUser] = useState('');
  const [resourceSecret, setResourceSecret] = useState('');
  const [fingerprint, setFingerprint] = useState('');
  const [logs, setLogs] = useState('');
  const [units, setUnits] = useState('');
  const [via, setVia] = useState('');
  const [database, setDatabase] = useState('');
  const [resourceSchema, setResourceSchema] = useState('');
  const [resourceDb, setResourceDb] = useState(0);
  const [resourceRedisMode, setResourceRedisMode] = useState<'standalone' | 'cluster'>('standalone');
  const [resourceRedisSeeds, setResourceRedisSeeds] = useState('');
  const [httpBaseUrl, setHttpBaseUrl] = useState('');
  const [httpAuth, setHttpAuth] = useState<'none' | 'bearer' | 'cookie' | 'basic'>('none');
  const [httpHeaders, setHttpHeaders] = useState('');
  const [httpAllowedMethods, setHttpAllowedMethods] = useState<Array<'GET' | 'POST'>>(['GET', 'POST']);
  const [httpAllowedPaths, setHttpAllowedPaths] = useState('');
  const [httpDocs, setHttpDocs] = useState('');
  const [httpInsecureTls, setHttpInsecureTls] = useState(false);
  const [httpCaCert, setHttpCaCert] = useState('');
  const [grafanaBaseUrl, setGrafanaBaseUrl] = useState('');
  const [grafanaAuth, setGrafanaAuth] = useState<'none' | 'bearer' | 'basic'>('bearer');
  const [grafanaOrgId, setGrafanaOrgId] = useState('');
  const [grafanaAllowedDashboards, setGrafanaAllowedDashboards] = useState('');
  const [grafanaAllowedDatasources, setGrafanaAllowedDatasources] = useState('');
  const [grafanaInsecureTls, setGrafanaInsecureTls] = useState(false);
  const [grafanaCaCert, setGrafanaCaCert] = useState('');
  const [skywalkingBaseUrl, setSkywalkingBaseUrl] = useState('');
  const [skywalkingAuth, setSkywalkingAuth] = useState<'none' | 'bearer' | 'basic'>('none');
  const [skywalkingInsecureTls, setSkywalkingInsecureTls] = useState(false);
  const [skywalkingCaCert, setSkywalkingCaCert] = useState('');
  const [nginxStubPort, setNginxStubPort] = useState('');
  const [nginxStubPath, setNginxStubPath] = useState('');
  const [nginxLogFiles, setNginxLogFiles] = useState('');
  const [nginxBinary, setNginxBinary] = useState('nginx');
  const [resourceValidation, setResourceValidation] = useState<ResourceValidationStatus>(null);
  const [environmentFormProject, setEnvironmentFormProject] = useState('');
  const [editingResource, setEditingResource] = useState<Resource>();
  const [resourceGroup, setResourceGroup] = useState('');

  function resourceEnvironment() {
    const group = normalizeEnvironmentName(resourceGroup);
    if (!group) throw new Error('请填写资源组');
    return group;
  }

  function buildConfig() {
    if (resourceKind === 'nginx') {
      return {
        kind: 'nginx' as const,
        name: resourceName,
        environment: resourceEnvironment(),
        host: resourceHost,
        port: resourcePort,
        username: resourceUser,
        fingerprint,
        ...(nginxStubPort.trim() && nginxStubPath.trim() ? { stubStatusPort: Number(nginxStubPort), stubStatusPath: nginxStubPath.trim() } : {}),
        logFiles: nginxLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
        nginxBinary: nginxBinary.trim() || 'nginx',
      };
    }
    if (resourceKind === 'grafana') {
      const orgId = Number(grafanaOrgId.trim());
      return {
        kind: 'grafana' as const,
        name: resourceName,
        environment: resourceEnvironment(),
        baseUrl: grafanaBaseUrl.trim(),
        auth: grafanaAuth,
        ...(grafanaOrgId.trim() && Number.isInteger(orgId) && orgId > 0 ? { orgId } : {}),
        allowedDashboards: grafanaAllowedDashboards.split('\n').map(item => item.trim()).filter(Boolean),
        allowedDatasources: grafanaAllowedDatasources.split('\n').map(item => item.trim()).filter(Boolean),
        ...(grafanaInsecureTls ? { insecureTls: true } : {}),
        ...(grafanaCaCert.trim() ? { caCert: grafanaCaCert.trim() } : {}),
      };
    }
    if (resourceKind === 'skywalking') {
      return {
        kind: 'skywalking' as const,
        name: resourceName,
        environment: resourceEnvironment(),
        baseUrl: skywalkingBaseUrl.trim(),
        auth: skywalkingAuth,
        ...(skywalkingInsecureTls ? { insecureTls: true } : {}),
        ...(skywalkingCaCert.trim() ? { caCert: skywalkingCaCert.trim() } : {}),
      };
    }
    if (resourceKind === 'http') {
      let headers: Record<string, string> | undefined;
      if (httpHeaders.trim()) {
        let parsed: unknown;
        try { parsed = JSON.parse(httpHeaders); }
        catch (error) { throw new Error(`固定请求头不是合法的 JSON：${error instanceof Error ? error.message : '解析失败'}`); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('固定请求头必须是 JSON 对象，例如 {"X-Api-Key": "value"}');
        const entries: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new Error(`请求头 ${key} 的值必须是字符串、数字或布尔值`);
          if (!HTTP_HEADER_NAME_REGEX.test(key)) throw new Error(`请求头名称 ${key} 不合法（只能包含字母、数字及常见头字段符号）`);
          entries[key] = String(value);
        }
        headers = entries;
      }
      return {
        kind: 'http' as const,
        name: resourceName,
        environment: resourceEnvironment(),
        baseUrl: httpBaseUrl.trim(),
        auth: httpAuth,
        ...(headers ? { headers } : {}),
        ...(httpInsecureTls ? { insecureTls: true } : {}),
        ...(httpCaCert.trim() ? { caCert: httpCaCert.trim() } : {}),
        allowedMethods: httpAllowedMethods,
        allowedPaths: httpAllowedPaths.split('\n').map(item => item.trim()).filter(Boolean),
        docs: httpDocs,
      };
    }
    if (resourceKind === 'docker') {
      const common = {
        kind: 'docker' as const,
        name: resourceName,
        containers: resourceContainers.split(/[,\s]+/).map(item => item.trim()).filter(Boolean),
        logFiles: resourceLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
        environment: resourceEnvironment(),
        ...(dockerSshEnabled ? { ssh: { host: dockerSshHost, port: dockerSshPort, username: dockerSshUser, fingerprint: dockerSshFingerprint } } : {}),
      };
      if (resourceDockerTransport === 'socket') {
        return { ...common, transport: 'socket' as const, socketPath: resourceSocketPath.trim() || DOCKER_DEFAULT_SOCKET_PATH };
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
    if (resourceKind === 'redis' && resourceRedisMode === 'cluster') {
      return {
        kind: 'redis' as const, mode: 'cluster' as const, name: resourceName,
        seeds: parseRedisSeeds(resourceRedisSeeds),
        username: resourceUser.trim() || undefined,
        environment: resourceEnvironment(),
        ...(via ? { via } : {}),
      };
    }
    const base = { kind: resourceKind, name: resourceName, host: resourceHost, port: resourcePort, environment: resourceEnvironment() };
    if (resourceKind === 'kubernetes') {
      return {
        ...base,
        api: resourceApi,
        scheme: resourceScheme,
        basePath: resourceBasePath,
        namespace: resourceNamespace.trim() || RESOURCE_FORM_DEFAULTS.namespace,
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
      : resourceKind === 'redis' ? { ...target, mode: 'standalone' as const, username: resourceUser.trim() || undefined, db: resourceDb, ...(via ? { via } : {}) }
      : { ...target, ...(via ? { via } : {}), database, ...(resourceKind === 'postgresql' && resourceSchema.trim() ? { schema: resourceSchema.trim() } : {}) };
  }

  function submittedSecret() {
    if (resourceKind === 'docker') return dockerSshSecret;
    return resourceSecret;
  }

  async function addResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject) return;
    setBusy(true); setError('');
    try {
      const config = buildConfig();
      const secret = submittedSecret();
      setResourceValidation({ kind: 'status', key: 'validating' });
      await request(`/api/v1/projects/${targetProject.id}/resources`, { method: 'POST', body: JSON.stringify({ config, ...(secret ? { secret } : {}) }) });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) { const msg = errorMessage(reason); setError(msg); setResourceValidation({ kind: 'error', message: msg }); } finally { setBusy(false); }
  }
  function resetResourceForm() {
    setResourceKind(RESOURCE_FORM_DEFAULTS.kind); setResourcePort(RESOURCE_DEFAULT_PORTS.ssh); setEditingResource(undefined); setResourceName(''); setResourceHost(''); setResourceUser(''); setResourceSecret(''); setFingerprint(''); setLogs(''); setUnits(''); setVia(''); setDatabase(''); setResourceSchema(''); setResourceDb(0); setResourceRedisMode('standalone'); setResourceRedisSeeds(''); setResourceValidation(null);
    setResourceProvider(RESOURCE_FORM_DEFAULTS.provider); setResourceScheme(RESOURCE_FORM_DEFAULTS.scheme); setResourceBasePath(runtimeDefaultBasePath(RESOURCE_FORM_DEFAULTS.provider)); setResourceAuth(RESOURCE_FORM_DEFAULTS.auth);
    setResourceNamespace(RESOURCE_FORM_DEFAULTS.namespace); setResourceWorkloads(''); setResourceTlsServerName(''); setResourceCaCert('');
    setResourceApi(RESOURCE_FORM_DEFAULTS.api); setResourceLogFiles('');
    setResourceDockerTransport(RESOURCE_FORM_DEFAULTS.dockerTransport); setResourceSocketPath(DOCKER_DEFAULT_SOCKET_PATH); setResourceContainers('');
    setDockerSshEnabled(false); setDockerSshHost(''); setDockerSshPort(RESOURCE_DEFAULT_PORTS.ssh); setDockerSshUser(''); setDockerSshSecret(''); setDockerSshFingerprint('');
    setHttpBaseUrl(''); setHttpAuth('none'); setHttpHeaders(''); setHttpAllowedMethods(['GET', 'POST']); setHttpAllowedPaths(''); setHttpDocs(''); setHttpInsecureTls(false); setHttpCaCert('');
    setGrafanaBaseUrl(''); setGrafanaAuth('bearer'); setGrafanaOrgId(''); setGrafanaAllowedDashboards(''); setGrafanaAllowedDatasources(''); setGrafanaInsecureTls(false); setGrafanaCaCert('');
    setSkywalkingBaseUrl(''); setSkywalkingAuth('none'); setSkywalkingInsecureTls(false); setSkywalkingCaCert('');
    setNginxStubPort(''); setNginxStubPath(''); setNginxLogFiles(''); setNginxBinary('nginx');
    setResourceGroup('');
  }
  function editResource(resource: Resource) {
    resetResourceForm();
    setEditingResource(resource);
    setResourceKind(resource.kind); setResourceName(resource.name);
    if ('host' in resource) { setResourceHost(resource.host); setResourcePort(resource.port); }
    setResourceGroup(resource.environment ?? DEFAULT_ENVIRONMENT);
    setResourceUser('username' in resource ? resource.username ?? '' : '');
    setVia(resource.kind === 'ssh' || resource.kind === 'kubernetes' || resource.kind === 'docker' || resource.kind === 'http' || resource.kind === 'grafana' || resource.kind === 'nginx' || resource.kind === 'skywalking' ? '' : resource.via ?? '');
    if (resource.kind === 'ssh') { setFingerprint(resource.fingerprint); setLogs(resource.logs.join('\n')); setUnits(resource.units.join(', ')); }
    if (resource.kind === 'mysql' || resource.kind === 'postgresql') setDatabase(resource.database);
    if (resource.kind === 'postgresql') setResourceSchema(resource.schema ?? '');
    if (resource.kind === 'redis') {
      if (resource.mode === 'cluster') {
        setResourceRedisMode('cluster');
        setResourceRedisSeeds(resource.seeds.map(seed => `${seed.host}:${seed.port}`).join('\n'));
      } else {
        setResourceRedisMode('standalone');
        setResourceDb(resource.db ?? 0);
      }
    }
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
        setResourcePort(RESOURCE_DEFAULT_PORTS.docker);
      } else {
        setResourceScheme(resource.scheme);
        setResourceTlsServerName(resource.tlsServerName ?? ''); setResourceCaCert(resource.caCert ?? '');
      }
      setResourceContainers(resource.containers.join(', '));
      setResourceLogFiles((resource.logFiles ?? []).join('\n'));
      setDockerSshEnabled(Boolean(resource.ssh));
      if (resource.ssh) { setDockerSshHost(resource.ssh.host); setDockerSshPort(resource.ssh.port); setDockerSshUser(resource.ssh.username); setDockerSshFingerprint(resource.ssh.fingerprint); }
    }
    if (resource.kind === 'http') {
      setHttpBaseUrl(resource.baseUrl);
      setHttpAuth(resource.auth);
      setHttpHeaders(resource.headers ? JSON.stringify(resource.headers, null, 2) : '');
      setHttpAllowedMethods([...resource.allowedMethods]);
      setHttpAllowedPaths(resource.allowedPaths.join('\n'));
      setHttpDocs(resource.docs);
      setHttpInsecureTls(resource.insecureTls === true);
      setHttpCaCert(resource.caCert ?? '');
    }
    if (resource.kind === 'grafana') {
      setGrafanaBaseUrl(resource.baseUrl);
      setGrafanaAuth(resource.auth);
      setGrafanaOrgId(resource.orgId ? String(resource.orgId) : '');
      setGrafanaAllowedDashboards(resource.allowedDashboards.join('\n'));
      setGrafanaAllowedDatasources(resource.allowedDatasources.join('\n'));
      setGrafanaInsecureTls(resource.insecureTls === true);
      setGrafanaCaCert(resource.caCert ?? '');
    }
    if (resource.kind === 'skywalking') {
      setSkywalkingBaseUrl(resource.baseUrl);
      setSkywalkingAuth(resource.auth);
      setSkywalkingInsecureTls(resource.insecureTls === true);
      setSkywalkingCaCert(resource.caCert ?? '');
    }
    if (resource.kind === 'nginx') {
      setFingerprint(resource.fingerprint);
      setNginxStubPort(resource.stubStatusPort ? String(resource.stubStatusPort) : '');
      setNginxStubPath(resource.stubStatusPath ?? '');
      setNginxLogFiles(resource.logFiles.join('\n'));
      setNginxBinary(resource.nginxBinary ?? 'nginx');
    }
    setResourceSecret(''); setDockerSshSecret(''); setResourceValidation(null);
  }
  async function updateResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject || !editingResource) return;
    setBusy(true); setResourceValidation({ kind: 'status', key: 'validating-edit' }); setError('');
    try {
      const config = buildConfig();
      const secret = submittedSecret();
      await request(`/api/v1/projects/${targetProject.id}/resources/${editingResource.id}`, { method: 'PUT', body: JSON.stringify({ config, ...(secret ? { secret } : {}) }) });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) { const msg = errorMessage(reason); setError(msg); setResourceValidation({ kind: 'error', message: msg }); }
    finally { setBusy(false); }
  }
  async function testResourceConnection() {
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject) return;
    setBusy(true); setError(''); setResourceValidation({ kind: 'status', key: 'testing' });
    try {
      const config = buildConfig();
      const secret = submittedSecret();
      await request(`/api/v1/projects/${targetProject.id}/resources/validate`, {
        method: 'POST',
        body: JSON.stringify({ config, ...(secret ? { secret } : {}), ...(editingResource ? { resourceId: editingResource.id } : {}) }),
      });
      setResourceValidation({ kind: 'status', key: 'test-passed' });
    } catch (reason) { const msg = errorMessage(reason); setError(msg); setResourceValidation({ kind: 'error', message: msg }); }
    finally { setBusy(false); }
  }
  async function fetchSshFingerprint() {
    setResourceValidation({ kind: 'status', key: 'fingerprint-progress' });
    const host = resourceKind === 'docker' ? dockerSshHost : resourceHost;
    const port = resourceKind === 'docker' ? dockerSshPort : resourcePort;
    try {
      const result = await request<{ fingerprint: string }>('/api/v1/ssh/fingerprint', { method: 'POST', body: JSON.stringify({ host, port }) });
      if (resourceKind === 'docker') setDockerSshFingerprint(result.fingerprint);
      else setFingerprint(result.fingerprint);
      setResourceValidation({ kind: 'status', key: 'fingerprint-done' });
    } catch (reason) {
      setResourceValidation({ kind: 'error', message: errorMessage(reason) });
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
    dockerSshEnabled, setDockerSshEnabled,
    dockerSshHost, setDockerSshHost,
    dockerSshPort, setDockerSshPort,
    dockerSshUser, setDockerSshUser,
    dockerSshSecret, setDockerSshSecret,
    dockerSshFingerprint, setDockerSshFingerprint,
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
    database, setDatabase, resourceSchema, setResourceSchema, resourceDb, setResourceDb,
    resourceRedisMode, setResourceRedisMode, resourceRedisSeeds, setResourceRedisSeeds,
    httpBaseUrl, setHttpBaseUrl, httpAuth, setHttpAuth, httpHeaders, setHttpHeaders, httpAllowedMethods, setHttpAllowedMethods,
    httpAllowedPaths, setHttpAllowedPaths, httpDocs, setHttpDocs, httpInsecureTls, setHttpInsecureTls, httpCaCert, setHttpCaCert,
    grafanaBaseUrl, setGrafanaBaseUrl, grafanaAuth, setGrafanaAuth, grafanaOrgId, setGrafanaOrgId,
    grafanaAllowedDashboards, setGrafanaAllowedDashboards, grafanaAllowedDatasources, setGrafanaAllowedDatasources,
    grafanaInsecureTls, setGrafanaInsecureTls, grafanaCaCert, setGrafanaCaCert,
    skywalkingBaseUrl, setSkywalkingBaseUrl, skywalkingAuth, setSkywalkingAuth,
    skywalkingInsecureTls, setSkywalkingInsecureTls, skywalkingCaCert, setSkywalkingCaCert,
    nginxStubPort, setNginxStubPort, nginxStubPath, setNginxStubPath, nginxLogFiles, setNginxLogFiles, nginxBinary, setNginxBinary,
    resourceValidation, setResourceValidation,
    environmentFormProject, setEnvironmentFormProject,
    editingResource,
    addResource, resetResourceForm, editResource, updateResource, testResourceConnection, fetchSshFingerprint,
  };
}

export type ResourceFormState = ReturnType<typeof useResourceForm>;
