import type { DiagnosticEvent, UsageTotals } from './contracts.js';

/** 会话级用量汇总：逐条累加所有 usage 快照，供列表与侧栏展示。 */
export function sumUsage(events: DiagnosticEvent[]): UsageTotals {
  const totals: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const event of events) {
    if (event.type !== 'usage') continue;
    totals.inputTokens += event.usage.inputTokens;
    totals.outputTokens += event.usage.outputTokens;
    totals.cacheReadTokens += event.usage.cacheReadTokens ?? 0;
    totals.cacheWriteTokens += event.usage.cacheWriteTokens ?? 0;
  }
  return totals;
}
