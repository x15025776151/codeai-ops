import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataTableSpec } from '../shared/contracts.js';
import {
  checkSemanticTableConstraints,
  enforceSqlPlanGuard,
  parseMysqlExplainJson,
  parsePostgresExplainJson,
  shouldRunPlanGuard,
  type PlanGuardConfig,
} from './sqlPlanGuard.js';

const cfg: PlanGuardConfig = {
  enabled: true,
  maxFullScanRows: 500_000,
  maxEstimatedRows: 2_000_000,
  maxPgCost: 500_000,
};

test('shouldRunPlanGuard skips SHOW/EXPLAIN/DESC and pure system metadata queries', () => {
  assert.equal(shouldRunPlanGuard('SHOW TABLES'), false);
  assert.equal(shouldRunPlanGuard('EXPLAIN SELECT * FROM orders'), false);
  assert.equal(shouldRunPlanGuard('SELECT 1'), false);
  assert.equal(shouldRunPlanGuard('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'), false);
  assert.equal(shouldRunPlanGuard('SELECT COUNT(*) FROM orders WHERE created_at >= "2026-01-01"'), true);
});

test('parseMysqlExplainJson blocks large ALL full scan and allows small table ALL scan', () => {
  const largePlan = JSON.stringify({
    query_block: {
      table: { table_name: 'orders', access_type: 'ALL', rows_examined_per_scan: 45_000_000 },
    },
  });
  const blocked = parseMysqlExplainJson(largePlan, cfg);
  assert.equal(blocked.risks.length, 1);
  assert.equal(blocked.risks[0].reason, 'full_scan');
  assert.equal(blocked.risks[0].table, 'orders');

  const smallPlan = JSON.stringify({
    query_block: {
      table: { table_name: 'channels', access_type: 'ALL', rows_examined_per_scan: 5_000 },
    },
  });
  assert.equal(parseMysqlExplainJson(smallPlan, cfg).risks.length, 0);
});

test('parseMysqlExplainJson blocks overly wide range scan exceeding maxEstimatedRows', () => {
  const wideRange = JSON.stringify({
    query_block: {
      table: { table_name: 'orders', access_type: 'range', key: 'idx_created_at', rows_examined_per_scan: 12_000_000 },
    },
  });
  const analysis = parseMysqlExplainJson(wideRange, cfg);
  assert.equal(analysis.risks.length, 1);
  assert.equal(analysis.risks[0].reason, 'large_scan');
});

test('parsePostgresExplainJson blocks large Seq Scan and passes bounded Index Scan', () => {
  const seqScan = [{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'events', 'Plan Rows': 8_000_000, 'Total Cost': 250_000 } }];
  const blocked = parsePostgresExplainJson(seqScan, cfg);
  assert.equal(blocked.risks.length, 1);
  assert.equal(blocked.risks[0].reason, 'full_scan');

  const indexScan = [{ Plan: { 'Node Type': 'Index Scan', 'Relation Name': 'events', 'Index Name': 'idx_events_created', 'Plan Rows': 40_000, 'Total Cost': 1200 } }];
  assert.equal(parsePostgresExplainJson(indexScan, cfg).risks.length, 0);
});

test('checkSemanticTableConstraints blocks missing required filter columns and hints summary table', () => {
  const tables: DataTableSpec[] = [{
    id: '11111111-1111-4111-8111-111111111111',
    table: 'orders',
    summary: '线上订单主表',
    tier: 'detail',
    requiredFilterColumns: ['created_at'],
    preferredChunkColumn: 'created_at',
    preferredChunkMode: 'time',
    preferredSummaryTable: 'dws_order_daily',
  }];
  const blocked = checkSemanticTableConstraints("SELECT status, COUNT(*) FROM orders WHERE status = 'PAID' GROUP BY status", tables);
  assert.ok(blocked);
  assert.match(blocked, /created_at/);
  assert.match(blocked, /dws_order_daily/);
  assert.match(blocked, /sql_chunked_query/);

  const ok = checkSemanticTableConstraints("SELECT COUNT(*) FROM orders WHERE created_at >= '2026-01-01' AND created_at < '2026-01-02'", tables);
  assert.equal(ok, undefined);
});

test('enforceSqlPlanGuard fetches table indexes and returns actionable error when EXPLAIN flags risk', async () => {
  let listedTable = '';
  await assert.rejects(
    () => enforceSqlPlanGuard('mysql', 'SELECT COUNT(*) FROM orders WHERE status = 1', {
      async explainJson() {
        return JSON.stringify({
          query_block: { table: { table_name: 'orders', access_type: 'ALL', rows_examined_per_scan: 80_000_000 } },
        });
      },
      async listIndexes(table) {
        listedTable = table;
        return [
          { name: 'PRIMARY', columns: ['id'], unique: true },
          { name: 'idx_created_at', columns: ['created_at'], unique: false },
        ];
      },
    }, { config: cfg }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Blocked by SQL plan guard/);
      assert.match(error.message, /idx_created_at\(created_at\)/);
      assert.match(error.message, /sql_chunked_query/);
      return true;
    },
  );
  assert.equal(listedTable, 'orders');
});
