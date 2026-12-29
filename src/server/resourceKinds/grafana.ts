import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { httpAuthHeaders, httpRequest } from '../httpClient.js';
import type { ResourceKindModule } from './types.js';

export const grafanaKind: ResourceKindModule<'grafana'> = {
  kind: 'grafana',
  publicKeys: ['id', 'kind', 'name', 'environment', 'baseUrl', 'auth', 'orgId', 'allowedDashboards', 'allowedDatasources', 'insecureTls', 'caCert'],
  requiresSecret: resource => resource.auth !== 'none',
  async validate(_project, resource, secret, _secrets, signal) {
    const base = new URL(resource.baseUrl);
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/api/health`;
    let response;
    try {
      const headers = httpAuthHeaders(resource.auth, secret);
      if (resource.orgId) headers['x-grafana-org-id'] = String(resource.orgId);
      response = await httpRequest({
        url: base, method: 'GET', headers, signal, timeoutMs: 12_000, maxBytes: 64 * 1024,
        ...(resource.insecureTls ? { insecureTls: true } : {}), ...(resource.caCert ? { caCert: resource.caCert } : {}),
      });
    } catch (error) {
      throw new Error(`Grafana 连接失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
    if (response.status === 401 || response.status === 403) throw new Error(`Grafana 鉴权失败（HTTP ${response.status}）：请检查 API Token 与 orgId`);
    if (response.status < 200 || response.status >= 300) throw new Error(`Grafana 健康检查返回 HTTP ${response.status}`);
    let version = 'unknown';
    try { version = String((JSON.parse(response.text) as { version?: unknown }).version ?? 'unknown'); } catch { /* 非 JSON 响应仅按状态码判定 */ }
    return { status: 'available', detail: `Grafana 可达（版本 ${version}）` };
  },
  inventory(resource) {
    return {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      baseUrl: resource.baseUrl, auth: resource.auth, ...(resource.orgId ? { orgId: resource.orgId } : {}),
      allowedDashboards: resource.allowedDashboards,
      allowedDatasources: resource.allowedDatasources,
      customQueryAllowed: resource.allowedDatasources.length > 0,
      datasourcesWildcard: resource.allowedDatasources.includes('*'),
    };
  },
  normalize: raw => raw,
};
