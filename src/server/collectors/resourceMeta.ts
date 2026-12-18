import { createHash } from 'node:crypto';
import { Client } from 'ssh2';
import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { Redis } from 'ioredis';
import type { Project, Resource } from '../../shared/contracts.js';
import { getRuntimeProvider } from '../runtimeProviders.js';
import { validateKubernetesEndpoint, type K8sConnection } from '../kubernetesClient.js';
import { validateDockerEndpoint } from '../dockerClient.js';
import { openDockerConnection } from '../dockerConnection.js';
import { openResourceConnection, type SecretStore } from './connection.js';

/** 资源类型 → 对外展示字段表；新增资源类型只需补一行。 */
const PUBLIC_KEYS: Record<Resource['kind'], readonly string[]> = {
  ssh: ['id', 'kind', 'name', 'host', 'port', 'username', 'fingerprint', 'logs', 'units', 'environment'],
  mysql: ['id', 'kind', 'name', 'host', 'port', 'username', 'via', 'database', 'environment'],
  postgresql: ['id', 'kind', 'name', 'host', 'port', 'username', 'via', 'database', 'environment'],
  redis: ['id', 'kind', 'name', 'host', 'port', 'username', 'via', 'db', 'environment'],
  runtime: ['id', 'kind', 'name', 'host', 'port', 'username', 'provider', 'scheme', 'basePath', 'auth', 'via', 'environment'],
  kubernetes: ['id', 'kind', 'name', 'host', 'port', 'api', 'scheme', 'basePath', 'namespace', 'workloads', 'logFiles', 'tlsServerName', 'caCert', 'environment'],
  docker: ['id', 'kind', 'name', 'transport', 'host', 'port', 'scheme', 'socketPath', 'via', 'containers', 'logFiles', 'tlsServerName', 'caCert', 'environment'],
};

export function publicResource(resource: Resource) {
  const view: Record<string, unknown> = {};
  for (const key of PUBLIC_KEYS[resource.kind]) view[key] = (resource as unknown as Record<string, unknown>)[key];
  if (resource.enabled !== undefined) view.enabled = resource.enabled;
  return view;
}

type ResourceOf<K extends Resource['kind']> = Extract<Resource, { kind: K }>;
type Validation = { status: string; detail: string };
type Validator<K extends Resource['kind']> = (project: Project, resource: ResourceOf<K>, secret: string, secrets: SecretStore, signal: AbortSignal) => Promise<Validation>;

const validators: { [K in Resource['kind']]: Validator<K> } = {
  ssh: async (_project, resource, secret, _secrets, signal) => {
    const ssh = new Client();
    const abort = () => ssh.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        ssh.once('error', reject).once('ready', resolve);
        ssh.connect({ host: resource.host, port: resource.port, username: resource.username, password: secret, readyTimeout: 5000,
          hostVerifier: (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}` === resource.fingerprint });
      });
      return { status: 'available', detail: 'SSH 认证和主机指纹验证通过' };
    } finally { signal.removeEventListener('abort', abort); ssh.destroy(); }
  },
  runtime: async (project, resource, secret, secrets, signal) => {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
    try {
      await getRuntimeProvider(resource.provider).validate({ resource, host: connection.host, port: connection.port, ...(resource.auth === 'none' ? {} : { secret }), signal: signalWithTimeout });
      return { status: 'available', detail: '运行时诊断端点验证通过' };
    } finally { connection.close(); }
  },
  kubernetes: async (_project, resource, secret, _secrets, signal) => {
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
  docker: async (project, resource, _secret, secrets, signal) => {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const { connection, close } = await openDockerConnection(project, resource, secrets, signalWithTimeout);
    try {
      const { version, apiVersion } = await validateDockerEndpoint(connection);
      return { status: 'available', detail: `Docker Engine ${version}（API ${apiVersion}）只读连接验证通过` };
    } finally { close(); }
  },
  mysql: (project, resource, secret, secrets, signal) => validateDatabase(project, resource, secret, secrets, signal),
  postgresql: (project, resource, secret, secrets, signal) => validateDatabase(project, resource, secret, secrets, signal),
  redis: async (project, resource, secret, secrets, signal) => {
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
    try {
      const redis = new Redis({ host: connection.host, port: connection.port, username: resource.username, password: secret, db: resource.db ?? 0, lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false, retryStrategy: () => null, commandTimeout: 3000, connectTimeout: 5000 });
      redis.on('error', () => undefined);
      try { await redis.connect(); await redis.ping(); }
      finally { redis.disconnect(); }
      return { status: 'available', detail: resource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
    } finally { connection.close(); }
  },
};

async function validateDatabase(project: Project, resource: ResourceOf<'mysql'> | ResourceOf<'postgresql'>, secret: string, secrets: SecretStore, signal: AbortSignal): Promise<Validation> {
  const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const connection = await openResourceConnection(project, resource, secrets, signalWithTimeout);
  try {
    if (resource.kind === 'mysql') {
      const db = await createConnection({ host: connection.host, port: connection.port, user: resource.username, password: secret, database: resource.database, connectTimeout: 5000 });
      try { await db.query('SELECT 1'); }
      finally { db.destroy(); }
    } else {
      const db = new pg.Client({ host: connection.host, port: connection.port, user: resource.username, password: secret, database: resource.database, connectionTimeoutMillis: 5000, statement_timeout: 3000 });
      db.on('error', () => undefined);
      try { await db.connect(); await db.query('SELECT 1'); }
      finally { await db.end().catch(() => undefined); }
    }
    return { status: 'available', detail: resource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
  } finally { connection.close(); }
}

export function validateResource(project: Project, resource: Resource, secret: string, secrets: SecretStore, signal: AbortSignal): Promise<Validation> {
  const validate = validators[resource.kind] as Validator<Resource['kind']>;
  return validate(project, resource as ResourceOf<Resource['kind']>, secret, secrets, signal);
}
