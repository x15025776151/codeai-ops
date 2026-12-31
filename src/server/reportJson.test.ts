import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReportJson } from './reportJson.js';

test('parseReportJson strips <think> blocks and avoids extracting drafts inside thinking', () => {
  const reply = '<think>参考结构 {"operations":[{"action":"draft"}]} 还有未闭合的 {</think>\n```json\n{"operations":[]}\n```';
  assert.deepEqual(parseReportJson(reply), { operations: [] });

  assert.throws(
    () => parseReportJson('<think>模型思考到一半被截断 {"operations":[{"action":"add"}'),
    /报告不是 JSON 对象/,
  );
});

test('parseReportJson tolerates stray quotes, stray braces, and unclosed fences in surrounding prose', () => {
  assert.deepEqual(
    parseReportJson('注意：SQL 中出现单个 " 符号容易报错。\n{"operations":[{"action":"add"}]}'),
    { operations: [{ action: 'add' }] },
  );
  assert.deepEqual(
    parseReportJson('日志模板 {env 缺失导致异常。\n{"operations":[{"action":"add"}]}'),
    { operations: [{ action: 'add' }] },
  );
  assert.deepEqual(
    parseReportJson('日志出现 {foo "bar 未闭合片段。\n{"operations":[{"action":"add"}]}'),
    { operations: [{ action: 'add' }] },
  );
  assert.deepEqual(
    parseReportJson('```json\n{"operations":[{"action":"add"}]}\n'),
    { operations: [{ action: 'add' }] },
  );
});

test('parseReportJson conservatively repairs invalid escapes, raw newlines, comments, and trailing commas', () => {
  const raw = `{
  // ops regex and windows path
  "operations": [
    {
      "action": "add",
      "url": "https://example.com/a//b",
      "content": "匹配 \\d+ 与 \\s+ 日志，路径 C:\\app\\logs
第二行说明",
    },
  ],
}`;
  const parsed = parseReportJson(raw) as { operations: Array<{ action: string; url: string; content: string }> };
  assert.equal(parsed.operations.length, 1);
  assert.equal(parsed.operations[0].url, 'https://example.com/a//b');
  assert.equal(parsed.operations[0].content, '匹配 \\d+ 与 \\s+ 日志，路径 C:\\app\\logs\n第二行说明');
});

test('parseReportJson preserves valid escaped backslashes and still rejects structurally invalid JSON', () => {
  const valid = '{"pattern":"\\\\d+\\\\s+"}';
  assert.deepEqual(parseReportJson(valid), { pattern: '\\d+\\s+' });

  assert.throws(() => parseReportJson('{"a":}'), /报告不是合法的 JSON/);
  assert.throws(() => parseReportJson('没有 JSON'), /报告不是 JSON 对象/);
});
