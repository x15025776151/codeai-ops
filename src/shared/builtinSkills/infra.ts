import type { BuiltinSkill } from './types.js';

const INFRA_MODES = ['incident', 'general'] as const;

export const INFRA_SKILLS: readonly BuiltinSkill[] = [
  {
    id: 'builtin-host-resource-pressure',
    name: 'host-resource-pressure',
    description: '主机 CPU 高、负载高、load average 飙升、内存不足、OOM、磁盘满、inode 耗尽、NPU 压力、系统卡顿 / host CPU, memory, disk or NPU pressure',
    operations: ['host_status', 'host_read', 'log_tail', 'docker_read', 'grafana_status', 'grafana_read', 'grafana_query'],
    modes: INFRA_MODES,
    resources: [{ kind: 'ssh' }, { kind: 'docker', requireSsh: true }],
    content: `## Goal
Pinpoint which specific resource (CPU, memory, disk/inode, network sockets, or NPU) is saturated on the host and identify the exact process, container, or volume causing it.

## Workflow
1. Call \`host_status\` first: a single call returns \`uptime\`, \`free -m\`, \`df -hP\`, \`/proc/loadavg\`, top 24 CPU processes, and cgroup CPU/memory limits. Do not split this initial triage into multiple separate calls.
2. Drill down ONLY on the saturated dimension shown by \`host_status\`:
   - CPU / load pressure: call \`host_read\` \`processes\` (top 40) and inspect the offending command/container; cross-check \`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\` if an application workload is driving the load.
   - Memory / OOM pressure: call \`host_read\` \`memory\`; if a systemd service is listed in \`inventory\` units, use \`host_read\` \`journal_grep <unit> <pattern>\` (always pass a configured unit name before the pattern); for containers check \`docker_read\` \`container <container>\` for \`OOMKilled\`.
   - Disk / volume pressure: call \`host_read\` \`disk\` (checks both space \`df -hP\` and inodes \`df -iP\`, including dedicated tmpfs/app volumes), then \`host_read\` \`list_logs\` to inspect configured log files and \`log_tail\` if an app wrote fill/temp files.
   - Socket / NPU pressure: use \`host_read\` \`sockets\` for port/connection anomalies, or \`host_read\` \`npu_smi\` on Ascend NPU hosts.
3. When containers are involved: use \`host_read\` \`docker_ps\` / \`host_read\` \`docker_stats\`, or on a Docker resource call \`docker_read\` \`containers\` followed by \`docker_read\` \`stats <container>\` (always pass the container name).
4. If Grafana is configured and historical trend confirmation is needed, call \`grafana_status\` -> \`grafana_read\` -> \`grafana_query\`. Avoid repeating identical recipes.

## Synthesize Findings
Name the exact exhausted resource, quantitative measurements (loadavg, CPU%, memory used/limit, volume used/free MiB or inode%), and the responsible process/container/file. Explicitly rule out unaffected dimensions so CPU, memory, and disk issues are not conflated. Cite every evidence ID.

## Remediation Draft
Draft targeted mitigations (stop/throttle runaway job, set container CPU/memory limits, clean/rotate temp or log files, expand volume) with impact, verification, and rollback. Drafts only.`,
  },
  {
    id: 'builtin-redis-memory-pressure',
    name: 'redis-memory-pressure',
    description: 'Redis 内存高、OOM command not allowed、maxmemory 满、key 被淘汰、evicted_keys、大 key、响应慢 / Redis OOM, eviction or slow commands',
    operations: ['redis_status', 'redis_read', 'log_tail', 'host_status', 'host_read'],
    modes: INFRA_MODES,
    resources: [{ kind: 'redis' }],
    content: `## Goal
Determine whether Redis pressure stems from hitting \`maxmemory\` under \`noeviction\`, aggressive key eviction, missing TTLs / big keys, single-shard skew in Cluster mode, slow commands, or host memory exhaustion.

## Workflow
1. Call \`redis_status\` first to inspect \`memory\`, \`clients\`, \`stats\`, and \`replication\` INFO (in Redis Cluster mode, compare every master shard for uneven memory skew). Record \`used_memory\`, \`maxmemory\`, \`maxmemory_policy\`, \`evicted_keys\`, and \`keyspace_hits\`/\`misses\`.
2. Check application logs via \`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\` for client errors such as \`OOM command not allowed\`.
3. Use bounded \`redis_read\` commands to diagnose key composition and latency:
   - \`DBSIZE\` for total key count and \`SLOWLOG GET 10\` for slow commands.
   - \`SCAN 0 MATCH * COUNT 100\` (in Cluster mode, reuse the returned opaque cursor unchanged) to sample representative keys; never use \`KEYS\`, \`HGETALL\`, or \`SMEMBERS\`.
   - On sampled keys, run \`TYPE <key>\`, \`TTL <key>\` (\`-1\` indicates no expiration), and \`MEMORY USAGE <key>\` to spot big keys or unbounded growth.
4. If Redis runs on a monitored host, call \`host_status\` to distinguish Redis \`maxmemory\` cap from OS-level memory shortage.

## Synthesize Findings
Distinguish: (a) \`used_memory\` at \`maxmemory\` with \`noeviction\` rejecting writes (OOM), (b) eviction thrashing (\`evicted_keys\` rising under LRU/LFU policy), (c) missing TTLs or a few oversized keys, (d) Cluster shard skew, or (e) host memory exhaustion. Cite \`redis_status\`, \`redis_read\`, and log evidence.

## Remediation Draft
Draft concrete actions (raise \`maxmemory\`, choose an appropriate eviction policy, add TTLs, split/compress big keys, rebalance hash tags/shards) with impact, verification, and rollback. Drafts only.`,
  },
  {
    id: 'builtin-container-k8s-unhealthy',
    name: 'container-k8s-unhealthy',
    description: '容器或 Pod 反复重启、CrashLoopBackOff、OOMKilled、退出码 137、Pod Pending、ImagePullBackOff、健康检查失败 / container or Pod unhealthy',
    operations: ['k8s_status', 'k8s_read', 'docker_status', 'docker_read', 'host_status', 'host_read', 'log_tail'],
    modes: INFRA_MODES,
    resources: [{ kind: 'kubernetes' }, { kind: 'docker' }],
    content: `## Goal
Identify why a Kubernetes Pod or Docker container is restarting, OOM-killed, failing probes, or failing to start, and corroborate the termination reason with container and host evidence.

## Workflow
1. For Kubernetes resources (stay within configured namespace and workloads):
   - Call \`k8s_status\` to confirm reachability and abnormal pod count, then \`k8s_read\` \`pods\` to locate unhealthy Pods.
   - Call \`k8s_read\` \`pod <pod>\` to inspect restart count, container states, \`lastState.terminated.reason\` (\`OOMKilled\`, \`Error\`, exit code such as \`137\`), probes, and resource requests/limits.
   - Call \`k8s_read\` \`events <pod>\` (or \`events\`) for Warning events (scheduling, \`ImagePullBackOff\`, probe failures, OOM).
   - Inspect crashed logs with \`k8s_read\` \`logs <pod> <container> previous\` and current logs with \`k8s_read\` \`logs <pod> <container>\` (or \`greplogs <pod> <container> previous <pattern>\`); on \`api=apiserver\` resources with \`logFiles\`, use \`filelogs\` / \`grepfilelogs\` for in-container log files.
   - When node or resource pressure is suspected, call \`k8s_read\` \`nodes\` and \`k8s_read\` \`metrics <pod>\`.
2. For Docker resources (stay within configured containers):
   - Call \`docker_status\`, then \`docker_read\` \`containers\` to find restarting/exited/unhealthy containers.
   - Inspect \`docker_read\` \`container <container>\` FIRST for \`OOMKilled\`, \`ExitCode\`, \`RestartCount\`, health status, and memory limits, plus \`docker_read\` \`events 1h\` for recent kill/die/oom events.
   - Read logs with \`docker_read\` \`logs <container>\`, \`docker_read\` \`greplogs <container> <pattern>\`, or \`filelogs\` / \`grepfilelogs\` when log files are configured.
   - Only when the container is currently running, call \`docker_read\` \`stats <container>\` (always include \`<container>\`) and \`docker_read\` \`top <container>\`.
   - If the Docker resource has \`sshConfigured=true\` (or a companion SSH host exists), call \`host_status\` / \`host_read\` \`memory\` (or \`log_tail\` on host logs) to check host-side memory pressure.

## Synthesize Findings
State the exact unhealthy state (\`CrashLoopBackOff\`, \`OOMKilled\` exit code 137, \`ImagePullBackOff\`, \`Pending\`, probe failure), restart count, resource limits vs usage, and supporting log/event evidence. Separate confirmed observations from hypotheses.

## Remediation Draft
Draft specific adjustments (raise memory/CPU limits or fix memory leak, fix image tag/pull secret, tune liveness/readiness probes, fix startup config) with impact, verification, and rollback. Drafts only.`,
  },
  {
    id: 'builtin-nginx-upstream-error',
    name: 'nginx-upstream-error',
    description: 'Nginx 502、504、Bad Gateway、Gateway Timeout、upstream timed out、连接拒绝、代理超时、连接数堆积 / Nginx 502/504 or upstream error',
    operations: ['nginx_status', 'nginx_read', 'log_tail', 'host_read', 'repo_search', 'repo_read'],
    modes: INFRA_MODES,
    resources: [{ kind: 'nginx' }],
    content: `## Goal
Determine why Nginx is returning 502/504 or dropping connections by correlating Nginx error/access logs, expanded proxy configuration, connection counters, and upstream application evidence.

## Workflow
1. Call \`nginx_status\` first to confirm reachability, binary version, and master/worker process presence.
2. Search configured Nginx logs (paths must match the resource \`logFiles\` allowlist):
   - Call \`nginx_read\` \`grep_error <path> <pattern>\` with a literal keyword such as \`upstream\`, \`timed out\`, \`502\`, \`Connection refused\`, or \`no live upstreams\`.
   - Optionally call \`nginx_read\` \`grep_access <path> 502\` (or \`504\`) to identify affected URIs, upstream addresses, and response/upstream timings.
3. Call \`nginx_read\` \`config\` (\`nginx -T\`) to inspect the matching \`server\` / \`location\`, \`proxy_pass\`, \`upstream\` pool, and timeout/buffer directives (\`proxy_connect_timeout\`, \`proxy_read_timeout\`, \`proxy_send_timeout\`).
4. If \`stubStatusPort\`/\`stubStatusPath\` are configured and connection saturation/leaks are suspected, call \`nginx_read\` \`stub_status\` (and \`nginx_read\` \`build\` if module availability needs verification).
5. Correlate with upstream application logs (\`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\`) and source code (\`repo_search\` / \`repo_read\`) to verify whether the upstream itself is slow, crashing, or refusing connections.

## Synthesize Findings
Explicitly distinguish: (a) Nginx \`proxy_read_timeout\` too short for legitimate upstream latency (upstream timed out -> 502/504), (b) upstream process down/refusing connections, (c) upstream closing connections prematurely / crashing, or (d) Nginx worker/connection saturation. Cite exact config directive values and log lines.

## Remediation Draft
Draft either the Nginx configuration change (e.g. raising \`proxy_read_timeout\`, upstream keepalive/health settings) or the upstream latency/crash fix, with impact, verification (\`nginx -t\` syntax check and endpoint probe), and rollback. Drafts only; never reload or modify Nginx.`,
  },
];
