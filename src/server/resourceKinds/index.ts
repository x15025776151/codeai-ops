import { DEFAULT_ENVIRONMENT, normalizeEnvironmentName, type Project, type Resource } from '../../shared/contracts.js';
import type { SecretStore } from '../collectors/connection.js';
import { dockerKind } from './docker.js';
import { grafanaKind } from './grafana.js';
import { httpKind } from './http.js';
import { kafkaKind } from './kafka.js';
import { nginxKind } from './nginx.js';
import { kubernetesKind } from './kubernetes.js';
import { postgresqlKind, mysqlKind } from './sql.js';
import { prometheusKind } from './prometheus.js';
import { redisKind } from './redis.js';
import { runtimeKind } from './runtime.js';
import { skywalkingKind } from './skywalking.js';
import { sshKind } from './ssh.js';
import type { ResourceKindModule, ResourceOf, ResourceValidation } from './types.js';

/** 已注册的资源类型：新增资源类型只需实现 ResourceKindModule 并加入此表。 */
export const RESOURCE_KINDS: { [K in Resource['kind']]: ResourceKindModule<K> } = {
  ssh: sshKind,
  mysql: mysqlKind,
  postgresql: postgresqlKind,
  redis: redisKind,
  runtime: runtimeKind,
  kubernetes: kubernetesKind,
  docker: dockerKind,
  http: httpKind,
  grafana: grafanaKind,
  nginx: nginxKind,
  skywalking: skywalkingKind,
  prometheus: prometheusKind,
  kafka: kafkaKind,
};

export function resourceKind<K extends Resource['kind']>(kind: K): ResourceKindModule<K> {
  return RESOURCE_KINDS[kind] as ResourceKindModule<K>;
}

export function publicResource(resource: Resource) {
  const view: Record<string, unknown> = {};
  for (const key of resourceKind(resource.kind).publicKeys) view[key] = (resource as unknown as Record<string, unknown>)[key];
  if (resource.enabled !== undefined) view.enabled = resource.enabled;
  return view;
}

export function resourceRequiresSecret(resource: Resource): boolean {
  const check = resourceKind(resource.kind).requiresSecret as ResourceKindModule['requiresSecret'];
  return check ? check(resource as ResourceOf<Resource['kind']>) : true;
}

export function validateResource(project: Project, resource: Resource, secret: string, secrets: SecretStore, signal: AbortSignal): Promise<ResourceValidation> {
  const validate = resourceKind(resource.kind).validate as ResourceKindModule['validate'];
  return validate(project, resource as ResourceOf<Resource['kind']>, secret, secrets, signal);
}

export function inventoryEntry(resource: Resource): Record<string, unknown> {
  const inventory = resourceKind(resource.kind).inventory as ResourceKindModule['inventory'];
  return inventory(resource as ResourceOf<Resource['kind']>);
}

/** 旧数据迁移：补齐 environment 与资源类型专属默认字段。 */
export function normalizeResource(raw: Resource): Resource {
  const module = (RESOURCE_KINDS as Record<string, ResourceKindModule | undefined>)[raw.kind];
  const withEnvironment = { ...raw, environment: normalizeEnvironmentName(raw.environment ?? DEFAULT_ENVIRONMENT) };
  return (module ? module.normalize(withEnvironment as Record<string, unknown>) : withEnvironment) as Resource;
}
