import type express from 'express';
import type { DiagnosticEvent, Run } from '../shared/contracts.js';
import { appendEvent } from './diagnosis.js';

export type EventFields = Parameters<typeof appendEvent>[1];

/** SSE 帧格式：与前端消费端约定一致（id / event / data）。 */
export function sseFrame(event: DiagnosticEvent) {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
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
    for (const client of this.subscribers.get(run.id) ?? []) client.write(sseFrame(event));
  }

  add(runId: string, client: express.Response) {
    const clients = this.subscribers.get(runId) ?? new Set<express.Response>();
    clients.add(client);
    this.subscribers.set(runId, clients);
    return clients;
  }

  remove(runId: string, client: express.Response) {
    this.subscribers.get(runId)?.delete(client);
  }

  close(run: Run) {
    for (const client of this.subscribers.get(run.id) ?? []) client.end();
    this.subscribers.delete(run.id);
  }
}
