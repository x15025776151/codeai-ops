import type { KafkaAuthMechanism, Resource } from '../shared/contracts.js';
import { DEFAULT_ENVIRONMENT, HTTP_HEADER_NAME_REGEX, normalizeEnvironmentName } from '../shared/contracts.js';
import type { K8sApiType } from '../shared/kubernetes.js';
import { DOCKER_DEFAULT_SOCKET_PATH, RESOURCE_DEFAULT_PORTS, RESOURCE_FORM_DEFAULTS } from '../shared/resourceKinds.js';
import { runtimeDefaultBasePath, type RuntimeProviderId } from '../shared/runtime.js';

export type ResourceFormDraft = {
  resourceKind: Resource['kind'];
  resourceProvider: RuntimeProviderId;
  resourceScheme: 'http' | 'https';
  resourceBasePath: string;
  resourceAuth: 'none' | 'basic' | 'bearer';
  resourceNamespace: string;
  resourceWorkloads: string;
  resourceApi: K8sApiType;
  resourceLogFiles: string;
  resourceDockerTransport: 'socket' | 'tcp';
  resourceSocketPath: string;
  resourceContainers: string;
  dockerSshEnabled: boolean;
  dockerSshHost: string;
  dockerSshPort: number;
  dockerSshUser: string;
  dockerSshFingerprint: string;
  resourceTlsServerName: string;
  resourceCaCert: string;
  resourceName: string;
  resourceGroup: string;
  resourceHost: string;
  resourcePort: number;
  resourceUser: string;
  fingerprint: string;
  logs: string;
  units: string;
  via: string;
  database: string;
  resourceSchema: string;
  resourceDb: number;
  resourceRedisMode: 'standalone' | 'cluster';
  resourceRedisSeeds: string;
  httpBaseUrl: string;
  httpAuth: 'none' | 'bearer' | 'cookie' | 'basic';
  httpHeaders: string;
  httpAllowedMethods: Array<'GET' | 'POST'>;
  httpAllowedPaths: string;
  httpDocs: string;
  httpInsecureTls: boolean;
  httpCaCert: string;
  grafanaBaseUrl: string;
  grafanaAuth: 'none' | 'bearer' | 'basic';
  grafanaOrgId: string;
  grafanaAllowedDashboards: string;
  grafanaAllowedDatasources: string;
  grafanaInsecureTls: boolean;
  grafanaCaCert: string;
  skywalkingBaseUrl: string;
  skywalkingAuth: 'none' | 'bearer' | 'basic';
  skywalkingInsecureTls: boolean;
  skywalkingCaCert: string;
  prometheusBaseUrl: string;
  prometheusAuth: 'none' | 'bearer' | 'basic';
  prometheusHeaders: string;
  prometheusInsecureTls: boolean;
  prometheusCaCert: string;
  kafkaBrokers: string;
  kafkaAuth: KafkaAuthMechanism;
  kafkaTls: boolean;
  kafkaInsecureTls: boolean;
  kafkaCaCert: string;
  kafkaAllowPeek: boolean;
  nginxStubPort: string;
  nginxStubPath: string;
  nginxLogFiles: string;
  nginxBinary: string;
};

export function parseHostPortList(value: string, defaultPort: number) {
  return value.split(/[\s,]+/).map(item => item.trim()).filter(Boolean).map(item => {
    const separator = item.lastIndexOf(':');
    if (separator > 0 && item.indexOf(':') === separator) {
      return { host: item.slice(0, separator), port: Number(item.slice(separator + 1)) };
    }
    return { host: item, port: defaultPort };
  });
}

export function parseOptionalHeadersJson(raw: string): Record<string, string> | undefined {
  if (!raw.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw new Error(`固定请求头不是合法的 JSON：${error instanceof Error ? error.message : '解析失败'}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('固定请求头必须是 JSON 对象，例如 {"X-Api-Key": "value"}');
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`请求头 ${key} 的值必须是字符串、数字或布尔值`);
    }
    if (!HTTP_HEADER_NAME_REGEX.test(key)) {
      throw new Error(`请求头名称 ${key} 不合法（只能包含字母、数字及常见头字段符号）`);
    }
    entries[key] = String(value);
  }
  return entries;
}

export function initialResourceFormDraft(): ResourceFormDraft {
  return {
    resourceKind: RESOURCE_FORM_DEFAULTS.kind, resourceProvider: RESOURCE_FORM_DEFAULTS.provider,
    resourceScheme: RESOURCE_FORM_DEFAULTS.scheme, resourceBasePath: runtimeDefaultBasePath(RESOURCE_FORM_DEFAULTS.provider),
    resourceAuth: RESOURCE_FORM_DEFAULTS.auth, resourceNamespace: RESOURCE_FORM_DEFAULTS.namespace,
    resourceWorkloads: '', resourceApi: RESOURCE_FORM_DEFAULTS.api, resourceLogFiles: '',
    resourceDockerTransport: RESOURCE_FORM_DEFAULTS.dockerTransport, resourceSocketPath: DOCKER_DEFAULT_SOCKET_PATH, resourceContainers: '',
    dockerSshEnabled: false, dockerSshHost: '', dockerSshPort: RESOURCE_DEFAULT_PORTS.ssh, dockerSshUser: '', dockerSshFingerprint: '',
    resourceTlsServerName: '', resourceCaCert: '', resourceName: '', resourceGroup: '', resourceHost: '',
    resourcePort: RESOURCE_DEFAULT_PORTS.ssh, resourceUser: '', fingerprint: '', logs: '', units: '', via: '',
    database: '', resourceSchema: '', resourceDb: 0, resourceRedisMode: 'standalone', resourceRedisSeeds: '',
    httpBaseUrl: '', httpAuth: 'none', httpHeaders: '', httpAllowedMethods: ['GET', 'POST'], httpAllowedPaths: '', httpDocs: '', httpInsecureTls: false, httpCaCert: '',
    grafanaBaseUrl: '', grafanaAuth: 'bearer', grafanaOrgId: '', grafanaAllowedDashboards: '', grafanaAllowedDatasources: '', grafanaInsecureTls: false, grafanaCaCert: '',
    skywalkingBaseUrl: '', skywalkingAuth: 'none', skywalkingInsecureTls: false, skywalkingCaCert: '',
    prometheusBaseUrl: '', prometheusAuth: 'none', prometheusHeaders: '', prometheusInsecureTls: false, prometheusCaCert: '',
    kafkaBrokers: '', kafkaAuth: 'none', kafkaTls: false, kafkaInsecureTls: false, kafkaCaCert: '', kafkaAllowPeek: true,
    nginxStubPort: '', nginxStubPath: '', nginxLogFiles: '', nginxBinary: 'nginx',
  };
}

export function buildResourceConfig(d: ResourceFormDraft) {
  const environment = normalizeEnvironmentName(d.resourceGroup);
  if (!environment) throw new Error('请填写资源组');

  if (d.resourceKind === 'nginx') {
    return {
      kind: 'nginx' as const,
      name: d.resourceName,
      environment,
      host: d.resourceHost,
      port: d.resourcePort,
      username: d.resourceUser,
      fingerprint: d.fingerprint,
      ...(d.nginxStubPort.trim() && d.nginxStubPath.trim() ? { stubStatusPort: Number(d.nginxStubPort), stubStatusPath: d.nginxStubPath.trim() } : {}),
      logFiles: d.nginxLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
      nginxBinary: d.nginxBinary.trim() || 'nginx',
    };
  }
  if (d.resourceKind === 'grafana') {
    const orgId = Number(d.grafanaOrgId.trim());
    return {
      kind: 'grafana' as const,
      name: d.resourceName,
      environment,
      baseUrl: d.grafanaBaseUrl.trim(),
      auth: d.grafanaAuth,
      ...(d.grafanaOrgId.trim() && Number.isInteger(orgId) && orgId > 0 ? { orgId } : {}),
      allowedDashboards: d.grafanaAllowedDashboards.split('\n').map(item => item.trim()).filter(Boolean),
      allowedDatasources: d.grafanaAllowedDatasources.split('\n').map(item => item.trim()).filter(Boolean),
      ...(d.grafanaInsecureTls ? { insecureTls: true } : {}),
      ...(d.grafanaCaCert.trim() ? { caCert: d.grafanaCaCert.trim() } : {}),
    };
  }
  if (d.resourceKind === 'skywalking') {
    return {
      kind: 'skywalking' as const,
      name: d.resourceName,
      environment,
      baseUrl: d.skywalkingBaseUrl.trim(),
      auth: d.skywalkingAuth,
      ...(d.skywalkingInsecureTls ? { insecureTls: true } : {}),
      ...(d.skywalkingCaCert.trim() ? { caCert: d.skywalkingCaCert.trim() } : {}),
    };
  }
  if (d.resourceKind === 'prometheus') {
    const headers = parseOptionalHeadersJson(d.prometheusHeaders);
    return {
      kind: 'prometheus' as const,
      name: d.resourceName,
      environment,
      baseUrl: d.prometheusBaseUrl.trim(),
      auth: d.prometheusAuth,
      ...(headers ? { headers } : {}),
      ...(d.prometheusInsecureTls ? { insecureTls: true } : {}),
      ...(d.prometheusCaCert.trim() ? { caCert: d.prometheusCaCert.trim() } : {}),
    };
  }
  if (d.resourceKind === 'kafka') {
    return {
      kind: 'kafka' as const,
      name: d.resourceName,
      environment,
      brokers: parseHostPortList(d.kafkaBrokers, RESOURCE_DEFAULT_PORTS.kafka),
      auth: d.kafkaAuth,
      ...(d.kafkaAuth !== 'none' && d.resourceUser.trim() ? { username: d.resourceUser.trim() } : {}),
      tls: d.kafkaTls,
      ...(d.kafkaTls && d.kafkaInsecureTls ? { insecureTls: true } : {}),
      ...(d.kafkaTls && d.kafkaCaCert.trim() ? { caCert: d.kafkaCaCert.trim() } : {}),
      ...(d.via ? { via: d.via } : {}),
      allowPeek: d.kafkaAllowPeek,
    };
  }
  if (d.resourceKind === 'http') {
    const headers = parseOptionalHeadersJson(d.httpHeaders);
    return {
      kind: 'http' as const,
      name: d.resourceName,
      environment,
      baseUrl: d.httpBaseUrl.trim(),
      auth: d.httpAuth,
      ...(headers ? { headers } : {}),
      ...(d.httpInsecureTls ? { insecureTls: true } : {}),
      ...(d.httpCaCert.trim() ? { caCert: d.httpCaCert.trim() } : {}),
      allowedMethods: d.httpAllowedMethods,
      allowedPaths: d.httpAllowedPaths.split('\n').map(item => item.trim()).filter(Boolean),
      docs: d.httpDocs,
    };
  }
  if (d.resourceKind === 'docker') {
    const common = {
      kind: 'docker' as const,
      name: d.resourceName,
      containers: d.resourceContainers.split(/[,\s]+/).map(item => item.trim()).filter(Boolean),
      logFiles: d.resourceLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
      environment,
      ...(d.dockerSshEnabled ? { ssh: { host: d.dockerSshHost, port: d.dockerSshPort, username: d.dockerSshUser, fingerprint: d.dockerSshFingerprint } } : {}),
    };
    if (d.resourceDockerTransport === 'socket') {
      return { ...common, transport: 'socket' as const, socketPath: d.resourceSocketPath.trim() || DOCKER_DEFAULT_SOCKET_PATH };
    }
    return {
      ...common,
      transport: 'tcp' as const,
      host: d.resourceHost,
      port: d.resourcePort,
      scheme: d.resourceScheme,
      ...(d.resourceTlsServerName.trim() ? { tlsServerName: d.resourceTlsServerName.trim() } : {}),
      ...(d.resourceCaCert.trim() ? { caCert: d.resourceCaCert.trim() } : {}),
    };
  }
  if (d.resourceKind === 'redis' && d.resourceRedisMode === 'cluster') {
    return {
      kind: 'redis' as const,
      mode: 'cluster' as const,
      name: d.resourceName,
      seeds: parseHostPortList(d.resourceRedisSeeds, RESOURCE_DEFAULT_PORTS.redis),
      username: d.resourceUser.trim() || undefined,
      environment,
      ...(d.via ? { via: d.via } : {}),
    };
  }
  const base = { kind: d.resourceKind, name: d.resourceName, host: d.resourceHost, port: d.resourcePort, environment };
  if (d.resourceKind === 'kubernetes') {
    return {
      ...base,
      api: d.resourceApi,
      scheme: d.resourceScheme,
      basePath: d.resourceBasePath,
      namespace: d.resourceNamespace.trim() || RESOURCE_FORM_DEFAULTS.namespace,
      workloads: d.resourceWorkloads.split(/[,\s]+/).map(item => item.trim()).filter(Boolean),
      logFiles: d.resourceLogFiles.split('\n').map(item => item.trim()).filter(Boolean),
      ...(d.resourceTlsServerName.trim() ? { tlsServerName: d.resourceTlsServerName.trim() } : {}),
      ...(d.resourceCaCert.trim() ? { caCert: d.resourceCaCert.trim() } : {}),
    };
  }
  const target = { ...base, username: d.resourceUser };
  return d.resourceKind === 'ssh'
    ? { ...target, fingerprint: d.fingerprint, logs: d.logs.split('\n').map(item => item.trim()).filter(Boolean), units: d.units.split(',').map(item => item.trim()).filter(Boolean) }
    : d.resourceKind === 'runtime' ? { ...target, username: d.resourceUser.trim() || undefined, provider: d.resourceProvider, scheme: d.resourceScheme, basePath: d.resourceBasePath, auth: d.resourceAuth, ...(d.via ? { via: d.via } : {}) }
    : d.resourceKind === 'redis' ? { ...target, mode: 'standalone' as const, username: d.resourceUser.trim() || undefined, db: d.resourceDb, ...(d.via ? { via: d.via } : {}) }
    : { ...target, ...(d.via ? { via: d.via } : {}), database: d.database, ...(d.resourceKind === 'postgresql' && d.resourceSchema.trim() ? { schema: d.resourceSchema.trim() } : {}) };
}

export function draftFromResource(resource: Resource): ResourceFormDraft {
  const next = initialResourceFormDraft();
  next.resourceKind = resource.kind;
  next.resourceName = resource.name;
  next.resourceGroup = resource.environment ?? DEFAULT_ENVIRONMENT;
  if ('host' in resource) { next.resourceHost = resource.host; next.resourcePort = resource.port; }
  if ('username' in resource) next.resourceUser = resource.username ?? '';
  if ('via' in resource) next.via = resource.via ?? '';

  if (resource.kind === 'ssh') {
    next.fingerprint = resource.fingerprint;
    next.logs = resource.logs.join('\n');
    next.units = resource.units.join(', ');
  } else if (resource.kind === 'mysql' || resource.kind === 'postgresql') {
    next.database = resource.database;
    if (resource.kind === 'postgresql') next.resourceSchema = resource.schema ?? '';
  } else if (resource.kind === 'redis') {
    if (resource.mode === 'cluster') {
      next.resourceRedisMode = 'cluster';
      next.resourceRedisSeeds = resource.seeds.map(seed => `${seed.host}:${seed.port}`).join('\n');
    } else {
      next.resourceRedisMode = 'standalone';
      next.resourceDb = resource.db ?? 0;
    }
  } else if (resource.kind === 'runtime') {
    next.resourceProvider = resource.provider;
    next.resourceScheme = resource.scheme;
    next.resourceBasePath = resource.basePath;
    next.resourceAuth = resource.auth;
  } else if (resource.kind === 'kubernetes') {
    next.resourceApi = resource.api ?? 'dashboard';
    next.resourceScheme = resource.scheme;
    next.resourceBasePath = resource.basePath;
    next.resourceNamespace = resource.namespace;
    next.resourceWorkloads = resource.workloads.join(', ');
    next.resourceLogFiles = (resource.logFiles ?? []).join('\n');
    next.resourceTlsServerName = resource.tlsServerName ?? '';
    next.resourceCaCert = resource.caCert ?? '';
  } else if (resource.kind === 'docker') {
    next.resourceDockerTransport = resource.transport;
    if (resource.transport === 'socket') {
      next.resourceSocketPath = resource.socketPath;
      next.resourcePort = RESOURCE_DEFAULT_PORTS.docker;
    } else {
      next.resourceScheme = resource.scheme;
      next.resourceTlsServerName = resource.tlsServerName ?? '';
      next.resourceCaCert = resource.caCert ?? '';
    }
    next.resourceContainers = resource.containers.join(', ');
    next.resourceLogFiles = (resource.logFiles ?? []).join('\n');
    next.dockerSshEnabled = Boolean(resource.ssh);
    if (resource.ssh) {
      next.dockerSshHost = resource.ssh.host;
      next.dockerSshPort = resource.ssh.port;
      next.dockerSshUser = resource.ssh.username;
      next.dockerSshFingerprint = resource.ssh.fingerprint;
    }
  } else if (resource.kind === 'http') {
    next.httpBaseUrl = resource.baseUrl;
    next.httpAuth = resource.auth;
    next.httpHeaders = resource.headers ? JSON.stringify(resource.headers, null, 2) : '';
    next.httpAllowedMethods = [...resource.allowedMethods];
    next.httpAllowedPaths = resource.allowedPaths.join('\n');
    next.httpDocs = resource.docs;
    next.httpInsecureTls = resource.insecureTls === true;
    next.httpCaCert = resource.caCert ?? '';
  } else if (resource.kind === 'grafana') {
    next.grafanaBaseUrl = resource.baseUrl;
    next.grafanaAuth = resource.auth;
    next.grafanaOrgId = resource.orgId ? String(resource.orgId) : '';
    next.grafanaAllowedDashboards = resource.allowedDashboards.join('\n');
    next.grafanaAllowedDatasources = resource.allowedDatasources.join('\n');
    next.grafanaInsecureTls = resource.insecureTls === true;
    next.grafanaCaCert = resource.caCert ?? '';
  } else if (resource.kind === 'skywalking') {
    next.skywalkingBaseUrl = resource.baseUrl;
    next.skywalkingAuth = resource.auth;
    next.skywalkingInsecureTls = resource.insecureTls === true;
    next.skywalkingCaCert = resource.caCert ?? '';
  } else if (resource.kind === 'prometheus') {
    next.prometheusBaseUrl = resource.baseUrl;
    next.prometheusAuth = resource.auth;
    next.prometheusHeaders = resource.headers ? JSON.stringify(resource.headers, null, 2) : '';
    next.prometheusInsecureTls = resource.insecureTls === true;
    next.prometheusCaCert = resource.caCert ?? '';
  } else if (resource.kind === 'kafka') {
    next.kafkaBrokers = resource.brokers.map(broker => `${broker.host}:${broker.port}`).join('\n');
    next.kafkaAuth = resource.auth;
    next.kafkaTls = resource.tls === true;
    next.kafkaInsecureTls = resource.insecureTls === true;
    next.kafkaCaCert = resource.caCert ?? '';
    next.kafkaAllowPeek = resource.allowPeek !== false;
  } else if (resource.kind === 'nginx') {
    next.fingerprint = resource.fingerprint;
    next.nginxStubPort = resource.stubStatusPort ? String(resource.stubStatusPort) : '';
    next.nginxStubPath = resource.stubStatusPath ?? '';
    next.nginxLogFiles = resource.logFiles.join('\n');
    next.nginxBinary = resource.nginxBinary ?? 'nginx';
  }
  return next;
}
