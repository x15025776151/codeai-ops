import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, Loader2, Minus, X } from 'lucide-react';
import type { DiagnosticEvent, EvidenceOperation, Resource, RunMode } from '../shared/contracts.js';
import { modeVariant } from './modeCopy.js';
import {
  buildTrace, formatDuration, groupTrace, oneLine, operationMeta,
  type TraceAction, type TraceCategory, type TraceGroup,
} from './trace.js';
import { card, eyebrow } from './styles.js';

const NEAR_BOTTOM = 24;

const CATEGORY_STYLE: Record<TraceCategory, string> = {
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
  other: 'border-slate-200 text-slate-500 dark:border-slate-700/50 dark:text-slate-400',
};

const CATEGORY_KEYS: Record<TraceCategory, string> = {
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
  other: 'categoryOther',
};

const OPERATION_KEYS: Record<EvidenceOperation, string> = {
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
  evidence_read: 'opEvidenceRead',
  analyze: 'opAnalyze',
  host_status: 'opHostStatus',
  host_read: 'opHostRead',
  log_tail: 'opLogTail',
  journal_tail: 'opJournalTail',
  database_status: 'opDatabaseStatus',
  database_read: 'opDatabaseRead',
  sql_query: 'opSqlQuery',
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
};

const ROW = 'flex min-h-[34px] items-center gap-2.5 border-b border-slate-100 px-2.5 py-1.5 text-[11px] last:border-b-0 dark:border-slate-700/40';

const BADGE = 'flex h-5 w-[64px] shrink-0 items-center justify-center rounded-md border font-mono text-[8px] tracking-wide';

export function CollectionTrace({ events, resources, running, mode }: {
  events: DiagnosticEvent[];
  resources: Resource[];
  running: boolean;
  mode: RunMode;
}) {
  const { t } = useTranslation();
  const allRows = useMemo(() => groupTrace(buildTrace(events, running)), [events, running]);
  const [category, setCategory] = useState<TraceCategory | 'all'>('all');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [follow, setFollow] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const scroller = useRef<HTMLDivElement>(null);
  // 叙述行（note）不绑定类别，过滤时始终保留
  const rows = useMemo(() => category === 'all'
    ? allRows
    : allRows.filter(row => row.kind === 'note' || row.category === category), [allRows, category]);
  const categories = useMemo(() => Array.from(new Set(allRows.flatMap(row => row.kind === 'note' ? [] : [row.category]))), [allRows]);
  useEffect(() => { if (category !== 'all' && !categories.includes(category)) setCategory('all'); }, [categories, category]);
  const hasRunning = allRows.some(row => row.kind === 'action'
    ? row.status === 'running'
    : row.kind === 'group' && row.actions.some(action => action.status === 'running'));

  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  useEffect(() => {
    if (follow && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [events.length, follow]);

  const handleScroll = () => {
    const element = scroller.current;
    if (!element) return;
    setFollow(element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_BOTTOM);
  };

  let lastGroupIndex = -1;
  rows.forEach((row, index) => { if (row.kind === 'group') lastGroupIndex = index; });

  const elapsedOf = (action: TraceAction) => action.elapsedMs
    ?? (action.status === 'running' && action.startedAt ? Math.max(0, now - Date.parse(action.startedAt)) : undefined);

  const toggle = (id: string, fallback: boolean) => {
    setOpen(previous => ({ ...previous, [id]: !(previous[id] ?? fallback) }));
  };

  const evidenceCount = events.filter(event => event.type === 'evidence').length;
  const failureCount = events.filter(event => event.type === 'tool_error').length;
  const lastError = [...events].reverse().find((event): event is Extract<DiagnosticEvent, { type: 'error' }> => event.type === 'error');

  return <section className="min-w-0 space-y-3">
    <div className="flex items-center justify-between gap-3">
      <div>
        <span className={eyebrow}>{t('ops.trace.eyebrow')}</span>
        <h2 className="mt-0.5 text-sm font-semibold text-slate-800 dark:text-slate-200">{t('ops.trace.title')}</h2>
      </div>
      <span className="flex items-center gap-1.5 rounded-md border border-slate-200 px-2 py-1 font-mono text-[10px] text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
        {running && <Loader2 size={10} className="animate-spin" aria-label={t('ops.trace.title')} />}
        {t('ops.trace.evidence', { count: evidenceCount })}
        {failureCount ? ` · ${t('ops.trace.failures', { count: failureCount })}` : ''}
      </span>
    </div>
    {categories.length > 1 && (
      <div className="flex flex-wrap gap-1">
        {[['all', t('ops.trace.filterAll')], ...categories.map(item => [item, t(`ops.trace.${CATEGORY_KEYS[item]}`)] as const)].map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={category === value}
            onClick={() => setCategory(value as TraceCategory | 'all')}
            className={`rounded-md border px-2 py-0.5 text-[10px] font-medium transition-colors ${
              category === value
                ? 'border-blue-300 bg-blue-50 text-blue-600 dark:border-blue-500/40 dark:bg-blue-500/10 dark:text-blue-400'
                : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-700 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
    )}
    {lastError && (
      <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
        <span className="mt-0.5 shrink-0 rounded-md border border-rose-300/70 px-1.5 py-0.5 font-mono text-[9px] dark:border-rose-500/40">
          {t(`ops.trace.errorCategory.${lastError.category ?? 'unknown'}`)}
        </span>
        <span className="min-w-0 break-words">{lastError.message}</span>
      </div>
    )}
    {!rows.length
      ? <div className={`${card} border-dashed px-4 py-6 text-center text-[11px] text-slate-400 dark:text-slate-500`}>
          {t(`ops.trace.empty${modeVariant(mode)}`)}
        </div>
      : <>
        <div ref={scroller} onScroll={handleScroll} className={`${card} max-h-[min(60vh,560px)] overflow-y-auto`}>
          {rows.map((row, index) => {
            if (row.kind === 'note') return <div className={`${ROW} items-start`} key={row.id}>
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-300 dark:bg-slate-600" />
              <p className="m-0 whitespace-pre-wrap text-[11.5px] leading-relaxed text-slate-500 dark:text-slate-400">{row.text}</p>
            </div>;
            if (row.kind === 'group') {
              const fallback = row.actions.some(action => action.status === 'running') || index === lastGroupIndex;
              return <GroupRow
                key={row.id} group={row} resources={resources}
                isOpen={open[row.id] ?? fallback} onToggle={() => toggle(row.id, fallback)}
                open={open} onToggleItem={toggle} elapsedOf={elapsedOf}
              />;
            }
            return <ActionRow
              key={row.id} action={row} resources={resources} elapsedOf={elapsedOf}
              isOpen={open[row.id] ?? false} onToggle={() => toggle(row.id, false)}
            />;
          })}
        </div>
        {!follow && <button type="button" className="mx-auto mt-1 block rounded-md border border-slate-200 bg-white px-3 py-1 font-mono text-[10px] text-slate-500 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-400 dark:hover:border-blue-500/40 dark:hover:text-blue-400" onClick={() => {
          setFollow(true);
          if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
        }}>{t('ops.trace.jumpLatest')}</button>}
      </>}
  </section>;
}

function StatusIcon({ status }: { status: TraceAction['status'] }) {
  if (status === 'running') return <Loader2 size={11} className="shrink-0 animate-spin text-blue-500 dark:text-blue-400" />;
  if (status === 'done') return <Check size={12} className="shrink-0 text-emerald-500 dark:text-emerald-400" />;
  if (status === 'error') return <X size={12} className="shrink-0 text-rose-500 dark:text-rose-400" />;
  return <Minus size={11} className="shrink-0 text-slate-300 dark:text-slate-600" />;
}

function ActionRow({ action, resources, isOpen, onToggle, elapsedOf }: {
  action: TraceAction;
  resources: Resource[];
  isOpen: boolean;
  onToggle: () => void;
  elapsedOf: (action: TraceAction) => number | undefined;
}) {
  const { t } = useTranslation();
  const meta = operationMeta(action.operation);
  const expandable = action.detail.length > 0;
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
      className={`${ROW} ${expandable ? 'cursor-pointer hover:bg-slate-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-blue-400 dark:hover:bg-obsidian-700/40' : ''}`}
      role={expandable ? 'button' : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? isOpen : undefined}
      onClick={expandable ? onToggle : undefined}
      onKeyDown={expandable ? event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); }
      } : undefined}
    >
      <StatusIcon status={action.status}/>
      <span className={`${BADGE} ${CATEGORY_STYLE[action.category]}`}>{meta.short}</span>
      <span className="shrink-0 whitespace-nowrap text-slate-700 dark:text-slate-300">{action.denied || action.status !== 'error' ? label : t('ops.trace.failedLabel', { label })}</span>
      <span className="max-w-[128px] shrink truncate text-[10px] text-slate-400 dark:text-slate-500">{target}</span>
      {action.argument && <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-slate-400 dark:text-slate-500" title={action.argument}>{oneLine(action.argument)}</code>}
      <span className="ml-auto shrink-0 font-mono text-[9px] text-slate-400 dark:text-slate-500">{elapsed === undefined ? '' : formatDuration(elapsed)}</span>
      <ChevronRight size={12} className={`shrink-0 text-slate-300 transition-transform dark:text-slate-600 ${isOpen ? 'rotate-90' : ''}`} aria-hidden="true" />
    </div>
    {isOpen && <pre className={`m-0 max-h-[260px] overflow-auto whitespace-pre-wrap break-words border-b border-slate-100 bg-slate-50 px-3 py-2.5 font-mono text-[10px] leading-relaxed dark:border-slate-700/40 dark:bg-obsidian-900 ${action.status === 'error' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-600 dark:text-slate-300'}`}>{action.detail}</pre>}
  </>;
}

function GroupRow({ group, resources, isOpen, onToggle, open, onToggleItem, elapsedOf }: {
  group: TraceGroup;
  resources: Resource[];
  isOpen: boolean;
  onToggle: () => void;
  open: Record<string, boolean>;
  onToggleItem: (id: string, fallback: boolean) => void;
  elapsedOf: (action: TraceAction) => number | undefined;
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
      <StatusIcon status={active ? 'running' : 'done'}/>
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
      />)}
    </div>}
  </div>;
}
