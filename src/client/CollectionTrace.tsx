import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { DiagnosticEvent, Resource, RunMode } from '../shared/contracts.js';
import { modeVariant } from './modeCopy.js';
import {
  buildTrace, filterTraceRows, findTraceTargetByEvidence, groupTrace,
  type TraceAction, type TraceCategory,
} from './trace.js';
import { ActionRow, CATEGORY_KEYS, GroupRow, ROW } from './components/TraceRows.js';
import { card, eyebrow } from './styles.js';

const NEAR_BOTTOM = 24;

export function CollectionTrace({ events, resources, running, mode, locateRequest }: {
  events: DiagnosticEvent[];
  resources: Resource[];
  running: boolean;
  mode: RunMode;
  locateRequest?: { evidenceId: string; nonce: number };
}) {
  const { t } = useTranslation();
  const allRows = useMemo(() => groupTrace(buildTrace(events, running)), [events, running]);
  const [category, setCategory] = useState<TraceCategory | 'all'>('all');
  const [onlyFailures, setOnlyFailures] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [highlightedActionId, setHighlightedActionId] = useState<string>();
  const [follow, setFollow] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const scroller = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => filterTraceRows(allRows, { category, onlyFailures }), [allRows, category, onlyFailures]);
  const categories = useMemo(
    () => Array.from(new Set(allRows.flatMap(row => row.kind === 'action' || row.kind === 'group' ? [row.category] : []))),
    [allRows],
  );
  useEffect(() => { if (category !== 'all' && !categories.includes(category)) setCategory('all'); }, [categories, category]);

  const evidenceCount = events.filter(event => event.type === 'evidence').length;
  const failureCount = events.filter(event => event.type === 'tool_error' || event.type === 'permission_denied').length;
  useEffect(() => { if (onlyFailures && failureCount === 0) setOnlyFailures(false); }, [onlyFailures, failureCount]);

  useEffect(() => {
    if (!locateRequest) return;
    const target = findTraceTargetByEvidence(allRows, locateRequest.evidenceId);
    if (!target) return;
    setCategory('all');
    setOnlyFailures(false);
    setFollow(false);
    setOpen(previous => ({
      ...previous,
      ...(target.groupId ? { [target.groupId]: true } : {}),
      [target.actionId]: true,
    }));
    setHighlightedActionId(target.actionId);
    const timer = setTimeout(() => setHighlightedActionId(current => current === target.actionId ? undefined : current), 2600);
    return () => clearTimeout(timer);
  }, [locateRequest, allRows]);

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
    {(categories.length > 1 || failureCount > 0) && (
      <div className="flex flex-wrap items-center gap-1">
        {categories.length > 1 && [['all', t('ops.trace.filterAll')], ...categories.map(item => [item, t(`ops.trace.${CATEGORY_KEYS[item]}`)] as const)].map(([value, label]) => (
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
        {failureCount > 0 && (
          <button
            type="button"
            aria-pressed={onlyFailures}
            onClick={() => setOnlyFailures(current => !current)}
            className={`rounded-md border px-2 py-0.5 text-[10px] font-medium transition-colors ${
              onlyFailures
                ? 'border-rose-300 bg-rose-50 text-rose-600 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-400'
                : 'border-slate-200 bg-white text-slate-500 hover:border-rose-300 hover:text-rose-600 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-slate-400 dark:hover:border-rose-500/40 dark:hover:text-rose-400'
            }`}
          >
            {t('ops.trace.onlyFailures', { count: failureCount })}
          </button>
        )}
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
            if (row.kind === 'turn') {
              return (
                <div key={row.id} className="flex items-center gap-2 border-b border-slate-100 bg-slate-50/80 px-3 py-1.5 text-[10px] font-medium text-slate-400 dark:border-slate-700/40 dark:bg-obsidian-900/70 dark:text-slate-500">
                  <span className="h-px flex-1 bg-slate-200 dark:bg-slate-700/60" />
                  <span>{t('ops.trace.turnDivider', { round: row.round })}</span>
                  <span className="h-px flex-1 bg-slate-200 dark:bg-slate-700/60" />
                </div>
              );
            }
            if (row.kind === 'note') {
              const text = row.retry ? t('ops.trace.modelRetry', row.retry) : row.text;
              return <div className={`${ROW} items-start`} key={row.id}>
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-300 dark:bg-slate-600" />
                <p className="m-0 whitespace-pre-wrap text-[11.5px] leading-relaxed text-slate-500 dark:text-slate-400">{text}</p>
              </div>;
            }
            if (row.kind === 'group') {
              const fallback = row.actions.some(action => action.status === 'running') || index === lastGroupIndex;
              return <GroupRow
                key={row.id} group={row} resources={resources}
                isOpen={open[row.id] ?? fallback} onToggle={() => toggle(row.id, fallback)}
                open={open} onToggleItem={toggle} elapsedOf={elapsedOf}
                highlightedActionId={highlightedActionId}
              />;
            }
            return <ActionRow
              key={row.id} action={row} resources={resources} elapsedOf={elapsedOf}
              isOpen={open[row.id] ?? false} onToggle={() => toggle(row.id, false)}
              highlighted={highlightedActionId === row.id}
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
