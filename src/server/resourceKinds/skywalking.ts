import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { httpAuthHeaders, httpRequest } from '../httpClient.js';
import type { ResourceKindModule } from './types.js';

/** OAP GraphQL 探活查询：listServices 在 go / java agent 上报的 OAP 上都可用。 */
const PROBE_QUERY = '{ listServices(layer: "GENERAL") { id name } }';

function graphqlUrl(baseUrl: string): URL {
  const base = new URL(baseUrl);
  const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/graphql`);
  if (url.origin !== base.origin) throw new Error('SkyWalking 请求地址超出了配置的基础地址范围');
  return url;
}

/** SkyWalking 资源连接的是 OAP（go / java agent 共用），validate 用只读 listServices 探活。 */
export const skywalkingKind: ResourceKindModule<'skywalking'> = {
  kind: 'skywalking',
  publicKeys: ['id', 'kind', 'name', 'environment', 'baseUrl', 'auth', 'insecureTls', 'caCert'],
  requiresSecret: resource => resource.auth !== 'none',
  async validate(_project, resource, secret, _secrets, signal) {
    let response;
    try {
      response = await httpRequest({
        url: graphqlUrl(resource.baseUrl), method: 'POST', headers: httpAuthHeaders(resource.auth, secret),
        body: JSON.stringify({ query: PROBE_QUERY }), signal, timeoutMs: 12_000, maxBytes: 64 * 1024,
        ...(resource.insecureTls ? { insecureTls: true } : {}), ...(resource.caCert ? { caCert: resource.caCert } : {}),
      });
    } catch (error) {
      throw new Error(`SkyWalking 连接失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
    if (response.status === 401 || response.status === 403) throw new Error(`SkyWalking 鉴权失败（HTTP ${response.status}）：请检查凭据`);
    if (response.status < 200 || response.status >= 300) throw new Error(`SkyWalking 查询返回 HTTP ${response.status}`);
    let payload: { data?: { listServices?: unknown[] }; errors?: Array<{ message?: string }> };
    try { payload = JSON.parse(response.text) as typeof payload; }
    catch { throw new Error('SkyWalking 返回的不是合法的 JSON'); }
    if (payload.errors?.length) throw new Error(`SkyWalking GraphQL 查询失败：${payload.errors[0]?.message ?? '未知错误'}`);
    const services = Array.isArray(payload.data?.listServices) ? payload.data.listServices : [];
    return { status: 'available', detail: `SkyWalking OAP 可达（General 层服务 ${services.length} 个）` };
  },
  inventory(resource) {
    return {
      id: resource.id, kind: resource.kind, name: resource.name, environment: resource.environment ?? DEFAULT_ENVIRONMENT,
      baseUrl: resource.baseUrl, auth: resource.auth,
    };
  },
  normalize: raw => raw,
};
