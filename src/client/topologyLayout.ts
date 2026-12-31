import { graphlib, layout } from '@dagrejs/dagre';
import type { TopologyEdge, TopologyGraph, TopologyMetrics, TopologyNode } from '../shared/contracts.js';

export type TopologyDirection = 'LR' | 'TB';
export type TopologyHealth = 'healthy' | 'degraded' | 'error' | 'external' | 'unknown';

export const NODE_WIDTH = 228;
export const NODE_HEIGHT = 86;

export type TopologyNodeData = {
  node: TopologyNode;
  health: TopologyHealth;
  direction: TopologyDirection;
  focused: boolean;
  dimmed: boolean;
};

export type PositionedTopologyNode = {
  id: string;
  type: 'serviceNode';
  position: { x: number; y: number };
  data: TopologyNodeData;
};

export type StyledTopologyEdge = {
  id: string;
  source: string;
  target: string;
  label?: string;
  animated: boolean;
  health: Exclude<TopologyHealth, 'external'>;
  dimmed: boolean;
  edge: TopologyEdge;
};

export function nodeHealthStatus(node: TopologyNode): TopologyHealth {
  if (!node.isReal) return 'external';
  return metricsHealthStatus(node.metrics);
}

export function metricsHealthStatus(metrics: TopologyMetrics | undefined): Exclude<TopologyHealth, 'external'> {
  if (!metrics) return 'unknown';
  if (metrics.sla !== undefined && metrics.sla < 95) return 'error';
  if (metrics.respTimeMs !== undefined && metrics.respTimeMs >= 2000) return 'error';
  if (metrics.sla !== undefined && metrics.sla < 99) return 'degraded';
  if (metrics.respTimeMs !== undefined && metrics.respTimeMs >= 500) return 'degraded';
  if (metrics.sla !== undefined || metrics.respTimeMs !== undefined || metrics.cpm !== undefined) return 'healthy';
  return 'unknown';
}

export function filterTopologyNeighborhood(
  graph: Pick<TopologyGraph, 'nodes' | 'edges'>,
  focusNodeId: string,
  hops = 1,
): { nodes: TopologyNode[]; edges: TopologyEdge[] } {
  const included = new Set<string>([focusNodeId]);
  for (let step = 0; step < Math.max(1, hops); step++) {
    const frontier = [...included];
    for (const edge of graph.edges) {
      if (frontier.includes(edge.source)) included.add(edge.target);
      if (frontier.includes(edge.target)) included.add(edge.source);
    }
  }
  return {
    nodes: graph.nodes.filter(node => included.has(node.id)),
    edges: graph.edges.filter(edge => included.has(edge.source) && included.has(edge.target)),
  };
}

export function formatEdgeLabel(edge: TopologyEdge): string | undefined {
  const parts: string[] = [];
  if (edge.components.length) parts.push(edge.components[0]);
  if (edge.metrics?.respTimeMs !== undefined) parts.push(`${Math.round(edge.metrics.respTimeMs)}ms`);
  else if (edge.metrics?.cpm !== undefined) parts.push(`${Math.round(edge.metrics.cpm)} cpm`);
  return parts.length ? parts.join(' · ') : undefined;
}

/** 使用 Dagre 计算服务拓扑坐标，并结合搜索词与聚焦节点输出节点/边视觉属性。 */
export function layoutTopologyGraph(
  graph: Pick<TopologyGraph, 'nodes' | 'edges'>,
  options: { direction: TopologyDirection; focusNodeId?: string; search?: string },
): { nodes: PositionedTopologyNode[]; edges: StyledTopologyEdge[] } {
  const active = options.focusNodeId
    ? filterTopologyNeighborhood(graph, options.focusNodeId, 1)
    : { nodes: graph.nodes, edges: graph.edges };

  const g = new graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: options.direction,
    nodesep: options.direction === 'LR' ? 44 : 56,
    ranksep: options.direction === 'LR' ? 96 : 72,
    marginx: 24,
    marginy: 24,
  });

  for (const node of active.nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of active.edges) {
    g.setEdge(edge.source, edge.target);
  }
  if (active.nodes.length) layout(g);

  const query = options.search?.trim().toLowerCase() ?? '';
  const matchedNodeIds = new Set<string>();
  if (query) {
    for (const node of active.nodes) {
      if (node.name.toLowerCase().includes(query) || node.type.toLowerCase().includes(query)) {
        matchedNodeIds.add(node.id);
      }
    }
  }

  const nodes: PositionedTopologyNode[] = active.nodes.map(node => {
    const pos = g.node(node.id) as { x?: number; y?: number } | undefined;
    const x = Math.round((pos?.x ?? NODE_WIDTH / 2) - NODE_WIDTH / 2);
    const y = Math.round((pos?.y ?? NODE_HEIGHT / 2) - NODE_HEIGHT / 2);
    return {
      id: node.id,
      type: 'serviceNode',
      position: { x, y },
      data: {
        node,
        health: nodeHealthStatus(node),
        direction: options.direction,
        focused: options.focusNodeId === node.id,
        dimmed: query.length > 0 && !matchedNodeIds.has(node.id),
      },
    };
  });

  const edges: StyledTopologyEdge[] = active.edges.map(edge => {
    const health = metricsHealthStatus(edge.metrics);
    const dimmed = query.length > 0 && !matchedNodeIds.has(edge.source) && !matchedNodeIds.has(edge.target);
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: formatEdgeLabel(edge),
      animated: health === 'error' || health === 'degraded',
      health,
      dimmed,
      edge,
    };
  });

  return { nodes, edges };
}
