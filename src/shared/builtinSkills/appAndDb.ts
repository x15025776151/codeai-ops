import type { BuiltinSkill } from './types.js';

const APP_MODES = ['incident', 'general'] as const;
const DB_RESOURCES = [{ kind: 'mysql' }, { kind: 'postgresql' }] as const;

export const APP_AND_DB_SKILLS: readonly BuiltinSkill[] = [
  {
    id: 'builtin-app-config-missing',
    name: 'app-config-missing',
    description: '应用启动失败、配置缺失、环境变量未设置、CONFIG_MISSING、缺少密钥或配置项导致功能不可用 / missing config or env var',
    operations: ['host_read', 'log_tail', 'docker_read', 'k8s_read', 'repo_search', 'repo_read'],
    modes: APP_MODES,
    content: `## Goal
Locate which required configuration item or environment variable is missing or invalid, verify where the code reads and validates it, and separate missing configuration from runtime/dependency failures.

## Workflow
1. Match the log source to the resources present in \`inventory\` (do not force a host status check when you already know the log source):
   - SSH host: if configured log entries are directories or globs, call \`host_read\` \`list_logs\` first; then use \`log_tail\` on the concrete application log or \`host_read\` \`grep_log <path> <pattern>\` with a literal keyword such as \`CONFIG_MISSING\`, \`missing\`, or \`required\`.
   - Docker resource: use \`docker_read\` \`greplogs <container> <pattern>\` or \`docker_read\` \`logs <container>\` (use \`docker_read\` \`filelogs\` / \`grepfilelogs\` when the service logs to files inside the container).
   - Kubernetes resource: use \`k8s_read\` \`greplogs <pod> <container> current <pattern>\` (or \`previous\` if restarting), or \`k8s_read\` \`filelogs\` / \`grepfilelogs\` on kube-apiserver resources.
2. Extract the exact error code, configuration key, or environment variable name from the log evidence.
3. Call \`repo_search\` for the key name or error code to locate where it is loaded and validated.
4. Call \`repo_read\` on the matching file(s) around the read/validation site to check defaults, required checks, fallback order, and expected format.
5. Stop once log evidence and source code corroborate the exact missing/invalid key; avoid repeating identical log greps.

## Synthesize Findings
Distinguish: unset environment variable, missing config file key, or malformed value. Cite both the log evidence (exact error line and key name) and the code evidence (file path, line/function where the key is required). Never print or guess secret values.

## Remediation Draft
Draft the configuration addition (key name, where it should be injected such as env/secret/config file, expected value shape without secrets), verification (restart/re-probe endpoint and verify error clears in logs), and rollback. Drafts only; never execute changes.`,
  },
  {
    id: 'builtin-app-exception',
    name: 'app-exception',
    description: '应用返回 500、panic、TypeError、NullPointer、未捕获异常、堆栈跟踪、接口或订单处理失败 / uncaught exception or stack trace',
    operations: ['host_read', 'log_tail', 'docker_read', 'k8s_read', 'repo_search', 'repo_read', 'repo_diff', 'repo_log', 'repo_show', 'repo_blame'],
    modes: APP_MODES,
    content: `## Goal
Trace an application 500, panic, or uncaught exception from live logs to the exact failing source line, data condition, and whether a recent code change introduced it.

## Workflow
1. Collect a focused stack trace from the resource type actually configured in \`inventory\`:
   - SSH host: use \`host_read\` \`list_logs\` if log entries are globs/directories, then \`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\` with a literal signature such as \`TypeError\`, \`panic\`, \`Exception\`, or \`500\`.
   - Docker / Kubernetes: use \`docker_read\` \`greplogs <container> <pattern>\` (or \`grepfilelogs\`) / \`k8s_read\` \`greplogs <pod> <container> current <pattern>\` (or \`previous\` / \`grepfilelogs\`).
2. Extract the top application stack frame (file path, function/handler, line number) and request/payload context.
3. Call \`repo_search\` for the function name, route, or error message; then \`repo_read\` with a line range around the failing frame to inspect dereferences, assumptions, and input validation.
4. Check recent changes only when history is relevant: if \`inventory\` shows a configured \`productionCommit\` for the repository, use \`repo_diff\` to compare production with HEAD; otherwise inspect \`repo_log\`, \`repo_show\`, or \`repo_blame\` on the failing file.
5. Stop once the stack frame and source code confirm the exact triggering condition; do not repeat identical searches.

## Synthesize Findings
Map the log stack frame directly to the exact source file and line, and explain the input/data condition that triggers the crash (e.g. unguarded null/undefined dereference, missing field). Separate confirmed observations from hypotheses, and state revision alignment only if evidence supports it.

## Remediation Draft
Draft a minimal, targeted code fix (validation, null guard, explicit 4xx/error handling) with impact, verification (reproduce failing path/unit test and confirm 500 disappears), and rollback. Drafts only; never execute changes.`,
  },
  {
    id: 'builtin-db-connection-auth',
    name: 'db-connection-auth',
    description: '数据库连接失败、认证错误、密码错误、Access denied、权限不足、too many connections、连接池耗尽 / DB connection or auth failure',
    operations: ['database_status', 'database_read', 'log_tail', 'host_read', 'docker_read', 'k8s_read', 'repo_search', 'repo_read'],
    modes: APP_MODES,
    resources: DB_RESOURCES,
    content: `## Goal
Determine whether a database failure is caused by wrong application credentials, missing privileges, connection exhaustion, or network/server unavailability—and avoid misdiagnosing a healthy database as down.

## Workflow
1. Call \`database_status\` first to test whether the database instance itself is reachable and healthy (and check connection counters such as \`Threads_connected\` / \`Max_used_connections\` / \`Aborted_connects\` on MySQL or \`numbackends\` on PostgreSQL).
2. Read the application error log to see the exact client-side failure (e.g. \`Access denied\`, \`ER_ACCESS_DENIED_ERROR\`, \`password authentication failed\`, \`too many connections\`, \`ECONNREFUSED\`): use \`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\` (or \`docker_read\` \`greplogs\` / \`k8s_read\` \`greplogs\` when containerized).
3. Branch based on comparing step 1 and step 2:
   - If \`database_status\` succeeds while app logs report auth failure: the database server is healthy and the issue is almost certainly an application credential/user/host-allowlist mismatch. Use \`repo_search\` and \`repo_read\` to inspect where DB host, user, database, and password env/config keys are wired.
   - If connection counts are high or logs report connection exhaustion: call \`database_read\` \`activity\` and \`database_read\` \`transactions\` to find active/idle-in-transaction sessions holding connections.
   - If \`database_status\` itself fails to connect: cite the exact status error (timeout, refused, auth) and correlate with host/container logs.
4. All operations are strictly read-only; never alter credentials, grants, or terminate sessions.

## Synthesize Findings
Explicitly distinguish: (a) application wrong password/user while DB instance remains healthy, (b) missing privilege on a specific schema/table, (c) connection pool or server \`max_connections\` exhaustion, or (d) DB unreachable/down. Cite both database evidence and log/code evidence.

## Remediation Draft
Draft the concrete fix (correct app credential/secret key, minimal privilege grant, pool/max_connections tuning, or host allowlist update) with verification and rollback. Drafts only; never expose secrets.`,
  },
  {
    id: 'builtin-mysql-slow-query',
    name: 'mysql-slow-query',
    description: 'MySQL/PostgreSQL 慢查询、SQL 执行慢、全表扫描、缺少索引、慢日志、数据库耗时升高 / slow SQL, full table scan, missing index',
    operations: ['database_status', 'database_read', 'sql_query', 'log_tail', 'host_read', 'repo_search', 'repo_read', 'grafana_status', 'grafana_read', 'grafana_query'],
    modes: APP_MODES,
    resources: DB_RESOURCES,
    content: `## Goal
Identify the slow SQL statement (MySQL or PostgreSQL) and pinpoint why it is expensive (missing/unused index, full scan, artificial wait such as SLEEP, table bloat, or bad predicate).

## Workflow
1. Call \`database_status\` to check slow-query counters and overall load, and inspect application logs with \`log_tail\` (or \`host_read\` \`grep_log <path> <pattern>\`) for slow request entries or explicit slow SQL signatures (e.g. \`SLEEP\`, slow query warnings).
2. Call \`database_read\` \`slow_queries\` to list top statements by total execution time (note: on PostgreSQL without \`pg_stat_statements\`, this falls back to currently active queries—also check \`database_read\` \`activity\` if a query is running live).
3. For the top suspect statement, run a read-only \`sql_query\` with \`EXPLAIN <statement>\` to inspect scan type, estimated rows, and chosen key/index. Never run \`SELECT *\` on large tables.
4. Call \`database_read\` \`tables\` (table sizes, row counts, PostgreSQL \`n_dead_tup\` bloat and \`seq_scan\` vs \`idx_scan\`) and \`database_read\` \`indexes\` (index usage / unused indexes) to verify schema and index coverage.
5. Use \`repo_search\` and \`repo_read\` to locate where the query is constructed in application code.
6. Only if a Grafana resource is configured and latency trend verification helps: call \`grafana_status\`, then \`grafana_read\` to pick a panel with \`hasVariables: false\`, then \`grafana_query\` (and use \`analyze\` to aggregate/compare the returned table).

## Synthesize Findings
Name the exact slow SQL statement and explain why it is slow (e.g. explicit \`SLEEP\`, full table scan lacking a composite index, non-sargable predicate, stale stats/bloat). Cite \`database_status\`, \`database_read\` / \`sql_query\` EXPLAIN, and log/code evidence.

## Remediation Draft
Draft the concrete DDL/index addition, query rewrite, or code change with write-amplification/lock/storage impact, verification (\`EXPLAIN\` before/after and latency check), and rollback (e.g. \`DROP INDEX\`). Drafts only.`,
  },
  {
    id: 'builtin-db-lock-deadlock',
    name: 'db-lock-deadlock',
    description: '数据库锁等待、死锁、事务超时、lock wait timeout、deadlock、40P01、被阻塞会话 / DB lock contention or deadlock',
    operations: ['database_status', 'database_read', 'sql_query', 'log_tail', 'host_read', 'repo_search', 'repo_read'],
    modes: APP_MODES,
    resources: DB_RESOURCES,
    content: `## Goal
Identify the blocking chain or deadlock cycle (including transient deadlocks already rolled back by the database) and map the conflicting statements back to application transaction logic.

## Workflow
1. Call \`database_status\` first to inspect lock/deadlock counters (MySQL \`Innodb_row_lock_current_waits\` / \`Innodb_row_lock_waits\`; PostgreSQL \`deadlocks\`).
2. Call \`database_read\` \`locks\` to check currently blocked sessions and blockers, plus \`database_read\` \`transactions\` and \`database_read\` \`activity\` to spot long-running or \`idle in transaction\` sessions.
3. Because deadlocks are transient and immediately resolved by rolling back one transaction, \`database_read\` \`locks\` is often empty after the fact—pivot to historical deadlock evidence:
   - MySQL: run read-only \`sql_query\` with \`SHOW ENGINE INNODB STATUS\` and read the \`LATEST DETECTED DEADLOCK\` section.
   - PostgreSQL: read application or database server logs with \`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\` using literal \`40P01\` or \`deadlock\`.
4. Use \`repo_search\` and \`repo_read\` on the involved tables, SQL fragments, or error handlers to inspect transaction scope and lock acquisition order.
5. Never kill sessions or run locking/write statements.

## Synthesize Findings
Distinguish active lock wait (long blocker holding a row/table lock) from a cyclic deadlock (e.g. two transactions updating the same rows in opposite order, SQLSTATE \`40P01\`). Cite status counters, lock/transaction or historical deadlock evidence, and the exact source code path.

## Remediation Draft
Draft the fix (consistent lock ordering across transactions, shorter transaction boundaries, moving I/O outside transactions, appropriate index to narrow lock scope, or idempotent retry on \`40P01\`) with verification and rollback. Drafts only.`,
  },
];
