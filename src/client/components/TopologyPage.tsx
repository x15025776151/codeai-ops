import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRightLeft, Crosshair, Loader2, RefreshCw, Search, Server, Stethoscope, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_ENVIRONMENT,
  isResourceEnabled,
  normalizeEnvironmentName,
  TOPOLOGY_TIME_PRESETS,
  type Resource,
  type TopologyEdge,
  type TopologyGraph,
  type TopologyNode,
} from '../../shared/contracts.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';
import type { TopologyDirection } from '../topologyLayout.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, btnSecondary, card, cardMuted, eyebrow, input } from '../styles.js';
import { TopologyGraphCanvas } from './TopologyGraphCanvas.js';

function useDarkObserver() {
  const [dark, setDark] = useState(() => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'));
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

export function TopologyPage({ ops, onOpenEnvironments, onDiagnose }: {
  ops: OpsState;
  onOpenEnvironments: () => void;
  onDiagnose: (symptom: string, environment: string) => void;
}) {
  const { t } = useTranslation();
  const dark = useDarkObserver();
  const project = ops.project;

  const skywalkingResources = useMemo(
    () => (project?.resources ?? []).filter(
      (resource): resource is Extract<Resource, { kind: 'skywalking' }> => resource.kind === 'skywalking' && isResourceEnabled(resource),
    ),
    [project],
  );

  const environments = useMemo(
    () => [...new Set(skywalkingResources.map(resource => normalizeEnvironmentName(resource.environment ?? DEFAULT_ENVIRONMENT)))].sort(),
    [skywalkingResources],
  );

  const [environment, setEnvironment] = useState('');
  const [resourceId, setResourceId] = useState('');
  const [timeRangeMinutes, setTimeRangeMinutes] = useState<number>(60);
  const [direction, setDirection] = useState<TopologyDirection>('LR');
  const [search, setSearch] = useState('');
  const [focusNodeId, setFocusNodeId] = useState<string>();
  const [selectedNode, setSelectedNode] = useState<TopologyNode>();
  const [selectedEdge, setSelectedEdge] = useState<TopologyEdge>();
  const [graph, setGraph] = useState<TopologyGraph>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  const activeEnv = environments.includes(environment) ? environment : (environments[0] ?? '');
  const envResources = useMemo(
    () => skywalkingResources.filter(resource => normalizeEnvironmentName(resource.environment ?? DEFAULT_ENVIRONMENT) === activeEnv),
    [skywalkingResources, activeEnv],
  );
  const activeResourceId = envResources.some(resource => resource.id === resourceId) ? resourceId : (envResources[0]?.id ?? '');

  const loadTopology = useCallback(async () => {
    if (!project || !activeResourceId) { setGraph(undefined); setLoadError(''); return; }
    setLoading(true);
    setLoadError('');
    try {
      const params = new URLSearchParams({
        environment: activeEnv,
        resourceId: activeResourceId,
        timeRangeMinutes: String(timeRangeMinutes),
        includeMetrics: 'true',
      });
      const data = await request<TopologyGraph>(`/api/v1/projects/${project.id}/topology?${params.toString()}`);
      setGraph(data);
      setFocusNodeId(undefined);
      setSelectedNode(undefined);
      setSelectedEdge(undefined);
    } catch (reason) {
      setLoadError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, [project, activeEnv, activeResourceId, timeRangeMinutes]);

  useEffect(() => { void loadTopology(); }, [loadTopology]);

  const nodeById = useMemo(() => new Map((graph?.nodes ?? []).map(node => [node.id, node])), [graph]);
  const incoming = useMemo(() => selectedNode ? (graph?.edges ?? []).filter(edge => edge.target === selectedNode.id) : [], [graph, selectedNode]);
  const outgoing = useMemo(() => selectedNode ? (graph?.edges ?? []).filter(edge => edge.source === selectedNode.id) : [], [graph, selectedNode]);

  function startNodeDiagnosis(node: TopologyNode) {
    const metricsHint = node.metrics
      ? `（SLA ${node.metrics.sla?.toFixed(1) ?? '-'}%，平均延迟 ${node.metrics.respTimeMs !== undefined ? `${Math.round(node.metrics.respTimeMs)}ms` : '-'}，CPM ${node.metrics.cpm !== undefined ? Math.round(node.metrics.cpm) : '-'}）`
      : '';
    onDiagnose(t('ops.topology.diagnoseNodePrompt', { name: node.name, metrics: metricsHint }), activeEnv || DEFAULT_ENVIRONMENT);
  }

  function startEdgeDiagnosis(edge: TopologyEdge) {
    const src = nodeById.get(edge.source)?.name ?? edge.source;
    const dst = nodeById.get(edge.target)?.name ?? edge.target;
    onDiagnose(t('ops.topology.diagnoseEdgePrompt', { source: src, target: dst }), activeEnv || DEFAULT_ENVIRONMENT);
  }

  return (
    <div className="flex h-full min-h-[540px] flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className={eyebrow}>{t('ops.topology.eyebrow')}</span>
          <h2 className="mt-0.5 text-lg font-semibold text-slate-800 dark:text-slate-200">{t('ops.topology.title')}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {ops.projects.length > 1 && (
            <select
              aria-label={t('ops.topology.project')}
              className={`${input} h-8 w-auto min-w-[140px] py-1 text-xs`}
              value={project?.id ?? ''}
              onChange={event => ops.setSelected(event.target.value)}
            >
              {ops.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          )}
          {environments.length > 0 && (
            <select
              aria-label={t('ops.topology.environment')}
              className={`${input} h-8 w-auto min-w-[100px] py-1 text-xs`}
              value={activeEnv}
              onChange={event => setEnvironment(event.target.value)}
            >
              {environments.map(group => <option key={group} value={group}>{group}</option>)}
            </select>
          )}
          {envResources.length > 1 && (
            <select
              aria-label={t('ops.topology.source')}
              className={`${input} h-8 w-auto min-w-[130px] py-1 text-xs`}
              value={activeResourceId}
              onChange={event => setResourceId(event.target.value)}
            >
              {envResources.map(res => <option key={res.id} value={res.id}>{res.name}</option>)}
            </select>
          )}
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700/50 dark:bg-obsidian-900">
            {TOPOLOGY_TIME_PRESETS.map(mins => (
              <button
                key={mins}
                type="button"
                onClick={() => setTimeRangeMinutes(mins)}
                className={`rounded-md px-2 py-1 font-mono text-[11px] transition-colors ${
                  timeRangeMinutes === mins
                    ? 'bg-white font-medium text-blue-600 shadow-sm dark:bg-obsidian-700 dark:text-blue-400'
                    : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                {mins < 60 ? `${mins}m` : `${mins / 60}h`}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`${btnSecondary} h-8 px-2.5 text-xs`}
            onClick={() => setDirection(prev => prev === 'LR' ? 'TB' : 'LR')}
            title={t('ops.topology.toggleLayout')}
          >
            <ArrowRightLeft size={12} />
            {direction === 'LR' ? t('ops.topology.layoutLR') : t('ops.topology.layoutTB')}
          </button>
          <div className="relative">
            <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              aria-label={t('ops.topology.searchPlaceholder')}
              className={`${input} h-8 w-44 pl-7 text-xs`}
              placeholder={t('ops.topology.searchPlaceholder')}
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
          </div>
          <button
            type="button"
            disabled={loading || !activeResourceId}
            className={`${btnPrimary} h-8 px-2.5 text-xs`}
            onClick={() => void loadTopology()}
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            {t('ops.topology.refresh')}
          </button>
        </div>
      </div>

      {!skywalkingResources.length ? (
        <div className={`${card} flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center`}>
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400">
            <Server size={22} />
          </div>
          <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-200">{t('ops.topology.noSourceTitle')}</h3>
          <p className="max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.topology.noSourceBody')}</p>
          <button type="button" className={`${btnPrimary} h-9`} onClick={onOpenEnvironments}>
            {t('ops.topology.goEnvironments')}
          </button>
        </div>
      ) : (
        <>
          {loadError && (
            <div role="alert" className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
              <AlertTriangle size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 break-words">{loadError}</span>
            </div>
          )}
          {!!graph?.warnings?.length && (
            <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
              <AlertTriangle size={13} className="shrink-0" />
              <span>{graph.warnings.join(' · ')}</span>
            </div>
          )}

          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
            <div className={`${card} relative min-h-[460px] overflow-hidden`}>
              {focusNodeId && (
                <div className="absolute left-3 top-3 z-10 flex items-center gap-2 rounded-lg border border-blue-200 bg-white/95 px-2.5 py-1 text-[11px] text-blue-700 shadow-sm dark:border-blue-500/40 dark:bg-obsidian-800/95 dark:text-blue-300">
                  <Crosshair size={12} />
                  <span>{t('ops.topology.focusedBanner', { name: nodeById.get(focusNodeId)?.name ?? focusNodeId })}</span>
                  <button type="button" className="rounded p-0.5 hover:bg-blue-50 dark:hover:bg-blue-500/20" onClick={() => setFocusNodeId(undefined)}>
                    <X size={11} />
                  </button>
                </div>
              )}
              {graph && graph.nodes.length > 0 ? (
                <TopologyGraphCanvas
                  graph={graph}
                  direction={direction}
                  focusNodeId={focusNodeId}
                  search={search}
                  selectedNodeId={selectedNode?.id}
                  selectedEdgeId={selectedEdge?.id}
                  dark={dark}
                  onSelectNode={setSelectedNode}
                  onSelectEdge={setSelectedEdge}
                />
              ) : (
                <div className="flex h-full items-center justify-center p-6 text-xs text-slate-400 dark:text-slate-500">
                  {loading ? t('ops.topology.loading') : t('ops.topology.emptyGraph')}
                </div>
              )}
            </div>

            <aside className={`${card} flex min-h-0 flex-col gap-3 overflow-y-auto p-4`}>
              {selectedNode ? (
                <>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className={eyebrow}>{selectedNode.isReal ? t('ops.topology.serviceNode') : t('ops.topology.externalNode')}</span>
                      <h3 className="mt-0.5 break-all text-sm font-semibold text-slate-800 dark:text-slate-100">{selectedNode.name}</h3>
                      <p className="font-mono text-[10px] text-slate-400">{selectedNode.type}</p>
                    </div>
                    <button type="button" className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700/50" onClick={() => setSelectedNode(undefined)}>
                      <X size={13} />
                    </button>
                  </div>

                  {selectedNode.metrics && (
                    <div className="grid grid-cols-3 gap-2">
                      <div className={`${cardMuted} p-2`}>
                        <span className="block text-[10px] text-slate-400">SLA</span>
                        <b className="font-mono text-xs">{selectedNode.metrics.sla !== undefined ? `${selectedNode.metrics.sla.toFixed(2)}%` : '—'}</b>
                      </div>
                      <div className={`${cardMuted} p-2`}>
                        <span className="block text-[10px] text-slate-400">{t('ops.topology.avgLatency')}</span>
                        <b className="font-mono text-xs">{selectedNode.metrics.respTimeMs !== undefined ? `${Math.round(selectedNode.metrics.respTimeMs)}ms` : '—'}</b>
                      </div>
                      <div className={`${cardMuted} p-2`}>
                        <span className="block text-[10px] text-slate-400">CPM</span>
                        <b className="font-mono text-xs">{selectedNode.metrics.cpm !== undefined ? Math.round(selectedNode.metrics.cpm) : '—'}</b>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={`${btnSecondary} h-8 flex-1 text-xs`}
                      onClick={() => setFocusNodeId(prev => prev === selectedNode.id ? undefined : selectedNode.id)}
                    >
                      <Crosshair size={12} />
                      {focusNodeId === selectedNode.id ? t('ops.topology.showAll') : t('ops.topology.focusNeighborhood')}
                    </button>
                    <button
                      type="button"
                      className={`${btnPrimary} h-8 flex-1 text-xs`}
                      onClick={() => startNodeDiagnosis(selectedNode)}
                    >
                      <Stethoscope size={12} />
                      {t('ops.topology.diagnose')}
                    </button>
                  </div>

                  <div>
                    <h4 className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      {t('ops.topology.upstream', { count: incoming.length })}
                    </h4>
                    <div className="mt-1.5 space-y-1">
                      {incoming.length ? incoming.map(edge => {
                        const peer = nodeById.get(edge.source);
                        return (
                          <button
                            key={edge.id}
                            type="button"
                            onClick={() => { if (peer) setSelectedNode(peer); }}
                            className="flex w-full items-center justify-between rounded-lg border border-slate-100 px-2.5 py-1.5 text-left text-[11px] transition-colors hover:border-blue-300 dark:border-slate-700/40 dark:hover:border-blue-500/40"
                          >
                            <span className="truncate font-medium text-slate-700 dark:text-slate-200">{peer?.name ?? edge.source}</span>
                            <span className="ml-2 shrink-0 font-mono text-[10px] text-slate-400">
                              {edge.metrics?.respTimeMs !== undefined ? `${Math.round(edge.metrics.respTimeMs)}ms` : edge.components[0] ?? ''}
                            </span>
                          </button>
                        );
                      }) : <p className="text-[11px] text-slate-400">{t('ops.topology.none')}</p>}
                    </div>
                  </div>

                  <div>
                    <h4 className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      {t('ops.topology.downstream', { count: outgoing.length })}
                    </h4>
                    <div className="mt-1.5 space-y-1">
                      {outgoing.length ? outgoing.map(edge => {
                        const peer = nodeById.get(edge.target);
                        return (
                          <button
                            key={edge.id}
                            type="button"
                            onClick={() => { if (peer) setSelectedNode(peer); }}
                            className="flex w-full items-center justify-between rounded-lg border border-slate-100 px-2.5 py-1.5 text-left text-[11px] transition-colors hover:border-blue-300 dark:border-slate-700/40 dark:hover:border-blue-500/40"
                          >
                            <span className="truncate font-medium text-slate-700 dark:text-slate-200">{peer?.name ?? edge.target}</span>
                            <span className="ml-2 shrink-0 font-mono text-[10px] text-slate-400">
                              {edge.metrics?.respTimeMs !== undefined ? `${Math.round(edge.metrics.respTimeMs)}ms` : edge.components[0] ?? ''}
                            </span>
                          </button>
                        );
                      }) : <p className="text-[11px] text-slate-400">{t('ops.topology.none')}</p>}
                    </div>
                  </div>
                </>
              ) : selectedEdge ? (
                <>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className={eyebrow}>{t('ops.topology.callEdge')}</span>
                      <h3 className="mt-0.5 break-all text-xs font-semibold text-slate-800 dark:text-slate-100">
                        {nodeById.get(selectedEdge.source)?.name ?? selectedEdge.source} → {nodeById.get(selectedEdge.target)?.name ?? selectedEdge.target}
                      </h3>
                      <p className="mt-0.5 font-mono text-[10px] text-slate-400">
                        {selectedEdge.components.join(', ') || 'RPC / HTTP'}
                      </p>
                    </div>
                    <button type="button" className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700/50" onClick={() => setSelectedEdge(undefined)}>
                      <X size={13} />
                    </button>
                  </div>
                  {selectedEdge.metrics && (
                    <div className="grid grid-cols-3 gap-2">
                      <div className={`${cardMuted} p-2`}>
                        <span className="block text-[10px] text-slate-400">SLA</span>
                        <b className="font-mono text-xs">{selectedEdge.metrics.sla !== undefined ? `${selectedEdge.metrics.sla.toFixed(2)}%` : '—'}</b>
                      </div>
                      <div className={`${cardMuted} p-2`}>
                        <span className="block text-[10px] text-slate-400">{t('ops.topology.avgLatency')}</span>
                        <b className="font-mono text-xs">{selectedEdge.metrics.respTimeMs !== undefined ? `${Math.round(selectedEdge.metrics.respTimeMs)}ms` : '—'}</b>
                      </div>
                      <div className={`${cardMuted} p-2`}>
                        <span className="block text-[10px] text-slate-400">CPM</span>
                        <b className="font-mono text-xs">{selectedEdge.metrics.cpm !== undefined ? Math.round(selectedEdge.metrics.cpm) : '—'}</b>
                      </div>
                    </div>
                  )}
                  <button type="button" className={`${btnPrimary} h-8 text-xs`} onClick={() => startEdgeDiagnosis(selectedEdge)}>
                    <Stethoscope size={12} />
                    {t('ops.topology.diagnoseCall')}
                  </button>
                </>
              ) : (
                <div className="space-y-3">
                  <div>
                    <span className={eyebrow}>{t('ops.topology.overviewEyebrow')}</span>
                    <h3 className="mt-0.5 text-sm font-semibold text-slate-800 dark:text-slate-100">{graph?.resourceName ?? '—'}</h3>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className={`${cardMuted} p-2.5`}>
                      <span className="block text-[10px] text-slate-400">{t('ops.topology.nodesCount')}</span>
                      <b className="font-mono text-base text-slate-800 dark:text-slate-100">{graph?.nodes.length ?? 0}</b>
                    </div>
                    <div className={`${cardMuted} p-2.5`}>
                      <span className="block text-[10px] text-slate-400">{t('ops.topology.edgesCount')}</span>
                      <b className="font-mono text-base text-slate-800 dark:text-slate-100">{graph?.edges.length ?? 0}</b>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.topology.inspectorHint')}</p>
                </div>
              )}
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
