import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { k8sReadActionNames } from '../../shared/kubernetes.js';
import { validateKubernetesEndpoint, type K8sConnection } from '../kubernetesClient.js';
import type { ResourceKindModule } from './types.js';

export const kubernetesKind: ResourceKindModule<'kubernetes'> = {
  kind: 'kubernetes',
  publicKeys: ['id', 'kind', 'name', 'host', 'port', 'api', 'scheme', 'basePath', 'namespace', 'workloads', 'logFiles', 'tlsServerName', 'caCert', 'environment'],
  async validate(_project, resource, secret, _secrets, signal) {
    const api = resource.api ?? 'dashboard';
    const connection: K8sConnection = {
      api,
      scheme: resource.scheme,
      host: resource.host,
      port: resource.port,
      basePath: resource.basePath,
      namespace: resource.namespace,
      ...(resource.caCert ? { caCert: resource.caCert } : {}),
      ...(resource.tlsServerName ? { tlsServerName: resource.tlsServerName } : {}),
      token: secret,
      signal,
    };
    await validateKubernetesEndpoint(connection);
    return { status: 'available', detail: api === 'apiserver' ? 'kube-apiserver 认证与只读查询通过' : 'Kubernetes Dashboard 认证与只读查询通过' };
  },
  inventory(resource) {
    const api = resource.api ?? 'dashboard';
    const logFiles = resource.logFiles ?? [];
    return {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      host: resource.host, port: resource.port,
      api, scheme: resource.scheme, basePath: resource.basePath, namespace: resource.namespace, workloads: resource.workloads, logFiles,
      execAvailable: api === 'apiserver' && logFiles.length > 0, actions: k8sReadActionNames(),
    };
  },
  normalize: raw => ({
    ...raw,
    api: (raw as { api?: string }).api ?? 'dashboard',
    logFiles: (raw as { logFiles?: string[] }).logFiles ?? [],
  }),
};
