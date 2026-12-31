import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TopologyEdge, TopologyNode } from '../shared/contracts.js';
import { filterTopologyNeighborhood, layoutTopologyGraph, nodeHealthStatus } from './topologyLayout.js';

const nodes: TopologyNode[] = [
  { id: 'gw', name: 'api-gateway', type: 'Tomcat', isReal: true, metrics: { cpm: 1200, respTimeMs: 40, sla: 99.9 } },
  { id: 'order', name: 'order-service', type: 'SpringMVC', isReal: true, metrics: { cpm: 800, respTimeMs: 2400, sla: 92.5 } },
  { id: 'db', name: 'orders-mysql', type: 'Mysql', isReal: false },
  { id: 'analytics', name: 'analytics-worker', type: 'Python', isReal: true, metrics: { cpm: 50, respTimeMs: 650, sla: 98.4 } },
];

const edges: TopologyEdge[] = [
  { id: 'e1', source: 'gw', target: 'order', components: ['HTTP'], detectPoints: ['CLIENT', 'SERVER'], metrics: { cpm: 800, respTimeMs: 2200, sla: 92.5 } },
  { id: 'e2', source: 'order', target: 'db', components: ['Mysql'], detectPoints: ['CLIENT'], metrics: { cpm: 1600, respTimeMs: 18, sla: 100 } },
];

test('nodeHealthStatus classifies external, error, degraded and healthy nodes', () => {
  assert.equal(nodeHealthStatus(nodes[0]), 'healthy');
  assert.equal(nodeHealthStatus(nodes[1]), 'error');
  assert.equal(nodeHealthStatus(nodes[2]), 'external');
  assert.equal(nodeHealthStatus(nodes[3]), 'degraded');
});

test('filterTopologyNeighborhood keeps focus node and 1-hop neighbors', () => {
  const sub = filterTopologyNeighborhood({ nodes, edges }, 'order', 1);
  assert.deepEqual(sub.nodes.map(n => n.id).sort(), ['db', 'gw', 'order']);
  assert.equal(sub.edges.length, 2);
});

test('layoutTopologyGraph assigns distinct Dagre coordinates and highlights anomalies', () => {
  const laidOut = layoutTopologyGraph({ nodes, edges }, { direction: 'LR', search: 'order' });
  assert.equal(laidOut.nodes.length, 4);
  const gw = laidOut.nodes.find(n => n.id === 'gw')!;
  const order = laidOut.nodes.find(n => n.id === 'order')!;
  const db = laidOut.nodes.find(n => n.id === 'db')!;
  assert.ok(gw.position.x < order.position.x && order.position.x < db.position.x, 'LR layout flows left to right');
  assert.equal(gw.data.dimmed, true);
  assert.equal(order.data.dimmed, false);
  const e1 = laidOut.edges.find(e => e.id === 'e1')!;
  assert.equal(e1.animated, true);
  assert.equal(e1.health, 'error');
  assert.equal(e1.label, 'HTTP · 2200ms');
});
