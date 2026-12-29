/**
 * 内置通用排查手册（随产品发布，代码内常量）。
 * 结构与 HolmesGPT（Apache-2.0）的 SKILL.md 章节风格一致，正文按本产品现有只读操作重写。
 * 项目手册同名（name 大小写不敏感）时会覆盖内置手册。
 */
export type BuiltinSkill = {
  id: string;
  name: string;
  description: string;
  content: string;
  /** 正文中会调用的顶层 TOOL_OPERATIONS 名，供测试校验全部属于只读操作集。 */
  operations: string[];
};

export const BUILTIN_SKILLS: BuiltinSkill[] = [
  {
    id: 'builtin-app-config-missing',
    name: 'app-config-missing',
    description: '应用启动失败、配置缺失、环境变量未设置、CONFIG_MISSING、功能因缺少配置而不可用',
    operations: ['host_status', 'log_tail', 'host_read', 'repo_search', 'repo_read'],
    content: `## Goal
Locate which required configuration item is missing or misconfigured and explain where it should be defined.

## Workflow
1. Call \`host_status\` to confirm the host is reachable before collecting logs.
2. Read recent application logs with \`log_tail\` (or \`host_read\` recipe \`grep_log\` for a literal keyword such as CONFIG_MISSING / missing / required). Keep the path within the configured log allowlist.
3. Use \`repo_search\` to locate where the configuration key is read in code (literal search on the key name).
4. Use \`repo_read\` on the matching file to check defaults, required validation, and the expected environment variable name.
5. If the service runs in a container, use \`host_read\` recipe \`docker_logs\` (or \`docker_read\` logs) only when the logs are not on the host.
6. Do not re-run the same collection with the same arguments; prefer one focused log read and one code read.

## Synthesize Findings
Cite both the log evidence (exact error message / key name) and the code evidence (where the key is required). State the missing key explicitly and separate confirmed observations from hypotheses.

## Remediation Draft
Draft the configuration addition (key, expected value shape, where it is configured) and a verification step (e.g. restart and re-check logs). Never execute changes.`,
  },
  {
    id: 'builtin-app-exception',
    name: 'app-exception',
    description: '应用返回 500、panic、TypeError、未捕获异常、堆栈跟踪、订单或请求处理失败',
    operations: ['log_tail', 'host_read', 'repo_search', 'repo_read', 'repo_diff'],
    content: `## Goal
Find the failing code path behind an application exception and identify the concrete cause (null/undefined access, missing validation, recent change).

## Workflow
1. Collect the stack trace: \`log_tail\` on the application log, or \`host_read\` recipe \`grep_log\` with a literal term such as TypeError / panic / 500.
2. Extract the file path, function name and line number from the stack trace.
3. \`repo_search\` for the function or error message to locate the source file; \`repo_read\` with a line range around the failure to inspect the code.
4. Check what value is undefined/null and whether it is validated before use.
5. If a recent change is plausible, \`repo_diff\` (or \`repo_log\`) to review recent modifications near the failing code.
6. Do not repeat identical log greps; one focused trace is enough.

## Synthesize Findings
Tie the log stack frame to the exact source line and explain the data condition that triggers it. Cite both log evidence and code evidence.

## Remediation Draft
Draft a code fix (null/undefined check or optional chaining) with a verification step (reproduce the failing endpoint) and rollback note. Drafts only, never execute.`,
  },
  {
    id: 'builtin-db-connection-auth',
    name: 'db-connection-auth',
    description: '数据库连接失败、认证错误、权限不足、Access denied、too many connections、连接被拒绝',
    operations: ['database_status', 'database_read', 'log_tail', 'host_read', 'repo_search'],
    content: `## Goal
Determine whether the database failure is connectivity, authentication/authorization, or connection exhaustion.

## Workflow
1. Call \`database_status\` first: it reports connectivity and basic error information.
2. If connected, call \`database_read\` section \`activity\` to inspect current sessions and connection counts.
3. Check the database host logs with \`log_tail\` (or \`host_read\` recipe \`grep_log\` with literal "Access denied" / "authentication" / "too many connections").
4. Use \`repo_search\` to find the configured database user/host/port in the application code or config; \`repo_read\` the relevant configuration file if needed.
5. Do not attempt to change credentials or permissions; all operations are read-only.

## Synthesize Findings
Distinguish: wrong credentials (auth error in server log), missing privilege (access denied on specific object), network reachability (status error), or connection limit reached (activity shows many sessions). Cite database and log evidence.

## Remediation Draft
Draft the concrete correction (user grant, credential update, connection pool limit, allowlist) with verification and rollback notes. Drafts only.`,
  },
  {
    id: 'builtin-mysql-slow-query',
    name: 'mysql-slow-query',
    description: 'SQL 慢、接口响应时间升高、慢查询、全表扫描、缺少索引、慢日志',
    operations: ['database_read', 'sql_query', 'repo_search', 'grafana_query'],
    content: `## Goal
Identify the slow SQL statement and the reason for its cost (missing index, bad plan, large scan).

## Workflow
1. Call \`database_read\` section \`slow_queries\` to list statements ordered by accumulated time.
2. For the top statement, run a read-only \`sql_query\` with \`EXPLAIN\` (prefix the statement with EXPLAIN) to inspect access type, rows examined and possible keys.
3. Call \`database_read\` section \`tables\` and \`indexes\` to check table size, rows accessed, and which indexes exist or are unused.
4. Use \`repo_search\` to find where the statement is issued in code (table name or query fragment).
5. If a Grafana resource is configured, optionally \`grafana_query\` to compare the latency/throughput window.
6. Never run SELECT * on large tables; no write statements.

## Synthesize Findings
Explain the gap between the plan and existing indexes (e.g. missing composite index on filter columns, function on indexed column, OR-style predicate). Cite the slow query evidence, EXPLAIN evidence and index evidence.

## Remediation Draft
Draft the index DDL or SQL rewrite with impact (write amplification, storage), verification (EXPLAIN before/after) and rollback (DROP INDEX). Drafts only.`,
  },
  {
    id: 'builtin-db-lock-deadlock',
    name: 'db-lock-deadlock',
    description: '锁等待、死锁、事务超时、lock wait timeout、deadlock、被阻塞会话',
    operations: ['database_read', 'sql_query', 'log_tail', 'repo_search'],
    content: `## Goal
Find the blocking chain or deadlock participants and the statements involved.

## Workflow
1. Call \`database_read\` section \`locks\` to see blocked sessions and their blockers.
2. Call \`database_read\` sections \`transactions\` and \`activity\` to inspect long-running and idle-in-transaction sessions.
3. For MySQL, run read-only \`sql_query\` with \`SHOW ENGINE INNODB STATUS\` and read the LATEST DETECTED DEADLOCK section. For PostgreSQL, read the database server log with \`log_tail\` for deadlock details.
4. Map the offending statements or table names to code with \`repo_search\`.
5. Do not kill sessions or execute writes; only observe.

## Synthesize Findings
Identify the wait-for cycle or lock holder, the transaction boundary left open, and the statement pattern that causes contention. Cite lock, transaction and log evidence.

## Remediation Draft
Draft the correction (shorten transaction, consistent lock ordering, add/remove index, retry handling) with verification and rollback. Drafts only.`,
  },
  {
    id: 'builtin-host-resource-pressure',
    name: 'host-resource-pressure',
    description: '主机 CPU 高、负载高、内存不足、OOM、磁盘满、系统卡顿',
    operations: ['host_read', 'docker_read', 'grafana_query'],
    content: `## Goal
Determine which process or resource exhausted CPU, memory or disk on the host and whether the cause is a container or system process.

## Workflow
1. Call \`host_read\` recipe \`load\` and \`processes\` to see load average and top consumers.
2. For memory pressure, call \`host_read\` recipe \`memory\`; for OOM kills call \`host_read\` recipe \`journal_grep\` with literal "Out of memory" or "oom-kill".
3. Call \`host_read\` recipe \`disk\` to check filesystem usage; if a filesystem is full, call \`host_read\` recipe \`list_logs\` to inspect files within the configured log allowlist.
4. For containers, use \`host_read\` recipe \`docker_ps\` / \`docker_stats\`, or \`docker_read\` \`containers\` / \`stats\`.
5. If Grafana is configured, optionally \`grafana_query\` for the same time window.
6. Avoid repeating the same recipe with the same arguments.

## Synthesize Findings
Name the top consumer and the resource it exhausted; cross-check host metrics with container stats when available. Cite each evidence id.

## Remediation Draft
Draft mitigations (restart/limit a container, rotate logs, expand volume, tune limits) with verification and rollback notes. Drafts only.`,
  },
  {
    id: 'builtin-redis-memory-pressure',
    name: 'redis-memory-pressure',
    description: 'Redis 内存高、key 被淘汰、OOM、响应慢、maxmemory、evicted keys、大 key',
    operations: ['redis_status', 'redis_read', 'host_status'],
    content: `## Goal
Identify whether Redis memory pressure is from maxmemory/eviction policy, large keys, or host memory shortage.

## Workflow
1. Call \`redis_status\` to read INFO: used_memory, maxmemory, maxmemory-policy, evicted_keys, keyspace hits/misses.
2. Call \`redis_read\` with \`SLOWLOG GET\` (bounded) to see slow commands, and \`MEMORY USAGE <key>\` for a suspected large key.
3. Use bounded \`SCAN\` / \`HSCAN\` with small COUNT to sample key sizes; never use KEYS or HGETALL/SMEMBERS.
4. Call \`host_status\` to compare host memory usage if the Redis instance is on a monitored host.
5. All commands are read-only and allowlisted; keep ranges small.

## Synthesize Findings
Distinguish eviction pressure (evicted_keys growing, policy noeviction), a few large keys (MEMORY USAGE result), or host-level OOM. Cite redis_status and redis_read evidence.

## Remediation Draft
Draft actions (raise maxmemory, adjust eviction policy, split/expire large keys, add memory) with verification and rollback. Drafts only.`,
  },
  {
    id: 'builtin-container-k8s-unhealthy',
    name: 'container-k8s-unhealthy',
    description: '容器反复重启、CrashLoopBackOff、OOMKilled、Pod Pending、镜像拉取失败、容器异常退出',
    operations: ['k8s_status', 'k8s_read', 'docker_status', 'docker_read'],
    content: `## Goal
Find why a container or Pod is unhealthy (restart, termination reason, scheduling or image issue).

## Workflow
1. For Kubernetes: call \`k8s_read\` action \`pods\` to list Pods and statuses; then \`pod <pod>\` for container status and last termination reason (OOMKilled, Error, exit code).
2. Call \`k8s_read\` action \`events\` (optionally for the Pod) to see scheduling, image pull or probe failures.
3. Read logs with \`k8s_read\` action \`logs <pod> <container>\` and again with \`logs <pod> <container> previous\` to get the crashed instance logs.
4. Check \`k8s_read\` actions \`nodes\` and \`metrics\` for node pressure or resource limits.
5. For Docker: call \`docker_status\`, then \`docker_read\` \`containers\`, \`stats\`, \`logs <container>\` or \`greplogs <container> <pattern>\`, and \`container <container>\` for exit code.
6. Stay within configured workloads / containers scope; do not request other Pods or containers.

## Synthesize Findings
State the termination reason (OOMKilled, CrashLoopBackOff, ImagePullBackOff, Pending) and the concrete evidence. Separate confirmed observation from hypothesis.

## Remediation Draft
Draft corrections (raise memory limit, fix image tag, adjust readiness probe, resource request) with verification and rollback. Drafts only.`,
  },
];
