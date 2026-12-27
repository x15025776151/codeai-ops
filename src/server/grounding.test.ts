import test from 'node:test';
import assert from 'node:assert/strict';
import type { Report } from '../shared/contracts.js';
import { groundReport, MAX_REPORT_GAPS } from './grounding.js';

const REAL_ID = '00000000-0000-4000-8000-000000000001';
const FAKE_ID = '00000000-0000-4000-8000-000000000099';
const evidence = new Set([REAL_ID]);

const finding = (overrides: Partial<Report['findings'][number]> = {}): Report['findings'][number] => ({
  cause: 'missing PAYMENTS_SIGNING_KEY', confidence: 'high', evidenceIds: [REAL_ID], ...overrides,
});
const report = (overrides: Partial<Report> = {}): Report => ({
  findings: [finding()], gaps: [], nextSteps: [], changeDrafts: [], ...overrides,
});

test('有真实证据的高置信度结论保持不变', () => {
  const result = groundReport(report(), evidence);
  assert.equal(result.issues.length, 0);
  assert.equal(result.report.findings[0].confidence, 'high');
  assert.deepEqual(result.report.findings[0].evidenceIds, [REAL_ID]);
  assert.deepEqual(result.report.gaps, []);
});

test('中置信度结论无证据时降为 low 并写入缺口', () => {
  const result = groundReport(report({ findings: [finding({ confidence: 'medium', evidenceIds: [] })] }), evidence);
  assert.equal(result.report.findings[0].confidence, 'low');
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'unverified_confidence');
  assert.match(result.report.gaps[0], /缺少可引用证据/);
  assert.match(result.report.gaps[0], /medium 降为 low/);
});

test('只含无效证据 ID 的高置信度结论同样降级并清空证据', () => {
  const result = groundReport(report({ findings: [finding({ evidenceIds: [FAKE_ID] })] }), evidence);
  assert.equal(result.report.findings[0].confidence, 'low');
  assert.deepEqual(result.report.findings[0].evidenceIds, []);
  assert.equal(result.issues.length, 1);
});

test('低置信度结论无证据时不产生缺口', () => {
  const result = groundReport(report({ findings: [finding({ confidence: 'low', evidenceIds: [] })] }), evidence);
  assert.equal(result.issues.length, 0);
  assert.deepEqual(result.report.gaps, []);
});

test('gaps 已达上限时不追加缺口，但问题仍被记录', () => {
  const gaps = Array.from({ length: MAX_REPORT_GAPS }, (_, index) => `gap-${index}`);
  const result = groundReport(report({ findings: [finding({ confidence: 'high', evidenceIds: [] })], gaps }), evidence);
  assert.equal(result.report.findings[0].confidence, 'low');
  assert.equal(result.issues.length, 1);
  assert.equal(result.report.gaps.length, MAX_REPORT_GAPS);
});

test('无发现且无缺口时追加说明并记录 empty_conclusions', () => {
  const result = groundReport(report({ findings: [], gaps: [] }), evidence);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'empty_conclusions');
  assert.equal(result.report.gaps.length, 1);
});

test('无发现但已有缺口时不追加说明', () => {
  const result = groundReport(report({ findings: [], gaps: ['仍需确认数据库权限'] }), evidence);
  assert.equal(result.issues.length, 0);
  assert.equal(result.report.gaps.length, 1);
});
