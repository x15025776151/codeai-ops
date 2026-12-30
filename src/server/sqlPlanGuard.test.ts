import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataTableSpec } from '../shared/contracts.js';
import { excerpt } from './redaction.js';
import {
  checkSemanticTableConstraints,
  enforceSqlPlanGuard,
  formatBlockedPlanMessage,
  parseMysqlExplainJson,
  parsePostgresExplainJson,
  shouldRunPlanGuard,
  type IndexInfo,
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

test('formatBlockedPlanMessage stays under 1500B excerpt budget on wide-indexed tables and preserves hints/action', () => {
  const analysis = parseMysqlExplainJson(JSON.stringify({
    query_block: {
      table: {
        table_name: 'logs',
        access_type: 'range',
        key: 'idx_createat_username',
        used_key_parts: ['created_at'],
        possible_keys: ['idx_createat_username', 'idx_logs_optimize', 'idx_logs_username'],
        rows_examined_per_scan: 4_760_340,
      },
    },
  }), cfg);

  const wideIndexes: IndexInfo[] = [
    { name: 'PRIMARY', columns: ['id'], unique: true },
    { name: 'idx_logs_channel_id', columns: ['channel_id'], unique: false },
    { name: 'idx_created_at_id', columns: ['id', 'created_at'], unique: false },
    { name: 'idx_logs_user_id', columns: ['user_id'], unique: false },
    { name: 'idx_created_at_type', columns: ['created_at', 'type'], unique: false },
    { name: 'idx_logs_username', columns: ['username'], unique: false },
    { name: 'index_username_model_name', columns: ['model_name', 'username'], unique: false },
    { name: 'idx_logs_token_name', columns: ['token_name'], unique: false },
    { name: 'idx_logs_model_name', columns: ['model_name'], unique: false },
    { name: 'idx_logs_token_id', columns: ['token_id'], unique: false },
    { name: 'idx_logs_group', columns: ['group'], unique: false },
    { name: 'idx_logs_ip', columns: ['ip'], unique: false },
    { name: 'idx_logs_request_id', columns: ['request_id'], unique: false },
    { name: 'idx_user_id_id', columns: ['user_id', 'id'], unique: false },
    { name: 'idx_createat_username', columns: ['created_at', 'username'], unique: false },
    { name: 'idx_createat_modelname', columns: ['created_at', 'model_name'], unique: false },
    { name: 'idx_logs_at_username', columns: ['created_at', 'username'], unique: false },
    { name: 'idx_logs_at_username_model', columns: ['created_at', 'username', 'model_name'], unique: false },
    { name: 'idx_logs_optimize', columns: ['username', 'model_name', 'created_at'], unique: false },
    { name: 'idx_logs_at_model', columns: ['created_at', 'model_name'], unique: false },
    { name: 'idx_logs_project_id', columns: ['project_id'], unique: false },
    { name: 'idx_logs_extra_1', columns: ['extra_1'], unique: false },
    { name: 'idx_logs_extra_2', columns: ['extra_2'], unique: false },
    { name: 'idx_logs_extra_3', columns: ['extra_3'], unique: false },
  ];

  const semanticTables: DataTableSpec[] = [{
    id: '22222222-2222-4222-8222-222222222222',
    table: 'logs',
    summary: '请求日志明细表',
    tier: 'detail',
    requiredFilterColumns: ['created_at'],
    preferredChunkColumn: 'created_at',
    preferredChunkMode: 'integer',
    preferredSummaryTable: 'dws_logs_daily',
  }];

  const message = formatBlockedPlanMessage(analysis, { logs: wideIndexes }, cfg, semanticTables);
  const delivered = excerpt(message, 1500);

  assert.doesNotMatch(delivered, /\[OUTPUT TRUNCATED\]/);
  assert.ok(Buffer.byteLength(message) < 1500, `expected <1500B, got ${Buffer.byteLength(message)}B`);
  assert.match(delivered, /\[used: created_at\]/);
  assert.match(delivered, /prefer summary table `dws_logs_daily`/);
  assert.match(delivered, /sql_chunked_query/);
  assert.match(delivered, /chunkMode="integer"/);
  // Action 必须位于索引列表之前，确保关键指引永不被截断
  assert.ok(delivered.indexOf('Action:') < delivered.indexOf('Relevant indexes on `logs`:'));
  // possible_keys 应排在前面，且重复列组合（created_at, username）和（created_at, model_name）应被折叠
  assert.match(delivered, /Relevant indexes on `logs`: idx_createat_username\(created_at, username\); idx_logs_username\(username\); idx_logs_optimize\(username, model_name, created_at\)/);
  assert.match(delivered, /2 duplicate column sets omitted/);
  assert.doesNotMatch(delivered, /idx_logs_at_username\(/);
});

test('parseMysqlExplainJson allows pure index-ordered Top-N LIMIT without filesort or attached_condition, and blocks unsafe LIMITs', () => {
  const pureIndexPlan = JSON.stringify({
    query_block: {
      ordering_operation: {
        using_filesort: false,
        table: {
          table_name: 'logs',
          access_type: 'range',
          key: 'idx_created_at_type',
          used_key_parts: ['created_at'],
          rows_examined_per_scan: 5_864_754,
        },
      },
    },
  });
  assert.equal(
    parseMysqlExplainJson(pureIndexPlan, cfg, 'SELECT id, created_at FROM logs WHERE created_at >= 1767000000 ORDER BY created_at DESC LIMIT 20').risks.length,
    0,
  );
  // 无 LIMIT 或 LIMIT + OFFSET > 1000 或含聚合仍应拦截
  assert.equal(
    parseMysqlExplainJson(pureIndexPlan, cfg, 'SELECT COUNT(*) FROM logs WHERE created_at >= 1767000000 LIMIT 20').risks.length,
    1,
  );
  assert.equal(
    parseMysqlExplainJson(pureIndexPlan, cfg, 'SELECT id FROM logs WHERE created_at >= 1767000000 ORDER BY created_at DESC LIMIT 20 OFFSET 2000').risks.length,
    1,
  );

  // 带 attached_condition（索引后过滤，可能全扫区间找稀有行）必须拦截
  const filteredPlan = JSON.stringify({
    query_block: {
      ordering_operation: {
        using_filesort: false,
        table: {
          table_name: 'logs',
          access_type: 'range',
          key: 'idx_created_at_type',
          rows_examined_per_scan: 5_864_754,
          attached_condition: '(`logs`.`type` = 2)',
        },
      },
    },
  });
  assert.equal(
    parseMysqlExplainJson(filteredPlan, cfg, 'SELECT id FROM logs WHERE created_at >= 1767000000 AND type = 2 ORDER BY created_at DESC LIMIT 20').risks.length,
    1,
  );

  // 带 using_filesort 必须拦截
  const filesortPlan = JSON.stringify({
    query_block: {
      ordering_operation: {
        using_filesort: true,
        table: {
          table_name: 'logs',
          access_type: 'range',
          key: 'idx_created_at_type',
          rows_examined_per_scan: 5_864_754,
        },
      },
    },
  });
  assert.equal(
    parseMysqlExplainJson(filesortPlan, cfg, 'SELECT id FROM logs WHERE created_at >= 1767000000 ORDER BY quota DESC LIMIT 20').risks.length,
    1,
  );
});
