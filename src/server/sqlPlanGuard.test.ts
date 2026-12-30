import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataTableSpec } from '../shared/contracts.js';
import { excerpt } from './redaction.js';
import {
  checkSemanticTableConstraints,
  enforceSqlPlanGuard,
  extractReferencedTables,
  extractTableAliases,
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

test('extractTableAliases and extractReferencedTables handle aliases, schema prefixes, comma joins, index hints and subqueries', () => {
  const sql = `
    SELECT c2.id, u.username
      FROM \`prod\`.\`logs\` AS c2 FORCE INDEX (idx_logs_username)
      JOIN users u ON u.id = c2.user_id
      JOIN (SELECT id FROM \`orders\` o WHERE o.note = 'FROM fake_tbl f') sub ON sub.id = c2.id
     WHERE c2.created_at >= 1798430000
  `;
  const aliases = extractTableAliases(sql);
  assert.deepEqual(aliases, { c2: 'logs', u: 'users', o: 'orders' });
  const refs = extractReferencedTables(sql);
  assert.ok(refs.includes('logs'));
  assert.ok(refs.includes('users'));
  assert.ok(refs.includes('orders'));
  assert.ok(!refs.includes('fake_tbl'));

  const commaSql = 'SELECT * FROM logs e1, users u, logs e2 WHERE e1.user_id = u.id AND e2.user_id = u.id';
  assert.deepEqual(extractTableAliases(commaSql), { e1: 'logs', u: 'users', e2: 'logs' });

  const noAliasForce = 'SELECT * FROM logs FORCE INDEX (idx_logs_username) WHERE username = "alice"';
  assert.deepEqual(extractTableAliases(noAliasForce), {});
});

test('enforceSqlPlanGuard resolves aliased tables to physical names for index lookup and catalog hints', async () => {
  const listed: string[] = [];
  const semanticTables: DataTableSpec[] = [{
    id: '33333333-3333-4333-8333-333333333333',
    table: 'logs',
    summary: '请求日志明细表',
    tier: 'detail',
    requiredFilterColumns: ['created_at', 'id'],
    preferredChunkColumn: 'created_at',
    preferredChunkMode: 'integer',
  }];
  await assert.rejects(
    () => enforceSqlPlanGuard(
      'mysql',
      "SELECT COUNT(*) FROM logs c2 WHERE c2.created_at >= 1798430000 AND c2.username = 'alice'",
      {
        async explainJson() {
          return JSON.stringify({
            query_block: {
              table: {
                table_name: 'c2',
                access_type: 'range',
                key: 'idx_createat_username',
                used_key_parts: ['created_at'],
                possible_keys: ['PRIMARY', 'idx_created_at_id', 'idx_createat_username', 'idx_logs_username', 'idx_logs_optimize'],
                rows_examined_per_scan: 5_156_136,
              },
            },
          });
        },
        async listIndexes(table) {
          listed.push(table);
          return [
            { name: 'PRIMARY', columns: ['id'], unique: true },
            { name: 'idx_created_at_id', columns: ['id', 'created_at'], unique: false },
            { name: 'idx_createat_username', columns: ['created_at', 'username'], unique: false },
            { name: 'idx_logs_username', columns: ['username'], unique: false },
            { name: 'idx_logs_optimize', columns: ['username', 'model_name', 'created_at'], unique: false },
          ];
        },
      },
      { config: cfg, semanticTables },
    ),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Table `c2` \(`logs`\)/);
      assert.match(error.message, /Project catalog hint: slice with sql_chunked_query on `created_at` \(integer\)/);
      assert.match(error.message, /Index hint: `idx_createat_username` stopped at range prefix `created_at`; if filtering by `username`, try `FORCE INDEX \(idx_logs_username\)` or `FORCE INDEX \(idx_logs_optimize\)`/);
      assert.match(error.message, /Relevant indexes on `logs`: idx_createat_username\(created_at, username\); idx_logs_username\(username\); idx_logs_optimize\(username, model_name, created_at\)/);
      assert.ok(Buffer.byteLength(error.message) < 1500);
      return true;
    },
  );
  assert.deepEqual(listed, ['logs']);
});

test('enforceSqlPlanGuard renders combined multi-table breakdown, physical indexes and catalog hints within 1500B', async () => {
  const listed: string[] = [];
  const semanticTables: DataTableSpec[] = [{
    id: '44444444-4444-4444-8444-444444444444',
    table: 'logs',
    summary: '请求日志明细表',
    tier: 'detail',
    requiredFilterColumns: ['created_at', 'id'],
    preferredChunkColumn: 'created_at',
    preferredChunkMode: 'integer',
  }];
  const sql = `
    SELECT e2.id
      FROM logs e2
      JOIN users u ON u.id = e2.user_id
      JOIN logs ON logs.user_id = u.id
      JOIN logs e1 ON e1.user_id = u.id
     WHERE e2.created_at >= 1798430000 AND logs.created_at >= 1798430000
  `;
  await assert.rejects(
    () => enforceSqlPlanGuard('mysql', sql, {
      async explainJson() {
        return JSON.stringify({
          query_block: {
            union_result: {
              query_specifications: [
                {
                  query_block: {
                    nested_loop: [
                      { table: { table_name: 'e2', access_type: 'range', key: 'idx_createat_username', used_key_parts: ['created_at'], possible_keys: ['idx_createat_username', 'idx_logs_username'], rows_examined_per_scan: 900_000 } },
                      { table: { table_name: 'u', access_type: 'eq_ref', key: 'PRIMARY', rows_examined_per_scan: 1 } },
                      { table: { table_name: 'logs', access_type: 'range', key: 'idx_logs_at_model', used_key_parts: ['created_at'], possible_keys: ['idx_logs_at_model', 'idx_logs_model_name'], rows_examined_per_scan: 800_000 } },
                      { table: { table_name: 'e1', access_type: 'ref', key: 'idx_logs_user_id', rows_examined_per_scan: 40_000 } },
                    ],
                  },
                },
                {
                  query_block: {
                    nested_loop: [
                      { table: { table_name: 'e2', access_type: 'range', key: 'idx_createat_username', used_key_parts: ['created_at'], possible_keys: ['idx_createat_username', 'idx_logs_username'], rows_examined_per_scan: 900_000 } },
                      { table: { table_name: 'logs', access_type: 'range', key: 'idx_logs_at_model', used_key_parts: ['created_at'], possible_keys: ['idx_logs_at_model', 'idx_logs_model_name'], rows_examined_per_scan: 800_000 } },
                    ],
                  },
                },
              ],
            },
          },
        });
      },
      async listIndexes(table) {
        listed.push(table);
        if (table === 'logs') {
          return [
            { name: 'PRIMARY', columns: ['id'], unique: true },
            { name: 'idx_createat_username', columns: ['created_at', 'username'], unique: false },
            { name: 'idx_logs_username', columns: ['username'], unique: false },
            { name: 'idx_logs_at_model', columns: ['created_at', 'model_name'], unique: false },
            { name: 'idx_logs_model_name', columns: ['model_name'], unique: false },
            { name: 'idx_logs_user_id', columns: ['user_id'], unique: false },
          ];
        }
        if (table === 'users') {
          return [{ name: 'PRIMARY', columns: ['id'], unique: true }];
        }
        return [];
      },
    }, { config: cfg, semanticTables }),
    error => {
      assert.ok(error instanceof Error);
      const delivered = excerpt(error.message, 1500);
      assert.doesNotMatch(delivered, /\[OUTPUT TRUNCATED\]/);
      assert.ok(Buffer.byteLength(error.message) < 1500, `expected <1500B, got ${Buffer.byteLength(error.message)}B`);
      assert.match(delivered, /large scan \(combined\), estimated 3,440,001 rows/);
      assert.match(delivered, /Breakdown: `e2` \(`logs`, x2, range via idx_createat_username \[used: created_at\], 1,800,000\); `logs` \(x2, range via idx_logs_at_model \[used: created_at\], 1,600,000\)/);
      assert.match(delivered, /Project catalog hint: slice with sql_chunked_query on `created_at` \(integer\)/);
      assert.match(delivered, /Index hint: `idx_createat_username` stopped at range prefix `created_at`/);
      assert.match(delivered, /Relevant indexes on `logs`: idx_createat_username\(created_at, username\); idx_logs_username\(username\)/);
      return true;
    },
  );
  assert.deepEqual(listed, ['logs', 'users']);
});

test('checkSemanticTableConstraints clarifies at-least-one wording for multi-column constraints and detects comma joins', () => {
  const tables: DataTableSpec[] = [{
    id: '55555555-5555-4555-8555-555555555555',
    table: 'logs',
    summary: '请求日志明细表',
    tier: 'detail',
    requiredFilterColumns: ['created_at', 'id'],
  }];
  const blocked = checkSemanticTableConstraints("SELECT COUNT(*) FROM users u, logs l WHERE u.username = 'alice'", tables);
  assert.ok(blocked);
  assert.match(blocked, /at least one of \[created_at, id\]/);

  const ok = checkSemanticTableConstraints('SELECT COUNT(*) FROM users u, logs l WHERE l.created_at >= 1798430000', tables);
  assert.equal(ok, undefined);
});
