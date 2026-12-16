import { excerpt } from './redaction.js';

export type LogLevel = 'info' | 'warn' | 'error';

/** 结构化日志：一行一个 JSON，写 stderr；字符串字段统一脱敏并截断。 */
export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}) {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) safe[key] = typeof value === 'string' ? excerpt(value, 1000) : value;
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level, event, ...safe })}\n`);
}
