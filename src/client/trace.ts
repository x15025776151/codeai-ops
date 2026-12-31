import type { DiagnosticEvent, EvidenceOperation } from '../shared/contracts.js';

export type TraceCategory = 'repo' | 'host' | 'database' | 'redis' | 'runtime' | 'k8s' | 'docker' | 'http' | 'nginx' | 'grafana' | 'skywalking' | 'prometheus' | 'kafka' | 'other';
export type TraceStatus = 'running' | 'done' | 'error' | 'interrupted';

export const OPERATION_META: Record<EvidenceOperation, { label: string; category: TraceCategory; short: string }> = {
  inventory: { label: '读取仓库与环境清单', category: 'repo', short: 'LIST' },
  repo_list: { label: '列出仓库目录', category: 'repo', short: 'LIST' },
  repo_files: { label: '按文件名查找源码', category: 'repo', short: 'FILES' },
  repo_search: { label: '搜索仓库代码', category: 'repo', short: 'SEARCH' },
  repo_read: { label: '读取仓库文件', category: 'repo', short: 'READ' },
  repo_diff: { label: '对比生产版本差异', category: 'repo', short: 'DIFF' },
  repo_log: { label: '查看提交历史', category: 'repo', short: 'LOG' },
  repo_show: { label: '查看提交内容', category: 'repo', short: 'SHOW' },
  repo_blame: { label: '查看代码行历史', category: 'repo', short: 'BLAME' },
  repo_symbols: { label: '搜索代码符号', category: 'repo', short: 'SYMBOL' },
  repo_trace: { label: '追踪调用链', category: 'repo', short: 'TRACE' },
  repo_architecture: { label: '查看代码架构', category: 'repo', short: 'ARCH' },
  skill_read: { label: '读取排查手册', category: 'other', short: 'SKILL' },
  data_catalog_read: { label: '读取数据语义目录', category: 'database', short: 'CATALOG' },
  memory_read: { label: '读取项目经验记忆', category: 'other', short: 'MEMORY' },
  evidence_read: { label: '分页读取结果表', category: 'other', short: 'TABLE' },
  analyze: { label: '分析结构化数据', category: 'other', short: 'ANALYZE' },
  script: { label: '执行只读批量脚本', category: 'other', short: 'SCRIPT' },
  host_status: { label: '读取主机状态', category: 'host', short: 'STATUS' },
  host_read: { label: '读取主机信息', category: 'host', short: 'HOST' },
  log_tail: { label: '读取日志', category: 'host', short: 'LOG' },
  journal_tail: { label: '读取 systemd 日志', category: 'host', short: 'JOURNAL' },
  database_status: { label: '读取数据库概览', category: 'database', short: 'DB' },
  database_read: { label: '读取数据库诊断', category: 'database', short: 'DB' },
  sql_query: { label: '执行只读 SQL', category: 'database', short: 'SQL' },
  sql_chunked_query: { label: '执行分片聚合 SQL', category: 'database', short: 'CHUNK' },
  redis_status: { label: '读取 Redis 概览', category: 'redis', short: 'REDIS' },
  redis_read: { label: '执行 Redis 只读命令', category: 'redis', short: 'REDIS' },
  runtime_status: { label: '读取运行时概览', category: 'runtime', short: 'PPROF' },
  runtime_read: { label: '读取运行时 profile', category: 'runtime', short: 'PPROF' },
  k8s_status: { label: '读取 Kubernetes 概览', category: 'k8s', short: 'K8S' },
  k8s_read: { label: '读取 Kubernetes 资源', category: 'k8s', short: 'K8S' },
  docker_status: { label: '读取 Docker 概览', category: 'docker', short: 'DOCKER' },
  docker_read: { label: '读取 Docker 资源', category: 'docker', short: 'DOCKER' },
  http_doc: { label: '读取 HTTP 接口文档', category: 'http', short: 'DOC' },
  http_call: { label: '调用 HTTP 接口', category: 'http', short: 'HTTP' },
  nginx_status: { label: '读取 Nginx 状态', category: 'nginx', short: 'NGINX' },
  nginx_read: { label: '读取 Nginx 配置与日志', category: 'nginx', short: 'NGINX' },
  grafana_status: { label: '列出 Grafana 看板', category: 'grafana', short: 'GRAF' },
  grafana_read: { label: '读取看板面板定义', category: 'grafana', short: 'GRAF' },
  grafana_query: { label: '查询 Grafana 面板数据', category: 'grafana', short: 'GRAF' },
  skywalking_status: { label: '列出 SkyWalking 服务', category: 'skywalking', short: 'SWKS' },
  skywalking_metrics: { label: '查询 SkyWalking 指标', category: 'skywalking', short: 'SWKM' },
  skywalking_traces: { label: '查询 SkyWalking 链路', category: 'skywalking', short: 'SWKT' },
  skywalking_trace: { label: '读取 SkyWalking 链路详情', category: 'skywalking', short: 'SWKD' },
  skywalking_topology: { label: '查询 SkyWalking 服务拓扑', category: 'skywalking', short: 'TOPO' },
  prometheus_status: { label: '读取 Prometheus 告警与目标', category: 'prometheus', short: 'PROM' },
  prometheus_metrics: { label: '发现 Prometheus 指标与标签', category: 'prometheus', short: 'PROM' },
  prometheus_query: { label: '执行 PromQL 只读查询', category: 'prometheus', short: 'PROM' },
  kafka_status: { label: '读取 Kafka 集群与消费组概览', category: 'kafka', short: 'KFK' },
  kafka_topic: { label: '读取 Kafka Topic 分区与配置', category: 'kafka', short: 'KFK' },
  kafka_consumer_group: { label: '查询 Kafka 消费组 Lag', category: 'kafka', short: 'KFK' },
  kafka_peek: { label: '抽样预览 Kafka 消息', category: 'kafka', short: 'PEEK' },
};

export function operationMeta(operation: string) {
  return (OPERATION_META as Record<string, { label: string; category: TraceCategory; short: string }>)[operation] ?? { label: `${operation} 采集`, category: 'other' as TraceCategory, short: 'ERR' };
}

export type TraceAction = {
  kind: 'action';
  id: string;
  operation: string;
  category: TraceCategory;
  resourceId?: string;
  argument?: string;
  evidenceId?: string;
  status: TraceStatus;
  startedAt?: string;
  at: string;
  elapsedMs?: number;
  detail: string;
  /** 权限拒绝行：label 用专属文案，不套「失败」包装。 */
  denied?: true;
};
export type TraceNote = {
  kind: 'note';
  id: string;
  text: string;
  at: string;
  /** 模型重试结构化信息，前端按当前语言格式化。 */
  retry?: { attempt: number; maxRetries: number; error: string };
};
export type TraceTurnDivider = { kind: 'turn'; id: string; round: number; at: string };
export type TraceItem = TraceAction | TraceNote | TraceTurnDivider;
export type TraceGroup = { kind: 'group'; id: string; category: TraceCategory; actions: TraceAction[] };
export type TraceRow = TraceAction | TraceNote | TraceGroup | TraceTurnDivider;

const elapsedBetween = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from));

/** 事件 → 时间线条目。`live=false` 时把残留的 running 动作标为已中断。 */
export function buildTrace(events: DiagnosticEvent[], live = true): TraceItem[] {
  const items: TraceItem[] = [];
  const byCall = new Map<string, TraceAction>();
  let round = 1;
  let seenTurnContent = false;
  for (const event of events) {
    if (event.type === 'state' && event.status === 'running') {
      if (seenTurnContent) {
        round++;
        items.push({ kind: 'turn', id: `turn-${round}-${event.seq}`, round, at: event.at });
        seenTurnContent = false;
      }
      continue;
    }
    if (event.type === 'tool_start') {
      const meta = operationMeta(event.operation);
      const action: TraceAction = {
        kind: 'action', id: event.callId, operation: event.operation, category: meta.category,
        ...(event.resourceId ? { resourceId: event.resourceId } : {}),
        ...(event.argument ? { argument: event.argument } : {}),
        status: 'running', startedAt: event.at, at: event.at, detail: '',
      };
      byCall.set(event.callId, action);
      items.push(action);
      seenTurnContent = true;
      continue;
    }
    if (event.type === 'evidence') {
      const action = event.callId ? byCall.get(event.callId) : undefined;
      if (action) {
        action.status = 'done'; action.at = event.at; action.detail = event.evidence.excerpt;
        action.evidenceId = event.evidence.id;
        action.elapsedMs = action.startedAt ? elapsedBetween(action.startedAt, event.at) : undefined;
      } else {
        const meta = operationMeta(event.evidence.operation);
        items.push({
          kind: 'action', id: `evidence-${event.seq}`, operation: event.evidence.operation, category: meta.category,
          ...(event.evidence.resourceId ? { resourceId: event.evidence.resourceId } : {}),
          evidenceId: event.evidence.id,
          status: 'done', at: event.at, detail: event.evidence.excerpt,
        });
        seenTurnContent = true;
      }
      continue;
    }
    if (event.type === 'tool_error') {
      const action = event.callId ? byCall.get(event.callId) : undefined;
      if (action) {
        action.status = 'error'; action.at = event.at; action.detail = event.message;
        action.elapsedMs = action.startedAt ? elapsedBetween(action.startedAt, event.at) : undefined;
      } else {
        const meta = operationMeta(event.operation);
        items.push({
          kind: 'action', id: `error-${event.seq}`, operation: event.operation, category: meta.category,
          ...(event.resourceId ? { resourceId: event.resourceId } : {}),
          status: 'error', at: event.at, detail: event.message,
        });
        seenTurnContent = true;
      }
      continue;
    }
    if (event.type === 'tool_done') {
      const action = byCall.get(event.callId);
      if (action) {
        action.status = 'done'; action.at = event.at;
        action.elapsedMs = action.startedAt ? elapsedBetween(action.startedAt, event.at) : undefined;
      }
      continue;
    }
    if (event.type === 'permission_denied') {
      const meta = operationMeta(event.toolName);
      items.push({
        kind: 'action', id: `denied-${event.seq}`, operation: event.toolName, category: meta.category,
        status: 'error', at: event.at, detail: event.reason, denied: true,
        ...(event.toolInput ? { argument: event.toolInput } : {}),
      });
      seenTurnContent = true;
      continue;
    }
    if (event.type === 'model_retry') {
      items.push({
        kind: 'note', id: `retry-${event.seq}`,
        text: `模型请求重试 ${event.attempt}/${event.maxRetries}：${event.error}`,
        retry: { attempt: event.attempt, maxRetries: event.maxRetries, error: event.error },
        at: event.at,
      });
      seenTurnContent = true;
      continue;
    }
    if (event.type === 'text') {
      const last = items.at(-1);
      if (last?.kind === 'note' && last.id.startsWith('note-')) {
        last.text = last.text + event.text;
        last.at = event.at;
      } else {
        items.push({ kind: 'note', id: `note-${event.seq}`, text: event.text, at: event.at });
      }
      seenTurnContent = true;
    }
  }
  if (!live) {
    for (const item of items) if (item.kind === 'action' && item.status === 'running') item.status = 'interrupted';
  }
  return items;
}

/** 连续 ≥3 个同类别动作合并为分组；叙述与会话边界打断分组。 */
export function groupTrace(items: TraceItem[]): TraceRow[] {
  const rows: TraceRow[] = [];
  let bucket: TraceAction[] = [];
  const flush = () => {
    if (!bucket.length) return;
    if (bucket.length >= 3) rows.push({ kind: 'group', id: `group-${bucket[0].category}-${bucket[0].id}`, category: bucket[0].category, actions: bucket });
    else rows.push(...bucket);
    bucket = [];
  };
  for (const item of items) {
    if (item.kind === 'action') {
      if (bucket.length && bucket[0].category !== item.category) flush();
      bucket.push(item);
    } else {
      flush();
      rows.push(item);
    }
  }
  flush();
  return rows;
}

/** 上下文窗口兜底：与引擎侧共用 shared 常量。 */
export { CONTEXT_WINDOW_TOKENS } from '../shared/contracts.js';

/** 会话用量：当前上下文 = 最后一条 usage 快照的输入合计（含缓存，每轮覆盖式）；输出为累计。 */
export function contextUsage(events: DiagnosticEvent[]): { contextTokens: number; outputTokens: number } {
  const snapshots = events.filter((event): event is Extract<DiagnosticEvent, { type: 'usage' }> => event.type === 'usage');
  const last = snapshots.at(-1);
  const contextTokens = last ? last.usage.inputTokens + (last.usage.cacheReadTokens ?? 0) + (last.usage.cacheWriteTokens ?? 0) : 0;
  const outputTokens = snapshots.reduce((sum, event) => sum + event.usage.outputTokens, 0);
  return { contextTokens, outputTokens };
}

/** 当前轮（最后一个 state=running 之后）的上下文裁剪事件；历史轮次的裁剪不再常驻展示。 */
export function currentTruncation(events: DiagnosticEvent[]) {
  let turnStart = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'state' && event.status === 'running') { turnStart = index; break; }
  }
  for (let index = events.length - 1; index > turnStart; index--) {
    const event = events[index];
    if (event.type === 'context_truncated') return event;
  }
  return undefined;
}

export function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`;
}

export function oneLine(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

/** 按类别与「仅看失败」过滤轨迹行，并清理无后续内容的空轮次分隔行。 */
export function filterTraceRows(rows: TraceRow[], options: { category: TraceCategory | 'all'; onlyFailures: boolean }): TraceRow[] {
  const { category, onlyFailures } = options;
  const matched: TraceRow[] = [];
  for (const row of rows) {
    if (row.kind === 'turn') {
      matched.push(row);
      continue;
    }
    if (row.kind === 'note') {
      if (!onlyFailures) matched.push(row);
      continue;
    }
    if (category !== 'all' && row.category !== category) continue;
    if (!onlyFailures) {
      matched.push(row);
      continue;
    }
    if (row.kind === 'action') {
      if (row.status === 'error') matched.push(row);
    } else {
      const failedActions = row.actions.filter(action => action.status === 'error');
      if (failedActions.length >= 3) matched.push({ ...row, actions: failedActions });
      else if (failedActions.length > 0) matched.push(...failedActions);
    }
  }
  // 去掉开头、连续或末尾的空轮次分隔行
  const cleaned: TraceRow[] = [];
  for (const row of matched) {
    if (row.kind === 'turn') {
      if (!cleaned.length || cleaned.at(-1)?.kind === 'turn') continue;
    }
    cleaned.push(row);
  }
  while (cleaned.at(-1)?.kind === 'turn') cleaned.pop();
  return cleaned;
}

/** 通过报告引用的 evidenceId 反查轨迹中的目标行（及所属分组 ID）。 */
export function findTraceTargetByEvidence(rows: TraceRow[], evidenceId: string): { actionId: string; groupId?: string } | undefined {
  for (const row of rows) {
    if (row.kind === 'action' && row.evidenceId === evidenceId) {
      return { actionId: row.id };
    }
    if (row.kind === 'group') {
      const hit = row.actions.find(action => action.evidenceId === evidenceId);
      if (hit) return { actionId: hit.id, groupId: row.id };
    }
  }
  return undefined;
}
