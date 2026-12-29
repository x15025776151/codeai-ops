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
    { kind: 'fix', title: '调大连接池', target: 'datasource.yml', proposal: 'max: 20\nmin: 5', impact: '连接数增加可能抬高数据库内存', verification: '观察 P95', rollback: '恢复原值' },
    { kind: 'mitigation', title: '临时限流', target: 'gateway.yml', proposal: 'rate_limit: 200', impact: '部分非核心请求将被拒绝', verification: '观察错误率', rollback: '移除限流规则' },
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
  assert.match(markdown, /### 人工核验步骤/);
  assert.match(markdown, /### 修复草案 · 需人工执行/);
  assert.match(markdown, /\[应急止血\] \*\*临时限流\*\* · `gateway\.yml`/);
  assert.match(markdown, /\[长期根治\] \*\*调大连接池\*\* · `datasource\.yml`/);
  assert.ok(markdown.indexOf('临时限流') < markdown.indexOf('调大连接池'), 'mitigation should appear before fix');
  assert.match(markdown, /风险与影响：连接数增加可能抬高数据库内存/);
  assert.match(markdown, /验证方式：观察 P95/);
  assert.match(markdown, /回滚方式：恢复原值/);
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
  assert.match(markdown, /# Incident Diagnostic Report: 订单接口超时/);
  assert.match(markdown, /## Conversation/);
  assert.match(markdown, /### Conclusion/);
  assert.match(markdown, /### Findings/);
  assert.match(markdown, /\[High\]/);
  assert.match(markdown, /### Still to Confirm/);
  assert.match(markdown, /### Manual Verification Steps/);
  assert.match(markdown, /### Remediation Drafts · Requires Manual Execution/);
  assert.match(markdown, /\[Immediate Mitigation\]/);
  assert.match(markdown, /Risk & impact:/);
  assert.match(markdown, /## Collected Evidence/);
  assert.doesNotMatch(markdown, /运维诊断报告|仍需确认|人工核验步骤/);
});

test('runToMarkdown adapts headings for general and data modes', () => {
  const generalMd = runToMarkdown({
    ...run, mode: 'general',
    turns: [
      { id: 'u', role: 'user', content: '评估索引', at },
      { id: 'a', role: 'assistant', content: '本轮分析完成 · 1 项要点', at, report: { ...report, nextSteps: [], changeDrafts: [{ kind: 'change', title: '新增联合索引', target: 'orders', proposal: 'CREATE INDEX ...', impact: '写入略增', verification: 'EXPLAIN', rollback: 'DROP INDEX ...' }] } },
    ],
  });
  assert.match(generalMd, /# 工程分析报告：/);
  assert.match(generalMd, /### 分析要点/);
  assert.match(generalMd, /### 前提与待确认/);
  assert.match(generalMd, /### 方案草案 · 需人工执行/);
  assert.match(generalMd, /\[变更方案\]/);
  assert.doesNotMatch(generalMd, /建议下一步|人工核验步骤/);

  const dataMd = runToMarkdown({
    ...run, mode: 'data',
    turns: [
      { id: 'u', role: 'user', content: '统计近 7 天订单', at },
      { id: 'a', role: 'assistant', content: '本轮查询完成 · 1 项结果', at, report: { ...report, changeDrafts: [], nextSteps: ['按渠道拆分最近 7 天订单'] } },
    ],
  });
  assert.match(dataMd, /# 数据查询报告：/);
  assert.match(dataMd, /### 数据结果/);
  assert.match(dataMd, /### 口径与说明/);
  assert.match(dataMd, /### 延伸查询/);
  assert.doesNotMatch(dataMd, /草案/);
});

test('runToMarkdown defaults to Chinese labels', () => {
  const markdown = runToMarkdown(run);
  assert.match(markdown, /# 运维诊断报告：/);
  assert.match(markdown, /### 仍需确认/);
});
