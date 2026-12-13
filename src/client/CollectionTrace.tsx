import { useEffect, useRef, useState } from 'react';
import type { DiagnosticEvent, Resource } from '../shared/contracts.js';
import {
  buildTrace, CATEGORY_LABELS, formatDuration, groupTrace, oneLine, operationMeta, resourceName,
  type TraceAction, type TraceGroup,
} from './trace.js';

const NEAR_BOTTOM = 24;

export function CollectionTrace({ events, resources, running, general }: {
  events: DiagnosticEvent[];
  resources: Resource[];
  running: boolean;
  general: boolean;
}) {
  const rows = groupTrace(buildTrace(events, running));
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [follow, setFollow] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const scroller = useRef<HTMLDivElement>(null);
  const hasRunning = rows.some(row => row.kind === 'action'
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

  return <section className="trace">
    <div className="section-title">
      <div><span className="eyebrow">COLLECTION TRACE</span><h2>采集过程</h2></div>
      <span className="count">
        {running && <span className="spinner trace-live-spinner" aria-label="采集中"/>}
        {evidenceCount} 项证据{failureCount ? ` · ${failureCount} 项采集失败` : ''}
      </span>
    </div>
    {!rows.length
      ? <div className="empty-trace">{general ? '分析' : '诊断'}开始后，采集到的证据会显示在这里。</div>
      : <>
        <div className="trace-scroll" ref={scroller} onScroll={handleScroll}>
          {rows.map((row, index) => {
            if (row.kind === 'note') return <div className="trace-note" key={row.id}><span className="trace-dot"/><p>{row.text}</p></div>;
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
        {!follow && <button type="button" className="trace-jump" onClick={() => {
          setFollow(true);
          if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
        }}>↓ 回到最新</button>}
      </>}
  </section>;
}

function StatusIcon({ status }: { status: TraceAction['status'] }) {
  if (status === 'running') return <span className="spinner trace-status-spinner"/>;
  if (status === 'done') return <span className="trace-status">✓</span>;
  if (status === 'error') return <span className="trace-status error">×</span>;
  return <span className="trace-status muted">—</span>;
}

function ActionRow({ action, resources, isOpen, onToggle, elapsedOf }: {
  action: TraceAction;
  resources: Resource[];
  isOpen: boolean;
  onToggle: () => void;
  elapsedOf: (action: TraceAction) => number | undefined;
}) {
  const meta = operationMeta(action.operation);
  const expandable = action.detail.length > 0;
  const elapsed = elapsedOf(action);
  return <>
    <div
      className={`trace-row${expandable ? ' expandable' : ''}`}
      role={expandable ? 'button' : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? isOpen : undefined}
      onClick={expandable ? onToggle : undefined}
      onKeyDown={expandable ? event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); }
      } : undefined}
    >
      <StatusIcon status={action.status}/>
      <span className={`trace-badge ${action.category}`}>{meta.short}</span>
      <span className="trace-label">{action.status === 'error' ? `${meta.label}失败` : meta.label}</span>
      <span className="trace-target">{resourceName(resources, action.resourceId)}</span>
      {action.argument && <code className="trace-arg" title={action.argument}>{oneLine(action.argument)}</code>}
      <span className="trace-sub">{elapsed === undefined ? '' : formatDuration(elapsed)}</span>
      <span className={`trace-arrow${isOpen ? ' open' : ''}`} aria-hidden="true">›</span>
    </div>
    {isOpen && <pre className={`trace-detail${action.status === 'error' ? ' error' : ''}`}>{action.detail}</pre>}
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
  const failed = group.actions.filter(action => action.status === 'error').length;
  const active = group.actions.some(action => action.status === 'running');
  const total = group.actions.reduce((sum, action) => sum + (elapsedOf(action) ?? 0), 0);
  return <div className="trace-group">
    <div
      className="trace-row trace-group-head" role="button" tabIndex={0} aria-expanded={isOpen}
      onClick={onToggle}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); } }}
    >
      <StatusIcon status={active ? 'running' : failed ? 'error' : 'done'}/>
      <span className={`trace-badge ${group.category}`}>{CATEGORY_LABELS[group.category]}</span>
      <span className="trace-label">{group.actions.length} 步采集</span>
      {failed > 0 && <span className="trace-fail">{failed} 失败</span>}
      <span className="trace-sub">{formatDuration(total)}</span>
      <span className={`trace-arrow${isOpen ? ' open' : ''}`} aria-hidden="true">›</span>
    </div>
    {isOpen && <div className="trace-group-body">
      {group.actions.map(action => <ActionRow
        key={action.id} action={action} resources={resources} elapsedOf={elapsedOf}
        isOpen={open[action.id] ?? false} onToggle={() => onToggleItem(action.id, false)}
      />)}
    </div>}
  </div>;
}
