import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { httpAuthHeaders, httpRequest } from '../httpClient.js';
import type { ResourceKindModule } from './types.js';

export const httpKind: ResourceKindModule<'http'> = {
  kind: 'http',
  publicKeys: ['id', 'kind', 'name', 'environment', 'baseUrl', 'auth', 'headers', 'insecureTls', 'caCert', 'allowedMethods', 'allowedPaths', 'docs'],
  requiresSecret: resource => resource.auth !== 'none',
  async validate(_project, resource, secret, _secrets, signal) {
    const headers = { ...(resource.headers ?? {}), ...httpAuthHeaders(resource.auth, secret) };
    let response;
    try {
      response = await httpRequest({
        url: new URL(resource.baseUrl), method: 'GET', headers, signal, timeoutMs: 12_000, maxBytes: 64 * 1024,
        ...(resource.insecureTls ? { insecureTls: true } : {}), ...(resource.caCert ? { caCert: resource.caCert } : {}),
      });
    } catch (error) {
      throw new Error(`HTTP 接口连接失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
    return { status: 'available', detail: `HTTP 接口可达（HTTP ${response.status}）` };
  },
  inventory(resource) {
    return {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      baseUrl: resource.baseUrl, auth: resource.auth, allowedMethods: resource.allowedMethods,
      allowedPaths: resource.allowedPaths, headerNames: Object.keys(resource.headers ?? {}), docsAvailable: resource.docs.trim().length > 0,
    };
  },
  normalize: raw => raw,
};
