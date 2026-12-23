import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Report, Run } from '../shared/contracts.js';
import { runToMarkdown } from './reportMarkdown.js';

const at = '2026-01-01T00:00:00.000Z';
const report: Report = {
  summary: '数据库连接池耗尽导致接口超时。',
  findings: [{ title: '连接池耗尽', cause: '连接池耗尽导致请求排队', confidence: 'high', evidenceIds: ['11111111-1111-4111-8111-111111111111'] }],
  gaps: ['影响范围待确认'],
  nextSteps: ['检查连接泄漏'],
  changeDrafts: [
    { title: '调大连接池', target: 'datasource.yml', proposal: 'max: 20\nmin: 5', impact: '降低等待', verification: '观察 P95', rollback: '恢复原值' },
    '旧版草案',
  ],
};
const run: Run = {
  id: 'r', projectId: 'p', symptom: '订单接口超时', engine: 'claude', mode: 'incident', createdAt: at, status: 'completed',
  events: [{
    seq: 1, at, type: 'evidence',
    evidence: { id: '11111111-1111-4111-8111-111111111111', operation: 'database_status', at, excerpt: 'Threads_connected=100' },
  }],
  turns: [
    { id: 'u', role: 'user', content: '订单接口超时', at },
    { id: 'a', role: 'assistant', content: '本轮诊断完成：1 项发现、1 个后续步骤', at, report },
  ],
};

test('runToMarkdown includes conversation, findings with evidence refs, gaps, next steps and drafts', () => {
  const markdown = runToMarkdown(run);
  assert.match(markdown, /# 运维诊断报告：订单接口超时/);
  assert.match(markdown, /## 对话/);
  assert.match(markdown, /### 结论/);
  assert.match(markdown, /数据库连接池耗尽导致接口超时/);
  assert.match(markdown, /### 发现/);
  assert.match(markdown, /\*\*连接池耗尽\*\*：连接池耗尽导致请求排队/);
  assert.match(markdown, /database_status/);
  assert.match(markdown, /### 仍需确认/);
  assert.match(markdown, /影响范围待确认/);
  assert.match(markdown, /### 建议下一步/);
  assert.match(markdown, /\*\*调大连接池\*\* · datasource\.yml/);
  assert.match(markdown, /预期影响：降低等待/);
  assert.match(markdown, /验证：观察 P95/);
  assert.match(markdown, /回滚：恢复原值/);
  assert.match(markdown, /旧版草案/);
  assert.match(markdown, /Threads_connected=100/);
});

test('runToMarkdown falls back to the last report event when turns are absent', () => {
  const legacy: Run = { ...run, turns: undefined, events: [...run.events, { seq: 2, at, type: 'report', report }] };
  const markdown = runToMarkdown(legacy);
  assert.match(markdown, /### 发现/);
  assert.match(markdown, /连接池耗尽/);
  assert.doesNotMatch(markdown, /## 对话/);
});

test('runToMarkdown still renders legacy reports without summary or finding titles', () => {
  const legacyReport: Report = {
    findings: [{ cause: '连接池耗尽导致请求排队', confidence: 'high', evidenceIds: [] }],
    gaps: [], nextSteps: [], changeDrafts: [],
  };
  const markdown = runToMarkdown({
    ...run,
    turns: [
      { id: 'u', role: 'user', content: '订单接口超时', at },
      { id: 'a', role: 'assistant', content: '本轮诊断完成：1 项发现、0 个后续步骤', at, report: legacyReport },
    ],
  });
  assert.doesNotMatch(markdown, /### 结论/);
  assert.match(markdown, /连接池耗尽导致请求排队/);
});

test('runToMarkdown renders English labels when locale is en', () => {
  const markdown = runToMarkdown(run, 'en');
  assert.match(markdown, /# Diagnostic Report: 订单接口超时/);
  assert.match(markdown, /## Conversation/);
  assert.match(markdown, /### Conclusion/);
  assert.match(markdown, /### Findings/);
  assert.match(markdown, /\[High\]/);
  assert.match(markdown, /### Open Questions/);
  assert.match(markdown, /### Next Steps/);
  assert.match(markdown, /### Change Drafts · Requires Manual Execution/);
  assert.match(markdown, /## Collected Evidence/);
  assert.doesNotMatch(markdown, /运维诊断报告|仍需确认|建议下一步/);
});

test('runToMarkdown defaults to Chinese labels', () => {
  const markdown = runToMarkdown(run);
  assert.match(markdown, /# 运维诊断报告：/);
  assert.match(markdown, /### 仍需确认/);
});
