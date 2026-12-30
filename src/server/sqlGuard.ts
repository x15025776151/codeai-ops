/** Read-only SQL guard supplementary to read-only DB accounts, read-only transactions and database-side limits. */
export type SqlDialect = 'mysql' | 'postgresql';

const KEYWORDS: Record<SqlDialect, readonly string[]> = {
  mysql: ['SELECT', 'WITH', 'SHOW', 'EXPLAIN', 'DESC', 'DESCRIBE'],
  postgresql: ['SELECT', 'WITH', 'SHOW', 'EXPLAIN'],
};
const PLAIN_READ = new Set(['SHOW', 'DESC', 'DESCRIBE']);
const WRITE_KEYWORD = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|ALTER|CREATE|REPLACE|GRANT|REVOKE|CALL|DO|COPY|VACUUM|REINDEX|RENAME|IMPORT|OUTFILE|DUMPFILE)\b|\bSELECT\b[\s\S]*?\bINTO\b/i;
const LOCK_CLAUSE = /\bFOR\s+(NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i;
const DANGEROUS_FUNCTION = /\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_create_restore_point|pg_drop_replication_slot|pg_create_physical_replication_slot|pg_create_logical_replication_slot|pg_promote|pg_backup_start|pg_backup_stop|pg_advisory_lock|pg_advisory_lock_shared|pg_try_advisory_lock|pg_try_advisory_lock_shared|pg_advisory_xact_lock|pg_advisory_xact_lock_shared|pg_try_advisory_xact_lock|pg_try_advisory_xact_lock_shared|pg_advisory_unlock|pg_advisory_unlock_all|dblink_exec|lo_import|lo_export|pg_read_file|pg_read_binary_file|pg_stat_file|pg_ls_dir|pg_ls_logdir|pg_ls_waldir|pg_ls_tmpdir|pg_ls_archive_statusdir)\s*\(/i;
const MYSQL_DANGEROUS_FUNCTION = /\bLOAD_FILE\s*\(/i;

export const MAX_SQL_LENGTH = 8000;

export function guardReadOnlySql(source: string, dialect: SqlDialect): string {
  const trimmed = source.trim();
  if (!trimmed) throw new Error('Enter one read-only SQL statement');
  if (trimmed.length > MAX_SQL_LENGTH) throw new Error(`SQL statement is too long (${MAX_SQL_LENGTH} characters max)`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)) throw new Error('Control characters are not allowed');
  if (/--|\/\*|\*\/|#/.test(trimmed)) throw new Error('SQL comments are not allowed');
  const statement = trimmed.replace(/;\s*$/, '');
  if (statement.includes(';')) throw new Error('Only one SQL statement is allowed');
  const keyword = /^([A-Za-z]+)/.exec(statement)?.[1]?.toUpperCase();
  const allowed = KEYWORDS[dialect];
  if (!keyword || !allowed.includes(keyword)) throw new Error(`Only one read-only ${allowed.join('/')} statement is allowed`);
  if (!PLAIN_READ.has(keyword)) {
    if (WRITE_KEYWORD.test(statement)) throw new Error('Write statements are not allowed');
    if (LOCK_CLAUSE.test(statement)) throw new Error('Locking reads are not allowed');
  }
  if (DANGEROUS_FUNCTION.test(statement) || (dialect === 'mysql' && MYSQL_DANGEROUS_FUNCTION.test(statement))) {
    throw new Error('Session-control or file-access functions are not allowed');
  }
  return statement;
}
