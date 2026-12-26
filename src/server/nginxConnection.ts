import type { Resource } from '../shared/contracts.js';
import type { Host } from './collectors/connection.js';

export type NginxResource = Extract<Resource, { kind: 'nginx' }>;

/** 从 nginx 资源内嵌连接信息构造 SSH 主机视图（与 docker 资源同范式，共用 resource.id 取凭据）。 */
export function nginxSshHost(resource: NginxResource): Host {
  return {
    id: resource.id, kind: 'ssh', name: resource.name, environment: resource.environment ?? 'default',
    host: resource.host, port: resource.port, username: resource.username, fingerprint: resource.fingerprint,
    logs: [], units: [],
  };
}
