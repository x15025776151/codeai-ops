import type express from 'express';
import type { DiagnosticEvent, Run } from '../shared/contracts.js';
import { appendEvent } from './diagnosis.js';

export type EventFields = Parameters<typeof appendEvent>[1];

/** SSE 帧格式：与前端消费端约定一致（id / event / data）。 */
export function sseFrame(event: DiagnosticEvent) {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(leanEvent(event))}\n\n`;
}

/** SSE 出口剔除证据里的完整结果表：前端只渲染 excerpt，table 可达 256KB 且 analyze / evidence_read 走 run.events 而非 SSE。重放路径（routes/runs.ts）同样经过这里。 */
export function leanEvent(event: DiagnosticEvent): DiagnosticEvent {
  if (event.type !== 'evidence' || !event.evidence.table) return event;
  const { table: _table, ...evidence } = event.evidence;
  return { ...event, evidence };
}

/** 诊断事件发布与 SSE 订阅管理。 */
export class RunEventBus {
  private readonly subscribers = new Map<string, Set<express.Response>>();

  publish(run: Run, fields: EventFields) {
    const event = appendEvent(run, fields);
    this.broadcast(run, event);
    return event;
  }

  broadcast(run: Run, event: DiagnosticEvent) {
    const clients = this.subscribers.get(run.id);
    if (!clients) return;
    const frame = sseFrame(event);
    for (const client of [...clients]) {
      if (client.writableEnded || client.destroyed) { this.remove(run.id, client); continue; }
      try { client.write(frame); } catch { this.remove(run.id, client); }
    }
  }

  add(runId: string, client: express.Response) {
    const clients = this.subscribers.get(runId) ?? new Set<express.Response>();
    clients.add(client);
    this.subscribers.set(runId, clients);
    return clients;
  }

  remove(runId: string, client: express.Response) {
    const clients = this.subscribers.get(runId);
    if (!clients) return;
    clients.delete(client);
    if (!clients.size) this.subscribers.delete(runId);
  }

  close(run: Run) {
    for (const client of this.subscribers.get(run.id) ?? []) {
      if (!client.writableEnded && !client.destroyed) {
        try { client.end(); } catch { /* ignore */ }
      }
    }
    this.subscribers.delete(run.id);
  }
}
