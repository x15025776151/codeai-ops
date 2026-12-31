import type { BuiltinSkill } from './types.js';

const RUNTIME_APM_MODES = ['incident', 'general'] as const;

export const RUNTIME_AND_APM_SKILLS: readonly BuiltinSkill[] = [
  {
    id: 'builtin-http-upstream-failure',
    name: 'http-upstream-failure',
    description: '外部或上游 HTTP 接口 502/503/500、三方接口报错、网关转发失败、下游 API 返回异常 / upstream HTTP API 5xx or failure',
    operations: ['http_doc', 'http_call', 'log_tail', 'host_read', 'docker_read', 'k8s_read', 'repo_search', 'repo_read'],
    modes: RUNTIME_APM_MODES,
    resources: [{ kind: 'http' }],
    content: `## Goal
Verify whether an endpoint failure originates from an upstream/external HTTP dependency returning errors (5xx/4xx/timeouts) versus local request construction, auth, or error-handling logic.

## Workflow
1. Read application logs first to capture the failing upstream URL/path, HTTP status code (e.g. 502/503/500), and error message: use \`log_tail\` or \`host_read\` \`grep_log <path> <pattern>\` (or \`docker_read\` \`greplogs\` / \`k8s_read\` \`greplogs\` when containerized).
2. For the matching HTTP resource in \`inventory\`, ALWAYS call \`http_doc\` before calling \`http_call\` so you know the documented paths, query parameters, allowed methods, and read-only probe endpoints.
3. Call \`http_call\` with a read-only request conforming to \`allowedMethods\` and \`allowedPaths\` (put query parameters in \`query\`, never in \`path\`; never send \`body\` on GET) to directly observe the upstream response status and payload. If \`http_call\` returns HTTP 401/403, report that the configured HTTP credential expired and must be updated in environment settings.
4. Use \`repo_search\` and \`repo_read\` to inspect how the application calls this upstream (URL assembly, timeout, retry, circuit breaker, and how upstream errors are mapped to client responses).

## Synthesize Findings
Separate upstream failure (confirmed by direct \`http_call\` status/body and app logs) from local caller bug (wrong parameters, short client timeout, or expired auth). Cite both the log evidence and the direct \`http_call\` evidence.

## Remediation Draft
Draft actionable mitigations (upstream escalation with request/status evidence, circuit breaker/fallback response, retry/timeout tuning, or credential refresh) with impact, verification, and rollback. Drafts only; never execute mutating HTTP requests.`,
  },
  {
    id: 'builtin-vllm-inference-pressure',
    name: 'vllm-inference-pressure',
    description: 'vLLM 推理延迟高、推理排队、waiting 增加、KV cache 满、preemption 抢占、TTFT/TPOT 飙升、大模型推理变慢 / vLLM queue or KV cache pressure',
    operations: ['runtime_status', 'runtime_read', 'log_tail', 'host_read', 'docker_read', 'k8s_read'],
    modes: RUNTIME_APM_MODES,
    resources: [{ kind: 'runtime', provider: 'vllm-metrics' }],
    content: `## Goal
Determine whether LLM inference latency or timeouts are caused by vLLM request queuing, KV cache saturation and preemptions, batching limits, or underlying GPU/NPU hardware pressure.

## Workflow
1. Call \`runtime_status\` on the \`vllm-metrics\` resource to confirm the metrics endpoint is reachable.
2. Call \`runtime_read\` \`summary\` to collect structured serving metrics: inspect \`requests running / waiting / swapped\`, \`KV cache usage\`, \`preemption count\`, \`TTFT / TPOT / end-to-end\` latency percentiles, and per-model breakdown (\`byModel\`). Never invent values for metrics listed under \`absent\`.
3. Cross-check gateway or application logs (\`log_tail\`, \`host_read\` \`grep_log <path> <pattern>\`, \`docker_read\` \`greplogs\`, or \`k8s_read\` \`greplogs\`) to correlate client-visible latency/timeouts with the vLLM pressure signals.
4. If high TTFT appears alongside low throughput or suspected hardware issues, inspect container and accelerator health when configured: \`docker_read\` \`stats <container>\`, \`docker_read\` \`filelogs\` / \`grepfilelogs\` (e.g. vLLM logs or CANN plog), and \`host_read\` \`npu_smi\` on Ascend NPU hosts.

## Synthesize Findings
Explain the concrete bottleneck with numbers: e.g. high \`waiting\` queue + near-100% KV cache usage + rising \`preemptions\` (memory/concurrency saturation) vs single-model hot spot in \`byModel\` vs host/NPU thermal or HBM issue. Cite \`runtime_read\` summary and log/host evidence.

## Remediation Draft
Draft configuration or capacity adjustments (tune \`max-num-seqs\`, \`max-model-len\`, \`gpu-memory-utilization\`, enable request rate limiting/shedding, or scale replicas) with impact, verification (re-check waiting/KV cache/TTFT), and rollback. Drafts only.`,
  },
  {
    id: 'builtin-go-runtime-pprof',
    name: 'go-runtime-pprof',
    description: 'Go 服务 goroutine 泄漏、协程数暴涨、Go 内存持续增长、锁竞争、阻塞卡顿、pprof 性能分析 / Go goroutine leak, heap growth or contention',
    operations: ['runtime_status', 'runtime_read', 'log_tail', 'host_status', 'host_read', 'docker_read', 'k8s_read', 'repo_search', 'repo_read'],
    modes: RUNTIME_APM_MODES,
    resources: [{ kind: 'runtime', provider: 'go-pprof' }],
    content: `## Goal
Identify Go runtime bottlenecks—goroutine leaks, live heap growth, or lock/channel contention—from pprof profiles and trace the top offending stack frames to source code.

## Workflow
1. Call \`runtime_status\` on the \`go-pprof\` resource to confirm reachability (if unreachable because the process already crashed, pivot to \`host_status\` / \`docker_read\` \`container <container>\` / \`k8s_read\` \`pod <pod>\` for OOM evidence).
2. Collect only the pprof profiles matching the symptom:
   - Goroutine leak / stalls / high concurrency: call \`runtime_read\` \`goroutine\` to inspect total goroutine count and aggregated blocked stacks.
   - Memory growth / OOM risk: call \`runtime_read\` \`heap\` to compare **in-use** bytes/objects against cumulative allocations by function, then \`runtime_read\` \`allocs\` for GC allocation pressure. Never claim a memory leak from cumulative \`allocs\` alone.
   - Contention / tail latency: call \`runtime_read\` \`block\` and \`runtime_read\` \`mutex\`.
3. Correlate with application logs (\`log_tail\` / \`host_read\` \`grep_log <path> <pattern>\` / container logs) and process memory (\`host_status\`, \`docker_read\` \`stats <container>\`, or \`k8s_read\` \`metrics <pod>\`).
4. Extract the application package/function names from the top pprof stack frames, then use \`repo_search\` and \`repo_read\` to inspect the leak or blocking root cause (e.g. unbuffered channel send/receive without context cancellation, unclosed ticker/body, lock held across I/O).

## Synthesize Findings
Name the exact top stack frames, counts/bytes (e.g. total goroutines and how many are blocked at the same call site, or in-use heap share), and explain the code mechanism preventing release or progress. Cite pprof, log, and source code evidence.

## Remediation Draft
Draft the Go code fix (context cancellation/timeout, closing channels/readers/tickers, bounding worker concurrency, narrowing mutex scope) with impact, verification (compare pprof goroutine/heap counts under load), and rollback. Drafts only.`,
  },
  {
    id: 'builtin-apm-latency-tracing',
    name: 'apm-latency-tracing',
    description: '接口 p99/p95 延迟飙升、SLO 告警、监控指标异常、错误率升高、微服务链路变慢、慢调用追踪 / latency spike, Grafana metrics or SkyWalking tracing',
    operations: ['grafana_status', 'grafana_read', 'grafana_query', 'skywalking_status', 'skywalking_topology', 'skywalking_metrics', 'skywalking_traces', 'skywalking_trace', 'log_tail', 'host_read', 'repo_search', 'repo_read'],
    modes: RUNTIME_APM_MODES,
    resources: [{ kind: 'grafana' }, { kind: 'skywalking' }],
    content: `## Goal
Quantify an endpoint latency spike, error-rate increase, or SLO breach from observability metrics/traces, isolate the slow span or time window, and correlate it with logs and code.

## Workflow
1. If a Grafana resource is configured:
   - Call \`grafana_status\` to list dashboards, then \`grafana_read\` on the relevant dashboard to inspect panel IDs, queries, and \`hasVariables\`.
   - Call \`grafana_query\` reusing \`dashboardUid\` + \`panelId\` for panels with \`hasVariables: false\` (only use \`datasourceUid\` + \`expr\` when the panel has template variables and \`allowedDatasources\` permits custom queries). Pass either relative (\`offsetMinutes\` + \`timeRangeMinutes\`) or absolute (\`from\` + \`to\`) time range, never both.
2. If a SkyWalking resource is configured:
   - Call \`skywalking_status\` to obtain service \`id\` and \`name\`, and \`skywalking_topology\` to inspect upstream/downstream service dependencies and degraded call edges.
   - Call \`skywalking_metrics\` for relevant service/endpoint metrics (e.g. \`service_resp_time\`, \`service_sla\`, \`service_cpm\`; empty series means the OAP has no data for that metric).
   - Call \`skywalking_traces\` with \`serviceId\` for the incident window to locate slow or errored traces, then \`skywalking_trace\` on the representative \`traceId\` to inspect span durations, peers, and error tags.
3. For any result table returned by \`grafana_query\` or \`skywalking_metrics\`, use \`analyze\` (filter/aggregate/compare against a baseline window) or \`evidence_read\` to page rows instead of repeating identical queries.
4. Correlate the anomalous window, endpoint, or slow downstream span with application logs (\`log_tail\` / \`host_read\` \`grep_log <path> <pattern>\`) and source code (\`repo_search\` / \`repo_read\`).

## Synthesize Findings
Report concrete numbers (e.g. p99 latency value vs SLO threshold, baseline vs spike window, slowest span/peer and share of total duration) and tie them to log/code evidence. Separate confirmed bottlenecks from hypotheses.

## Remediation Draft
Draft targeted mitigations (optimize slow span/downstream call, add caching/timeout/circuit breaker, scale bottleneck service) with impact, verification (re-query Grafana/SkyWalking p99 and error rate), and rollback. Drafts only.`,
  },
  {
    id: 'builtin-prometheus-metrics-alerts',
    name: 'prometheus-metrics-alerts',
    description: 'Prometheus 告警触发、抓取目标异常、PromQL 指标趋势、错误率与延迟分位排查 / Prometheus alerts, scrape targets and PromQL diagnostics',
    operations: ['prometheus_status', 'prometheus_metrics', 'prometheus_query', 'log_tail', 'host_read', 'repo_search', 'repo_read'],
    modes: RUNTIME_APM_MODES,
    resources: [{ kind: 'prometheus' }],
    content: `## Goal
Investigate firing Prometheus alerts, down scrape targets, or metric regressions using bounded PromQL queries and correlate the anomaly window with logs and source code.

## Workflow
1. Call \`prometheus_status\` first to inspect active firing/pending alerts and down scrape targets grouped by job.
2. When metric names or label values are uncertain, call \`prometheus_metrics\` with \`match\` (regex/prefix or \`{selector}\`) or \`labelName\` before writing PromQL.
3. Call \`prometheus_query\` with bounded aggregating PromQL (\`rate\`, \`sum by\`, \`histogram_quantile\`, \`topk\`); use range queries for trend comparison (incident vs baseline window via \`offsetMinutes\` + \`timeRangeMinutes\`) and \`instant: true\` for point-in-time rankings. Use \`analyze\` or \`evidence_read\` on returned result tables instead of repeating queries.
4. Correlate the exact spike timestamp and implicated job/instance/handler with application logs (\`log_tail\` / \`host_read\` \`grep_log <path> <pattern>\`) and code (\`repo_search\` / \`repo_read\`).

## Synthesize Findings
State the firing alert/metric values, baseline vs incident delta, affected job/instance, and root cause corroborated by logs or code.

## Remediation Draft
Draft concrete remediation steps (fix hot handler/scrape failure, adjust resource limits or alert thresholds only when justified) with impact, verification via PromQL, and rollback. Drafts only.`,
  },
  {
    id: 'builtin-kafka-lag-and-poison-pill',
    name: 'kafka-lag-and-poison-pill',
    description: 'Kafka 消费积压、Consumer Lag 暴涨、Rebalance 卡顿、分区 ISR 异常、毒丸消息与消息格式错误排查 / Kafka lag, ISR and poison-pill message diagnostics',
    operations: ['kafka_status', 'kafka_topic', 'kafka_consumer_group', 'kafka_peek', 'log_tail', 'host_read', 'repo_search', 'repo_read'],
    modes: RUNTIME_APM_MODES,
    resources: [{ kind: 'kafka' }],
    content: `## Goal
Diagnose Kafka consumer lag, rebalance storms, under-replicated/offline partitions, or poison-pill message failures without committing offsets or disturbing production consumers.

## Workflow
1. Call \`kafka_status\` to list brokers, topics, and consumer group states (spot \`Empty\`, \`Dead\`, or stuck \`PreparingRebalance\` groups).
2. In parallel, call \`kafka_consumer_group\` on the affected \`groupId\` (check per-partition lag skew and \`committedOffset\`) and \`kafka_topic\` on the implicated \`topic\` (check leader, replicas, ISR, under-replicated/offline partitions, and retention/message-size configs). Use \`analyze\` or \`evidence_read\` on large partition tables.
3. If lag is stuck on a specific partition or logs show deserialization/handler errors, call \`kafka_peek\` with \`topic\`, \`partition\`, and \`kafkaOffset\` set to the stuck \`committedOffset\` (or omit \`kafkaOffset\` to inspect the latest messages; read-only, never commits offsets) to verify payload schema, headers, or poison-pill content.
4. Correlate with consumer error logs (\`log_tail\` / \`host_read\` \`grep_log <path> <pattern>\`) and consumer/producer code (\`repo_search\` / \`repo_read\`).

## Synthesize Findings
Report exact group state, total and per-partition lag, any under-replicated/offline partitions, and (when peeked) the offending offset/payload defect tied to consumer code.

## Remediation Draft
Draft concrete mitigations (handle/skip poison-pill via DLQ, fix deserialization/consumer throughput bottleneck, tune \`max.poll.interval.ms\`/concurrency, restore broker/ISR) with impact, verification (re-check \`kafka_consumer_group\` lag decay), and rollback. Drafts only.`,
  },
];
