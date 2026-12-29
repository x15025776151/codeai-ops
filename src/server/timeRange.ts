import type { ToolInput } from '../shared/contracts.js';

const MAX_SPAN_MINUTES = 10_080;
const EXPLICIT_TIMEZONE = /([zZ]|[+-]\d{2}:\d{2})$/;

/**
 * 观测类采集器共用的时间窗口解析：
 * 相对（offsetMinutes + timeRangeMinutes）与绝对（from + to）互斥；
 * 绝对时间必须带显式时区，跨度上限 7 天。
 */
export function resolveTimeRange(input: ToolInput, label: string): { from: number; to: number; mode: 'relative' | 'absolute' } {
  const absolute = input.from !== undefined || input.to !== undefined;
  const relative = input.offsetMinutes !== undefined || input.timeRangeMinutes !== undefined;
  if (absolute && relative) throw new Error(`${label}的时间范围不能同时使用 from/to 与 offsetMinutes/timeRangeMinutes`);
  if (absolute) {
    if (input.from === undefined || input.to === undefined) throw new Error(`${label}使用绝对时间时必须同时提供 from 与 to`);
    if (!EXPLICIT_TIMEZONE.test(input.from) || !EXPLICIT_TIMEZONE.test(input.to)) {
      throw new Error('from 与 to 必须带显式时区（例如 2026-12-25T10:00:00Z 或 2026-12-25T18:00:00+08:00）');
    }
    const from = Date.parse(input.from);
    const to = Date.parse(input.to);
    if (Number.isNaN(from) || Number.isNaN(to)) throw new Error('from 或 to 不是合法的 ISO-8601 时间');
    if (to <= from) throw new Error('to 必须晚于 from');
    if (from > Date.now()) throw new Error('from 不能晚于当前时间');
    if (to - from > MAX_SPAN_MINUTES * 60_000) throw new Error(`时间跨度超过 ${MAX_SPAN_MINUTES} 分钟（7 天）上限`);
    return { from, to, mode: 'absolute' };
  }
  const to = Date.now() - (input.offsetMinutes ?? 0) * 60_000;
  return { from: to - (input.timeRangeMinutes ?? 60) * 60_000, to, mode: 'relative' };
}
