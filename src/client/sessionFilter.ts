import type { RunMode, RunSummary } from '../shared/contracts.js';

export type SessionModeFilter = 'all' | RunMode;
export type SessionStatusFilter = 'all' | 'running' | 'completed' | 'failed';

export interface SessionFilterCriteria {
  query: string;
  mode: SessionModeFilter;
  status: SessionStatusFilter;
}

/** 按关键字（现象/资源组）、会话模式与状态筛选会话列表；cancelled 归入 failed 视图便于排障重试。 */
export function filterSessions(sessions: RunSummary[], criteria: SessionFilterCriteria): RunSummary[] {
  const q = criteria.query.trim().toLowerCase();
  return sessions.filter(item => {
    if (criteria.mode !== 'all' && (item.mode ?? 'incident') !== criteria.mode) return false;
    if (criteria.status === 'running' && item.status !== 'running') return false;
    if (criteria.status === 'completed' && item.status !== 'completed') return false;
    if (criteria.status === 'failed' && item.status !== 'failed' && item.status !== 'cancelled') return false;
    if (q) {
      const haystack = `${item.symptom}\n${item.environment ?? 'default'}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

export function paginateSessions(sessions: RunSummary[], page: number, pageSize: number) {
  const pageCount = Math.max(1, Math.ceil(sessions.length / pageSize));
  const currentPage = Math.min(Math.max(1, page), pageCount);
  const items = sessions.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  return { items, currentPage, pageCount };
}
