import { useEffect, useMemo } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { TopologyEdge, TopologyGraph, TopologyNode } from '../../shared/contracts.js';
import { layoutTopologyGraph, type TopologyDirection } from '../topologyLayout.js';
import { TopologyNodeCard } from './TopologyNodeCard.js';

const NODE_TYPES = { serviceNode: TopologyNodeCard };

const EDGE_COLOR = {
  error: '#f43f5e',
  degraded: '#f59e0b',
  healthy: '#3b82f6',
  unknown: '#94a3b8',
} as const;

type CanvasProps = {
  graph: TopologyGraph;
  direction: TopologyDirection;
  focusNodeId?: string;
  search: string;
  selectedNodeId?: string;
  selectedEdgeId?: string;
  dark: boolean;
  onSelectNode: (node: TopologyNode | undefined) => void;
  onSelectEdge: (edge: TopologyEdge | undefined) => void;
};

function CanvasInner({
  graph, direction, focusNodeId, search, selectedNodeId, selectedEdgeId, dark, onSelectNode, onSelectEdge,
}: CanvasProps) {
  const { fitView } = useReactFlow();
  const laidOut = useMemo(
    () => layoutTopologyGraph(graph, { direction, focusNodeId, search }),
    [graph, direction, focusNodeId, search],
  );

  const flowNodes: Node[] = useMemo(() => laidOut.nodes.map(item => ({
    id: item.id,
    type: item.type,
    position: item.position,
    data: item.data,
    selected: item.id === selectedNodeId,
  })), [laidOut.nodes, selectedNodeId]);

  const flowEdges: Edge[] = useMemo(() => laidOut.edges.map(item => {
    const color = EDGE_COLOR[item.health];
    const selected = item.id === selectedEdgeId;
    return {
      id: item.id,
      source: item.source,
      target: item.target,
      label: item.label,
      animated: item.animated,
      selected,
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      style: {
        stroke: color,
        strokeWidth: selected ? 2.6 : item.health === 'error' ? 2.2 : 1.5,
        opacity: item.dimmed ? 0.25 : 0.9,
      },
      labelStyle: {
        fill: dark ? '#cbd5e1' : '#334155',
        fontSize: 10,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      },
      labelBgStyle: {
        fill: dark ? '#1e1f22' : '#ffffff',
        fillOpacity: 0.9,
      },
      labelBgPadding: [4, 2] as [number, number],
      labelBgBorderRadius: 4,
    };
  }), [laidOut.edges, selectedEdgeId, dark]);

  const layoutKey = `${graph.fetchedAt}:${direction}:${focusNodeId ?? ''}:${laidOut.nodes.length}`;
  useEffect(() => {
    const timer = requestAnimationFrame(() => {
      void fitView({ padding: 0.18, duration: 240 });
    });
    return () => cancelAnimationFrame(timer);
  }, [layoutKey, fitView]);

  return (
    <ReactFlow
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={NODE_TYPES}
      className={dark ? 'dark' : undefined}
      fitView
      minZoom={0.2}
      maxZoom={1.8}
      nodesDraggable
      nodesConnectable={false}
      elementsSelectable
      onNodeClick={(_event, node) => {
        onSelectEdge(undefined);
        onSelectNode(graph.nodes.find(entry => entry.id === node.id));
      }}
      onEdgeClick={(_event, edge) => {
        onSelectNode(undefined);
        onSelectEdge(graph.edges.find(entry => entry.id === edge.id));
      }}
      onPaneClick={() => { onSelectNode(undefined); onSelectEdge(undefined); }}
      proOptions={{ hideAttribution: true }}
    >
      <Background gap={18} size={1} color={dark ? '#334155' : '#cbd5e1'} />
      <Controls showInteractive={false} />
      <MiniMap
        pannable
        zoomable
        nodeColor={node => {
          const health = (node.data as { health?: string } | undefined)?.health;
          if (health === 'error') return '#f43f5e';
          if (health === 'degraded') return '#f59e0b';
          if (health === 'healthy') return '#10b981';
          return '#94a3b8';
        }}
      />
    </ReactFlow>
  );
}

export function TopologyGraphCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
