import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TOOL_OPERATIONS, type DiagnosticEvent } from '../shared/contracts.js';
import { buildTrace, groupTrace, currentTruncation, formatDuration, contextUsage, formatTokens, operationMeta, filterTraceRows, findTraceTargetByEvidence } from './trace.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

test('tool_start + evidence collapses into one completed row with elapsed time', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'tool_start', callId: 'c1', operation: 'sql_query', argument: 'SELECT 1' },
    { seq: 2, at: at(2), type: 'evidence', callId: 'c1', evidence: { id: 'e1', at: at(2), operation: 'sql_query', excerpt: '1 row' } },
  ];
  const items = buildTrace(events);
  assert.equal(items.length, 1);
  const action = items[0];
  assert.ok(action.kind === 'action');
  assert.equal(action.status, 'done');
  assert.equal(action.elapsedMs, 2000);
  assert.equal(action.argument, 'SELECT 1');
  assert.equal(action.detail, '1 row');
});

test('tool_error updates the running row in place and keeps the failure detail', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'tool_start', callId: 'c1', operation: 'log_tail', resourceId: 'r1' },
    { seq: 2, at: at(1), type: 'tool_error', callId: 'c1', operation: 'log_tail', resourceId: 'r1', message: 'path not allowed' },
  ];
  const items = buildTrace(events);
  assert.equal(items.length, 1);
  const action = items[0];
  assert.ok(action.kind === 'action');
  assert.equal(action.status, 'error');
  assert.equal(action.detail, 'path not allowed');
});

test('legacy evidence without callId degrades to completed rows', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'evidence', evidence: { id: 'e1', at: at(0), operation: 'database_status', excerpt: 'Threads=1' } },
    { seq: 2, at: at(0), type: 'tool_error', operation: 'unknown', message: 'Invalid tool input' },
  ];
  const items = buildTrace(events);
  assert.equal(items.length, 2);
  assert.ok(items[0].kind === 'action' && items[0].status === 'done');
  assert.ok(items[1].kind === 'action' && items[1].status === 'error' && items[1].category === 'other');
});

test('running rows become interrupted when the run is no longer live', () => {
  const events: DiagnosticEvent[] = [{ seq: 1, at: at(0), type: 'tool_start', callId: 'c1', operation: 'runtime_read' }];
  const action = buildTrace(events, false)[0];
  assert.ok(action.kind === 'action' && action.status === 'interrupted');
});

test('three or more consecutive same-category actions group, notes break the group', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'tool_start', callId: 'a', operation: 'repo_search' },
    { seq: 2, at: at(1), type: 'tool_start', callId: 'b', operation: 'repo_search' },
    { seq: 3, at: at(2), type: 'tool_start', callId: 'c', operation: 'repo_read' },
    { seq: 4, at: at(3), type: 'text', text: '继续检查数据库' },
    { seq: 5, at: at(4), type: 'tool_start', callId: 'd', operation: 'sql_query' },
  ];
  const rows = groupTrace(buildTrace(events));
  assert.deepEqual(rows.map(row => row.kind), ['group', 'note', 'action']);
  const group = rows[0];
  assert.ok(group.kind === 'group' && group.category === 'repo' && group.actions.length === 3);
});

test('permission_denied becomes a denied error row with the requested operation', () => {
  const events: DiagnosticEvent[] = [
    { seq: 3, at: at(0), type: 'permission_denied', toolName: 'Bash', toolInput: '{"command":"ls /etc"}', reason: 'No such tool available: Bash' },
  ];
  const action = buildTrace(events)[0];
  assert.ok(action?.kind === 'action' && action.status === 'error' && action.denied === true);
  assert.equal(action.operation, 'Bash');
  assert.equal(action.argument, '{"command":"ls /etc"}');
  assert.equal(action.detail, 'No such tool available: Bash');
  assert.equal(action.category, 'other');
});

test('model_retry renders as its own note and does not merge with later text', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'model_retry', attempt: 1, maxRetries: 4, error: 'Channel concurrency limit exceeded' },
    { seq: 2, at: at(1), type: 'text', text: '继续排查' },
  ];
  const items = buildTrace(events);
  assert.equal(items.length, 2);
  assert.ok(items[0]?.kind === 'note' && items[0].text.includes('1/4') && items[0].text.includes('Channel concurrency limit exceeded'));
  assert.ok(items[1]?.kind === 'note' && items[1].text === '继续排查');
});

test('formatDuration covers sub-second, seconds and minutes', () => {
  assert.equal(formatDuration(420), '420ms');
  assert.equal(formatDuration(2500), '2.5s');
  assert.equal(formatDuration(65_000), '1m05s');
});

test('consecutive streaming text deltas concatenate without blank lines', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'tool_start', callId: 'a', operation: 'repo_search' },
    { seq: 2, at: at(1), type: 'text', text: '正在检查' },
    { seq: 3, at: at(1), type: 'text', text: '数据库连接池' },
    { seq: 4, at: at(2), type: 'text', text: '。\n接下来查看日志' },
  ];
  const items = buildTrace(events);
  const note = items.find(item => item.kind === 'note');
  assert.ok(note?.kind === 'note');
  assert.equal(note.text, '正在检查数据库连接池。\n接下来查看日志');
});

test('contextUsage takes the latest snapshot for context and sums output', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 50 } },
    { seq: 2, at: at(1), type: 'usage', usage: { inputTokens: 3000, cacheWriteTokens: 1000, outputTokens: 60 } },
  ];
  assert.deepEqual(contextUsage(events), { contextTokens: 4000, outputTokens: 110 });
  assert.deepEqual(contextUsage([]), { contextTokens: 0, outputTokens: 0 });
  assert.equal(formatTokens(45_200), '45.2k');
  assert.equal(formatTokens(999), '999');
});

test('currentTruncation ignores an earlier trimmed turn once a newer turn has started', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'state', status: 'running' },
    { seq: 2, at: at(1), type: 'context_truncated', turns: 0, evidence: 3 },
    { seq: 3, at: at(2), type: 'state', status: 'completed' },
    { seq: 4, at: at(3), type: 'state', status: 'running' },
    { seq: 5, at: at(4), type: 'state', status: 'completed' },
  ];
  assert.equal(currentTruncation(events), undefined);
  events.push({ seq: 6, at: at(5), type: 'context_truncated', turns: 2, evidence: 1 });
  assert.equal(currentTruncation(events)?.evidence, 1);
  // 无 state 事件的历史数据回退为取最后一条裁剪事件
  assert.equal(currentTruncation([{ seq: 1, at: at(0), type: 'context_truncated', turns: 0, evidence: 4 }])?.evidence, 4);
});

test('category filter keeps notes and drops rows from other categories', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'text', text: '开始排查' },
    { seq: 2, at: at(1), type: 'tool_start', callId: 'c1', operation: 'repo_search', argument: 'pool' },
    { seq: 3, at: at(2), type: 'evidence', callId: 'c1', evidence: { id: 'e1', at: at(2), operation: 'repo_search', excerpt: 'hit' } },
    { seq: 4, at: at(3), type: 'tool_start', callId: 'c2', operation: 'sql_query', resourceId: 'r1', argument: 'SELECT 1' },
    { seq: 5, at: at(4), type: 'evidence', callId: 'c2', evidence: { id: 'e2', at: at(4), operation: 'sql_query', resourceId: 'r1', excerpt: 'row' } },
  ];
  const rows = groupTrace(buildTrace(events));
  const categories = Array.from(new Set(rows.flatMap(row => row.kind === 'action' || row.kind === 'group' ? [row.category] : [])));
  assert.deepEqual(categories, ['repo', 'database']);
  const onlyDb = filterTraceRows(rows, { category: 'database', onlyFailures: false });
  assert.equal(onlyDb.length, 2);
  assert.ok(onlyDb.some(row => row.kind === 'note'));
  assert.ok(onlyDb.some(row => row.kind === 'action' && row.operation === 'sql_query'));
});

test('evidence rows render the excerpt only and never need the result table payload', () => {
  const events: DiagnosticEvent[] = [
    { type: 'tool_start', seq: 1, at: '2026-12-25T00:00:00.000Z', callId: 'c-1', operation: 'sql_query', resourceId: 'db-1', argument: 'SELECT 1' },
    {
      type: 'evidence', seq: 2, at: '2026-12-25T00:00:01.000Z', callId: 'c-1',
      evidence: {
        id: 'e-1', operation: 'sql_query', resourceId: 'db-1', at: '2026-12-25T00:00:01.000Z', excerpt: '{"columns":["id"],"rows":[[1]]}',
        table: { columns: [{ name: 'id', type: 'number' }], rows: Array.from({ length: 2000 }, () => [1]), truncated: false },
      },
    },
  ];
  const items = buildTrace(events, false);
  const row = items.find(item => item.kind === 'action')!;
  assert.equal(row.kind, 'action');
  if (row.kind !== 'action') return;
  assert.equal(row.detail, '{"columns":["id"],"rows":[[1]]}');
  assert.equal(row.status, 'done');
  // 同样的 events 在 SSE 侧已被 leanEvent 剥离 table；前端无论收到哪种形态都只读 excerpt
  const stripped = events.map(event => event.type === 'evidence' ? { ...event, evidence: { id: event.evidence.id, operation: event.evidence.operation, at: event.evidence.at, excerpt: event.evidence.excerpt } } : event) as DiagnosticEvent[];
  const strippedRow = buildTrace(stripped, false).find(item => item.kind === 'action')!;
  assert.equal(strippedRow.kind === 'action' ? strippedRow.detail : '', row.detail);
  // analyze 操作（非 collect 操作名）也能映射到可读的元信息，不会在时间线里崩掉
  assert.equal(typeof operationMeta('analyze').category, 'string');
});

test('tool_start + tool_done collapses into a completed row with elapsed time (skill_read)', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'tool_start', callId: 'c1', operation: 'skill_read', argument: 'builtin-mysql-slow-query' },
    { seq: 2, at: at(1), type: 'tool_done', callId: 'c1' },
  ];
  const items = buildTrace(events);
  assert.equal(items.length, 1);
  const action = items[0];
  assert.ok(action.kind === 'action');
  assert.equal(action.status, 'done');
  assert.equal(action.elapsedMs, 1000);
  assert.equal(action.argument, 'builtin-mysql-slow-query');
});

test('every tool operation and analyze has explicit operation metadata instead of the ERR fallback', () => {
  for (const op of [...TOOL_OPERATIONS, 'analyze', 'script'] as const) {
    const meta = operationMeta(op);
    assert.notEqual(meta.short, 'ERR', `${op} must not fall back to ERR`);
  }
  const meta = operationMeta('skill_read');
  assert.equal(meta.short, 'SKILL');
  assert.equal(meta.category, 'other');
  assert.equal(operationMeta('nginx_read').short, 'NGINX');
  assert.equal(operationMeta('evidence_read').short, 'TABLE');
  assert.equal(operationMeta('analyze').short, 'ANALYZE');
  assert.equal(operationMeta('script').short, 'SCRIPT');
});

test('multi-turn traces insert turn dividers, bind evidenceId, and support failure filter + evidence lookup', () => {
  const events: DiagnosticEvent[] = [
    { seq: 1, at: at(0), type: 'state', status: 'running' },
    { seq: 2, at: at(1), type: 'tool_start', callId: 'c1', operation: 'repo_search', argument: 'pool' },
    { seq: 3, at: at(2), type: 'evidence', callId: 'c1', evidence: { id: 'ev-1', at: at(2), operation: 'repo_search', excerpt: 'match1' } },
    { seq: 4, at: at(3), type: 'tool_start', callId: 'c2', operation: 'repo_read', argument: 'a.ts' },
    { seq: 5, at: at(4), type: 'evidence', callId: 'c2', evidence: { id: 'ev-2', at: at(4), operation: 'repo_read', excerpt: 'code' } },
    { seq: 6, at: at(5), type: 'tool_start', callId: 'c3', operation: 'repo_read', argument: 'b.ts' },
    { seq: 7, at: at(6), type: 'tool_error', callId: 'c3', operation: 'repo_read', message: 'not found' },
    { seq: 8, at: at(7), type: 'state', status: 'completed' },
    { seq: 9, at: at(10), type: 'state', status: 'running' },
    { seq: 10, at: at(11), type: 'tool_start', callId: 'c4', operation: 'sql_query', resourceId: 'db1', argument: 'SELECT 1' },
    { seq: 11, at: at(12), type: 'evidence', callId: 'c4', evidence: { id: 'ev-4', at: at(12), operation: 'sql_query', resourceId: 'db1', excerpt: '1' } },
  ];
  const rows = groupTrace(buildTrace(events));
  assert.deepEqual(rows.map(row => row.kind), ['group', 'turn', 'action']);
  assert.ok(rows[1].kind === 'turn' && rows[1].round === 2);

  // 分组内证据反查
  const inGroup = findTraceTargetByEvidence(rows, 'ev-2');
  assert.ok(inGroup && inGroup.actionId === 'c2' && inGroup.groupId === rows[0].id);
  const topLevel = findTraceTargetByEvidence(rows, 'ev-4');
  assert.deepEqual(topLevel, { actionId: 'c4' });

  // 仅看失败筛选（剔除第 2 轮空分隔与成功项）
  const onlyFailures = filterTraceRows(rows, { category: 'all', onlyFailures: true });
  assert.equal(onlyFailures.length, 1);
  assert.ok(onlyFailures[0].kind === 'action' && onlyFailures[0].id === 'c3');
});
