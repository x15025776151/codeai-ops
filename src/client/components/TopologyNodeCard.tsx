import { Handle, Position, type NodeProps } from '@xyflow/react';
import { Database, Globe, Layers, Server } from 'lucide-react';
import type { TopologyHealth, TopologyNodeData } from '../topologyLayout.js';

const RING_STYLE: Record<TopologyHealth, string> = {
  healthy: 'border-emerald-300 dark:border-emerald-500/50',
  degraded: 'border-amber-300 dark:border-amber-500/60',
  error: 'border-rose-400 dark:border-rose-500/70',
  external: 'border-slate-300 border-dashed dark:border-slate-600',
  unknown: 'border-slate-200 dark:border-slate-700',
};

const DOT_STYLE: Record<TopologyHealth, string> = {
  healthy: 'bg-emerald-500',
  degraded: 'bg-amber-500',
  error: 'bg-rose-500',
  external: 'bg-slate-400',
  unknown: 'bg-slate-300 dark:bg-slate-600',
};

function nodeIcon(type: string, isReal: boolean) {
  const lower = type.toLowerCase();
  if (/mysql|postgres|oracle|mongo|redis|sql|db|clickhouse/.test(lower)) return <Database size={13} />;
  if (/kafka|rabbit|rocket|mq|pulsar/.test(lower)) return <Layers size={13} />;
  if (!isReal) return <Globe size={13} />;
  return <Server size={13} />;
}

export function TopologyNodeCard({ data, selected }: NodeProps) {
  const { node, health, direction, focused, dimmed } = data as TopologyNodeData;
  const targetPos = direction === 'LR' ? Position.Left : Position.Top;
  const sourcePos = direction === 'LR' ? Position.Right : Position.Bottom;
  const metrics = node.metrics;

  return (
    <div
      className={`w-[228px] rounded-xl border bg-white px-3 py-2 shadow-sm transition-all dark:bg-obsidian-800 dark:shadow-none ${RING_STYLE[health]} ${
        selected || focused ? 'ring-2 ring-blue-500/70' : ''
      } ${dimmed ? 'opacity-35' : 'opacity-100'}`}
    >
      <Handle type="target" position={targetPos} className="!h-2 !w-2 !border-0 !bg-slate-400 dark:!bg-slate-500" />
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600 dark:bg-obsidian-700 dark:text-slate-300">
          {nodeIcon(node.type, node.isReal)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={`h-2 w-2 shrink-0 rounded-full ${DOT_STYLE[health]}`} />
            <b className="truncate text-xs font-semibold text-slate-800 dark:text-slate-100" title={node.name}>
              {node.name}
            </b>
          </div>
          <span className="block truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">
            {node.type}{!node.isReal ? ' · external' : ''}
          </span>
        </div>
      </div>
      <div className="mt-2 flex items-center gap-1.5 border-t border-slate-100 pt-1.5 font-mono text-[10px] text-slate-500 dark:border-slate-700/40 dark:text-slate-400">
        {metrics ? (
          <>
            {metrics.sla !== undefined && (
              <span className={metrics.sla < 95 ? 'font-semibold text-rose-600 dark:text-rose-400' : metrics.sla < 99 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}>
                SLA {metrics.sla.toFixed(1)}%
              </span>
            )}
            {metrics.respTimeMs !== undefined && <span>· {Math.round(metrics.respTimeMs)}ms</span>}
            {metrics.cpm !== undefined && <span className="ml-auto">{Math.round(metrics.cpm)} cpm</span>}
          </>
        ) : (
          <span className="text-slate-400 dark:text-slate-500">{node.isReal ? '—' : 'external peer'}</span>
        )}
      </div>
      <Handle type="source" position={sourcePos} className="!h-2 !w-2 !border-0 !bg-slate-400 dark:!bg-slate-500" />
    </div>
  );
}
