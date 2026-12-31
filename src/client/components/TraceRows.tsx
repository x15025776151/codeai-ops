import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, Loader2, Minus, X } from 'lucide-react';
import type { EvidenceOperation, Resource } from '../../shared/contracts.js';
import { formatDuration, oneLine, operationMeta, type TraceAction, type TraceCategory, type TraceGroup } from '../trace.js';
import { CopyButton } from './CopyButton.js';

export const CATEGORY_STYLE: Record<TraceCategory, string> = {
  repo: 'border-emerald-200 text-emerald-600 dark:border-emerald-500/30 dark:text-emerald-400',
  host: 'border-sky-200 text-sky-600 dark:border-sky-500/30 dark:text-sky-400',
  database: 'border-amber-200 text-amber-600 dark:border-amber-500/30 dark:text-amber-400',
  redis: 'border-rose-200 text-rose-600 dark:border-rose-500/30 dark:text-rose-400',
  runtime: 'border-violet-200 text-violet-600 dark:border-violet-500/30 dark:text-violet-400',
  k8s: 'border-blue-200 text-blue-600 dark:border-blue-500/30 dark:text-blue-400',
  docker: 'border-cyan-200 text-cyan-600 dark:border-cyan-500/30 dark:text-cyan-400',
  http: 'border-teal-200 text-teal-600 dark:border-teal-500/30 dark:text-teal-400',
  nginx: 'border-lime-200 text-lime-600 dark:border-lime-500/30 dark:text-lime-400',
  grafana: 'border-orange-200 text-orange-600 dark:border-orange-500/30 dark:text-orange-400',
  skywalking: 'border-indigo-200 text-indigo-600 dark:border-indigo-500/30 dark:text-indigo-400',
  prometheus: 'border-red-200 text-red-600 dark:border-red-500/30 dark:text-red-400',
  kafka: 'border-fuchsia-200 text-fuchsia-600 dark:border-fuchsia-500/30 dark:text-fuchsia-400',
  other: 'border-slate-200 text-slate-500 dark:border-slate-700/50 dark:text-slate-400',
};

export const CATEGORY_KEYS: Record<TraceCategory, string> = {
  repo: 'categoryRepo',
  host: 'categoryHost',
  database: 'categoryDatabase',
  redis: 'categoryRedis',
  runtime: 'categoryRuntime',
  k8s: 'categoryKubernetes',
  docker: 'categoryDocker',
  http: 'categoryHttp',
  nginx: 'categoryNginx',
  grafana: 'categoryGrafana',
  skywalking: 'categorySkywalking',
  prometheus: 'categoryPrometheus',
  kafka: 'categoryKafka',
  other: 'categoryOther',
};

export const OPERATION_KEYS: Record<EvidenceOperation, string> = {
  inventory: 'opInventory',
  repo_list: 'opRepoList',
  repo_files: 'opRepoFiles',
  repo_search: 'opRepoSearch',
  repo_read: 'opRepoRead',
  repo_diff: 'opRepoDiff',
  repo_log: 'opRepoLog',
  repo_show: 'opRepoShow',
  repo_blame: 'opRepoBlame',
  repo_symbols: 'opRepoSymbols',
  repo_trace: 'opRepoTrace',
  repo_architecture: 'opRepoArchitecture',
  skill_read: 'opSkillRead',
  data_catalog_read: 'opDataCatalogRead',
  memory_read: 'opMemoryRead',
  evidence_read: 'opEvidenceRead',
  analyze: 'opAnalyze',
  script: 'opScript',
  host_status: 'opHostStatus',
  host_read: 'opHostRead',
  log_tail: 'opLogTail',
  journal_tail: 'opJournalTail',
  database_status: 'opDatabaseStatus',
  database_read: 'opDatabaseRead',
  sql_query: 'opSqlQuery',
  sql_chunked_query: 'opSqlChunkedQuery',
  redis_status: 'opRedisStatus',
  redis_read: 'opRedisRead',
  runtime_status: 'opRuntimeStatus',
  runtime_read: 'opRuntimeRead',
  k8s_status: 'opK8sStatus',
  k8s_read: 'opK8sRead',
  docker_status: 'opDockerStatus',
  docker_read: 'opDockerRead',
  http_doc: 'opHttpDoc',
  http_call: 'opHttpCall',
  nginx_status: 'opNginxStatus',
  nginx_read: 'opNginxRead',
  grafana_status: 'opGrafanaStatus',
  grafana_read: 'opGrafanaRead',
  grafana_query: 'opGrafanaQuery',
  skywalking_status: 'opSkywalkingStatus',
  skywalking_metrics: 'opSkywalkingMetrics',
  skywalking_traces: 'opSkywalkingTraces',
  skywalking_trace: 'opSkywalkingTrace',
  skywalking_topology: 'opSkywalkingTopology',
  prometheus_status: 'opPrometheusStatus',
  prometheus_metrics: 'opPrometheusMetrics',
  prometheus_query: 'opPrometheusQuery',
  kafka_status: 'opKafkaStatus',
  kafka_topic: 'opKafkaTopic',
  kafka_consumer_group: 'opKafkaConsumerGroup',
  kafka_peek: 'opKafkaPeek',
};

export const ROW = 'flex min-h-[34px] items-center gap-2.5 border-b border-slate-100 px-2.5 py-1.5 text-[11px] last:border-b-0 dark:border-slate-700/40';
export const BADGE = 'flex h-5 w-[64px] shrink-0 items-center justify-center rounded-md border font-mono text-[8px] tracking-wide';

function StatusIcon({ status }: { status: TraceAction['status'] }) {
  if (status === 'running') return <Loader2 size={11} className="shrink-0 animate-spin text-blue-500 dark:text-blue-400" />;
  if (status === 'done') return <Check size={12} className="shrink-0 text-emerald-500 dark:text-emerald-400" />;
  if (status === 'error') return <X size={12} className="shrink-0 text-rose-500 dark:text-rose-400" />;
  return <Minus size={11} className="shrink-0 text-slate-300 dark:text-slate-600" />;
}

export function ActionRow({ action, resources, isOpen, onToggle, elapsedOf, highlighted = false }: {
  action: TraceAction;
  resources: Resource[];
  isOpen: boolean;
  onToggle: () => void;
  elapsedOf: (action: TraceAction) => number | undefined;
  highlighted?: boolean;
}) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (highlighted) rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlighted]);

  const meta = operationMeta(action.operation);
  const expandable = action.detail.length > 0 || Boolean(action.argument);
  const elapsed = elapsedOf(action);
  const opKey = (OPERATION_KEYS as Record<string, string | undefined>)[action.operation];
  const label = action.denied
    ? t('ops.trace.permissionDenied', { tool: action.operation })
    : opKey ? t(`ops.trace.${opKey}`) : meta.label;
  const target = action.resourceId
    ? resources.find(resource => resource.id === action.resourceId)?.name ?? t('ops.trace.removedResource')
    : t('ops.trace.repo');

  return <>
    <div
      ref={rowRef}
      className={`${ROW} ${expandable ? 'cursor-pointer hover:bg-slate-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-blue-400 dark:hover:bg-obsidian-700/40' : ''} ${
        highlighted ? 'bg-blue-50/90 ring-1 ring-inset ring-blue-400 dark:bg-blue-500/15 dark:ring-blue-500/60' : ''
      }`}
      role={expandable ? 'button' : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? isOpen : undefined}
      onClick={expandable ? onToggle : undefined}
      onKeyDown={expandable ? event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); }
      } : undefined}
    >
      <StatusIcon status={action.status} />
      <span className={`${BADGE} ${CATEGORY_STYLE[action.category]}`}>{meta.short}</span>
      <span className="shrink-0 whitespace-nowrap text-slate-700 dark:text-slate-300">
        {action.denied || action.status !== 'error' ? label : t('ops.trace.failedLabel', { label })}
      </span>
      <span className="max-w-[128px] shrink truncate text-[10px] text-slate-400 dark:text-slate-500">{target}</span>
      {action.argument && (
        <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-slate-400 dark:text-slate-500" title={action.argument}>
          {oneLine(action.argument)}
        </code>
      )}
      <span className="ml-auto shrink-0 font-mono text-[9px] text-slate-400 dark:text-slate-500">
        {elapsed === undefined ? '' : formatDuration(elapsed)}
      </span>
      <ChevronRight size={12} className={`shrink-0 text-slate-300 transition-transform dark:text-slate-600 ${isOpen ? 'rotate-90' : ''}`} aria-hidden="true" />
    </div>
    {isOpen && (
      <div className="space-y-2 border-b border-slate-100 bg-slate-50 px-3 py-2.5 dark:border-slate-700/40 dark:bg-obsidian-900">
        {action.argument && (
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-mono text-[9px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
                {t('ops.trace.argumentLabel')}
              </span>
              <CopyButton text={action.argument} className="bg-white dark:bg-obsidian-800" />
            </div>
            <pre className="m-0 max-h-[160px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-slate-200/80 bg-white px-2.5 py-2 font-mono text-[10px] leading-relaxed text-slate-700 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-200">{action.argument}</pre>
          </div>
        )}
        {action.detail && (
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-mono text-[9px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
                {t('ops.trace.outputLabel')}
              </span>
              <CopyButton text={action.detail} className="bg-white dark:bg-obsidian-800" />
            </div>
            <pre className={`m-0 max-h-[260px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-slate-200/80 bg-white px-2.5 py-2 font-mono text-[10px] leading-relaxed dark:border-slate-700/50 dark:bg-obsidian-800 ${
              action.status === 'error' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-600 dark:text-slate-300'
            }`}>{action.detail}</pre>
          </div>
        )}
      </div>
    )}
  </>;
}

export function GroupRow({ group, resources, isOpen, onToggle, open, onToggleItem, elapsedOf, highlightedActionId }: {
  group: TraceGroup;
  resources: Resource[];
  isOpen: boolean;
  onToggle: () => void;
  open: Record<string, boolean>;
  onToggleItem: (id: string, fallback: boolean) => void;
  elapsedOf: (action: TraceAction) => number | undefined;
  highlightedActionId?: string;
}) {
  const { t } = useTranslation();
  const failed = group.actions.filter(action => action.status === 'error').length;
  const active = group.actions.some(action => action.status === 'running');
  const total = group.actions.reduce((sum, action) => sum + (elapsedOf(action) ?? 0), 0);
  return <div>
    <div
      className={`${ROW} cursor-pointer hover:bg-slate-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-blue-400 dark:hover:bg-obsidian-700/40`}
      role="button"
      tabIndex={0}
      aria-expanded={isOpen}
      onClick={onToggle}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); } }}
    >
      <StatusIcon status={active ? 'running' : 'done'} />
      <span className={`${BADGE} ${CATEGORY_STYLE[group.category]}`}>{t(`ops.trace.${CATEGORY_KEYS[group.category]}`)}</span>
      <span className="shrink-0 text-slate-700 dark:text-slate-300">{t('ops.trace.steps', { count: group.actions.length })}</span>
      {failed > 0 && <span className="shrink-0 font-mono text-[9px] text-rose-500 dark:text-rose-400">{t('ops.trace.failed', { count: failed })}</span>}
      <span className="ml-auto shrink-0 font-mono text-[9px] text-slate-400 dark:text-slate-500">{formatDuration(total)}</span>
      <ChevronRight size={12} className={`shrink-0 text-slate-300 transition-transform dark:text-slate-600 ${isOpen ? 'rotate-90' : ''}`} aria-hidden="true" />
    </div>
    {isOpen && <div className="ml-2 border-l border-slate-200 pl-2 dark:border-slate-700/50">
      {group.actions.map(action => <ActionRow
        key={action.id} action={action} resources={resources} elapsedOf={elapsedOf}
        isOpen={open[action.id] ?? false} onToggle={() => onToggleItem(action.id, false)}
        highlighted={highlightedActionId === action.id}
      />)}
    </div>}
  </div>;
}
