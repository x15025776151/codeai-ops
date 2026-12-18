import { createConnection } from 'mysql2/promise';
import pg from 'pg';
import { DEFAULT_ENVIRONMENT } from '../../shared/contracts.js';
import { openResourceConnection } from '../collectors/connection.js';
import type { ResourceKindModule, ResourceOf } from './types.js';

type SqlKind = 'mysql' | 'postgresql';

function makeSqlKind<K extends SqlKind>(kind: K): ResourceKindModule<K> {
  return {
    kind,
    publicKeys: ['id', 'kind', 'name', 'host', 'port', 'username', 'via', 'database', 'environment'],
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
          try { await db.connect(); await db.query('SELECT 1'); }
          finally { await db.end().catch(() => undefined); }
        }
        return { status: 'available', detail: sqlResource.via ? '已通过 SSH 隧道完成认证和只读连通性检查' : '直连认证和只读连通性检查通过' };
      } finally { connection.close(); }
    },
    inventory: resource => {
      const sqlResource = resource as ResourceOf<SqlKind>;
      return {
        id: sqlResource.id, kind: sqlResource.kind, name: sqlResource.name, environment: sqlResource.environment ?? DEFAULT_ENVIRONMENT,
        host: sqlResource.host, port: sqlResource.port, database: sqlResource.database,
      };
    },
    normalize: raw => raw,
  };
}

export const mysqlKind = makeSqlKind('mysql');
export const postgresqlKind = makeSqlKind('postgresql');
