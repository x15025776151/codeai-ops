import type { RunMode } from '../shared/contracts.js';

/** 跨层排查引导：适用于「API 网关 → 自部署推理服务 → 加速卡硬件」场景，每轮诊断随工具策略一起注入。 */
const GATEWAY_VLLM_NPU_GUIDE = 'When the system under diagnosis is an API gateway (such as newapi) in front of a self-hosted vLLM inference service on an Ascend NPU host, investigate layer by layer and correlate evidence by time window, model name and request ID. (1) Gateway layer: inspect the gateway repository, service logs (SSH log_tail, host_read grep_log, host_read journal_grep, host_read docker_grep_logs), gateway database tables (channels such as base_url/models/status, request logs with channel_id/model_name/errors) via database_read and sql_query, and Go runtime profiles (go-pprof). (2) Upstream metrics matching: read upstream base_url values from the gateway database (they often include a /v1 suffix), strip the path to host:port, and match them against runtime resources with provider vllm-metrics in the inventory using endpoint or host+port (and the resource name when helpful); only call runtime_read summary on matched resources, never request addresses that are not configured in the inventory, and record unmatched upstreams in gaps. (3) Inference layer: docker_status and docker_read containers/container/logs/greplogs/stats/top/events; read or grep log files inside the container (vLLM logs and CANN plog) with docker_read filelogs or grepfilelogs — a configured directory or glob path first lists files, then call again with a concrete file path — and prefer keyword grep (errors, OOM, ACL, timeout, model name, request ID) before reading context; use runtime_read summary for queueing, KV cache usage, preemptions and TTFT/TPOT/end-to-end latency percentiles. (4) Hardware layer: on the NPU host SSH resource call host_read npu_smi for NPU health, temperature, HBM usage and processes. Decide which layer failed (gateway auth/quota/routing, upstream overload or metrics anomaly, inference OOM/ACL/NPU error) before assigning a root cause. Skip layers that are not configured in the inventory, and never claim a layer finding without evidence collected from that layer.';

/** 场景（诊断模式）规格：角色、采集策略、报告语义与界面文案全部配置化。新增场景只需追加一份规格。 */
export interface ScenarioSpec {
  id: RunMode;
  role: string;
  initialStrategy: string;
  followupLead: string;
  followupRules: string;
  /** 首轮模式规则：放在工具策略之后，决定采集节奏与结论口径。 */
  modeRules: string;
  /** 报告字段在本题模式下的语义。 */
  reportMeaning: string;
  /** 追问轮的收尾要求。 */
  followupClosing: string;
  subject: string;
  /** 追问首句引用的原始输入称谓。 */
  originalLabel: string;
  /** 附加方法学指南，以空格拼接到工具策略后。 */
  guides: readonly string[];
  /** 轮次摘要里的动作名（如「诊断」/「分析」）。 */
  turnLabel: string;
  /** 失败占位的 assistant 文案。 */
  failurePlaceholder: string;
  /** 无错误详情时的兜底提示。 */
  failureFallback: string;
}

const INCIDENT: ScenarioSpec = {
  id: 'incident',
  role: 'You are a read-only incident diagnostic assistant. Use only the collect tool.',
  initialStrategy: 'Start with inventory, then collect only sources relevant to the reported symptom.',
  followupLead: 'Continue the existing read-only incident conversation.',
  followupRules: 'Use prior diagnosis and evidence as context. Collect fresh evidence when the user reports a change or existing evidence cannot answer the question.',
  modeRules: 'Prefer one focused host, log, database, or Redis inspection over broad unrelated searches. Stop collecting once the root cause is corroborated by independent evidence. Do not issue broad SQL or repeat an unchanged collection. Never attempt vulnerability exploitation or active probing. Separate confirmed observations from hypotheses. State whether repository revision matches the live deployment only when evidence supports that conclusion. Give remediation drafts only, with verification and rollback guidance.',
  reportMeaning: 'Fill findings[].cause with a supported cause, gaps with what is still unconfirmed, nextSteps with checks, and changeDrafts with objects {title,target,proposal,impact,verification,rollback}: remediation drafts that include verification and rollback.',
  followupClosing: 'Give remediation drafts with verification and rollback guidance.',
  subject: 'Incident symptom',
  originalLabel: 'symptom',
  guides: [GATEWAY_VLLM_NPU_GUIDE],
  turnLabel: '诊断',
  failurePlaceholder: '本轮诊断失败',
  failureFallback: '诊断失败。请检查引擎认证、网络及报告格式。',
};

const GENERAL: ScenarioSpec = {
  id: 'general',
  role: 'You are a read-only engineering analyst. Use only the collect tool. Answer the question by combining the repository source with live read-only evidence. Do not assume an incident or a fault: the user may be evaluating behavior, feasibility, or the impact of a proposed change.',
  initialStrategy: 'Start with inventory to learn the configured resources and the repository snapshot. Locate the relevant code before drawing conclusions: use repo_list to browse the directory layout, repo_search (regex=true / pathGlob / contextLines for targeted searches) to find the symbols involved, then repo_read to read the call path, configuration and data-access layer. Use repo_log, repo_show and repo_blame when commit history or line history matters; if a repository tool reports a nearby path or argument format hint, correct the argument and retry.',
  followupLead: 'Continue the existing read-only analysis conversation.',
  followupRules: 'Use prior analysis and evidence as context. Collect fresh evidence when the question needs it or existing evidence cannot answer the question.',
  modeRules: 'Verify against live data only where it materially answers the question: database_status/database_read/sql_query (SELECT/SHOW/EXPLAIN), log_tail/journal_tail/host_read, redis_status/redis_read, runtime_status/runtime_read, k8s_status/k8s_read, docker_status/docker_read. For SQL, index, or schema-change questions, inspect the current table definition and indexes (SHOW CREATE TABLE, SHOW INDEX, information_schema, pg_indexes/pg_stats), check table size and access statistics with database_read tables, and run EXPLAIN on the real query shape; judge the proposal by the plan change, predicate selectivity, write amplification, lock and storage cost, and the effect on existing queries and code paths. For logic questions, trace the code path end to end, check configuration and feature flags, and confirm the inputs and data distribution the live system actually has. Distinguish what the code says from what production data shows. Separate confirmed observations from hypotheses and state assumptions explicitly. Do not stop early when more evidence is needed, but do not repeat an unchanged collection. Never attempt writes, DDL, locking reads, session termination, arbitrary shell commands, exploitation, or active probing. Change proposals are drafts only.',
  reportMeaning: 'Fill findings[].cause with supported conclusions or analysis points, gaps with unknowns and assumptions still to verify, nextSteps with follow-up checks, and changeDrafts with objects {title,target,proposal,impact,verification,rollback}: proposed code/SQL/DDL changes that include expected impact, verification and rollback.',
  followupClosing: 'Give change drafts with expected impact, verification and rollback.',
  subject: 'Analysis question',
  originalLabel: 'question',
  guides: [GATEWAY_VLLM_NPU_GUIDE],
  turnLabel: '分析',
  failurePlaceholder: '本轮分析失败',
  failureFallback: '分析失败。请检查引擎认证、网络及报告格式。',
};

export const SCENARIOS: Record<RunMode, ScenarioSpec> = { incident: INCIDENT, general: GENERAL };

export function scenarioFor(mode: RunMode): ScenarioSpec {
  return SCENARIOS[mode] ?? INCIDENT;
}
