import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { openResourceConnection } from '../collectors/connection.js';
import { log } from '../log.js';
import type { ResourceKindModule, ResourceOf } from './types.js';

type SqlKind = 'mysql' | 'postgresql';

/** 校验失败日志字段：只记录非敏感信息，用于区分输入字节差异与运行时加密差异。 */
export function sqlValidationFailureFields(
  sqlResource: { kind: SqlKind; host: string; port: number; database: string; username: string; via?: string },
  secret: string,
  error: unknown,
) {
  const failure = error as { code?: string; routine?: string; severity?: string; message?: string };
  const characters = [...secret];
  return {
    kind: sqlResource.kind, host: sqlResource.host, port: sqlResource.port,
    database: sqlResource.database, username: sqlResource.username, via: Boolean(sqlResource.via),
    code: failure.code, routine: failure.routine, severity: failure.severity, message: failure.message ?? (error instanceof Error ? error.message : String(error)),
    secretLength: characters.length,
    secretNonAscii: characters.some(character => (character.codePointAt(0) ?? 0) > 0x7e),
    secretHasFullWidthHash: secret.includes('＃'),
    secretTrimChanged: secret !== secret.trim(),
    node: process.versions.node, icu: process.versions.icu ?? null, openssl: process.versions.openssl,
    subtle: typeof globalThis.crypto?.subtle,
  };
}

function makeSqlKind<K extends SqlKind>(kind: K): ResourceKindModule<K> {
  const publicKeys = ['id', 'kind', 'name', 'host', 'port', 'username', 'via', 'database', 'environment'];
  return {
    kind,
    publicKeys: kind === 'postgresql' ? [...publicKeys, 'schema'] : publicKeys,
    async validate(project, resource, secret, secrets, signal) {
      const sqlResource = resource as ResourceOf<SqlKind>;
      const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const connection = await openResourceConnection(project, sqlResource, secrets, signalWithTimeout);
      try {
        if (sqlResource.kind === 'mysql') {
          const db = await createConnection({ host: connection.host, port: connection.port, user: sqlResource.username, password: secret, database: sqlResource.database, connectTimeout: 5000 });
          try { await db.query('SELECT 1'); }
          finally { db.destroy(); }
        } else {
          const db = new pg.Client({ host: connection.host, port: connection.port, user: sqlResource.username, password: secret, database: sqlResource.database, connectionTimeoutMillis: 5000, statement_timeout: 3000 });
          db.on('error', () => undefined);
          try {
            await db.connect(); await db.query('SELECT 1');
            if (sqlResource.schema) {
              const exists = await db.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [sqlResource.schema]);
              if (!exists.rowCount) throw new Error(`schema "${sqlResource.schema}" 不存在或当前账号无权访问`);
            }
          }
          finally { await db.end().catch(() => undefined); }
        }
        return { status: 'available', detail: sqlResource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
      } catch (error) {
        log('warn', 'resource.sql.validate.failed', sqlValidationFailureFields(sqlResource, secret, error));
        throw error;
      } finally { connection.close(); }
    },
    inventory: resource => {
      const sqlResource = resource as ResourceOf<SqlKind>;
      return {
        id: sqlResource.id, kind: sqlResource.kind, name: sqlResource.name, environment: sqlResource.environment ?? DEFAULT_ENVIRONMENT,
        host: sqlResource.host, port: sqlResource.port, database: sqlResource.database,
        ...(sqlResource.kind === 'postgresql' && sqlResource.schema ? { schema: sqlResource.schema } : {}),
      };
    },
    normalize: raw => raw,
  };
}

export const mysqlKind = makeSqlKind('mysql');
export const postgresqlKind = makeSqlKind('postgresql');
