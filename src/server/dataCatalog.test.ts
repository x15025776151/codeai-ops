import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project } from '../shared/contracts.js';
import { dataCatalogPromptSection, readDataCatalog } from './dataCatalog.js';
import { buildSchemaCandidates } from './sqlSchemaInspector.js';

const sampleProject: Pick<Project, 'dataCatalog'> = {
  dataCatalog: {
    tables: [{
      id: '11111111-1111-4111-8111-111111111111',
      table: 'orders',
      summary: '线上主订单表',
      tier: 'detail',
      estimatedRows: '80M',
      requiredFilterColumns: ['created_at'],
      preferredChunkColumn: 'created_at',
      preferredChunkMode: 'time',
      preferredSummaryTable: 'dws_order_daily',
      notes: 'amount_cents 单位为分；status IN (2,3) 为已支付',
    }],
    metrics: [{
      id: '22222222-2222-4222-8222-222222222222',
      name: '有效 GMV',
      aliases: ['成交额'],
      definition: '已支付且非测试账号订单实付金额（元）',
      sourceTables: ['orders'],
      additive: true,
      sqlHint: 'SUM(amount_cents) / 100 WHERE status IN (2,3) AND is_test = 0',
    }],
    templates: [{
      id: '33333333-3333-4333-8333-333333333333',
      name: '每日渠道 GMV',
      description: '按天按渠道汇总订单数与 GMV',
      sql: 'SELECT DATE(created_at) AS dt, channel, COUNT(*) AS cnt, SUM(amount_cents)/100 AS gmv FROM orders WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}} GROUP BY DATE(created_at), channel',
      params: [],
      chunked: { chunkMode: 'time', initialStep: '1d', groupBy: ['dt', 'channel'], aggregations: [{ column: 'cnt', op: 'sum' }, { column: 'gmv', op: 'sum' }] },
    }],
  },
};

test('dataCatalogPromptSection emits compact index only when enabled and omits raw template SQL', () => {
  assert.equal(dataCatalogPromptSection(sampleProject, false), '');
  const section = dataCatalogPromptSection(sampleProject, true);
  assert.match(section, /Project data catalog/);
  assert.match(section, /orders/);
  assert.match(section, /dws_order_daily/);
  assert.match(section, /有效 GMV/);
  assert.match(section, /每日渠道 GMV/);
  assert.equal(section.includes('SUM(amount_cents)/100 FROM'), false, 'compact index should not inline full template SQL');
});

test('readDataCatalog looks up tables, metrics (including aliases) and templates on demand', () => {
  const tableJson = JSON.parse(readDataCatalog(sampleProject, 'table:orders')) as { notes: string };
  assert.match(tableJson.notes, /amount_cents/);

  const metricJson = JSON.parse(readDataCatalog(sampleProject, 'metric:成交额')) as { name: string; sqlHint: string };
  assert.equal(metricJson.name, '有效 GMV');
  assert.match(metricJson.sqlHint, /is_test = 0/);

  const tplJson = JSON.parse(readDataCatalog(sampleProject, 'template:每日渠道 GMV')) as { sql: string };
  assert.match(tplJson.sql, /chunk_start/);

  assert.throws(() => readDataCatalog(sampleProject, 'table:missing_tbl'), /Unknown table/);
});

test('buildSchemaCandidates infers detail/summary/dimension tiers and time vs integer chunk columns', () => {
  const candidates = buildSchemaCandidates([
    {
      table: 'orders',
      estimatedRows: 82_400_000,
      sizeMb: 42000,
      tableComment: '线上订单主表',
      columnComments: [
        { column: 'status', comment: '1待支付 2已支付 3已完成' },
        { column: 'amount_cents', comment: '实付金额(分)' },
      ],
      indexes: [
        { name: 'PRIMARY', columns: ['id'], unique: true },
        { name: 'idx_created_at', columns: ['created_at', 'status'], unique: false },
      ],
      columnTypes: { id: 'bigint', created_at: 'datetime', status: 'tinyint' },
    },
    {
      table: 'dws_order_daily',
      estimatedRows: 120_000,
      sizeMb: 35,
      indexes: [{ name: 'PRIMARY', columns: ['dt', 'channel'], unique: true }],
      columnTypes: { dt: 'date', channel: 'varchar' },
    },
    {
      table: 'channels',
      estimatedRows: 120,
      sizeMb: 0.1,
      indexes: [{ name: 'PRIMARY', columns: ['id'], unique: true }],
      columnTypes: { id: 'int', name: 'varchar' },
    },
  ]);

  assert.equal(candidates[0].tier, 'detail');
  assert.equal(candidates[0].estimatedRows, '82.4M');
  assert.deepEqual(candidates[0].suggestedFilterColumns, ['created_at']);
  assert.equal(candidates[0].suggestedChunkColumn, 'created_at');
  assert.equal(candidates[0].suggestedChunkMode, 'time');
  assert.equal(candidates[0].tableComment, '线上订单主表');
  assert.match(candidates[0].suggestedSummary, /线上订单主表.*42000MB/);
  assert.match(candidates[0].suggestedNotes ?? '', /Indexes: PRIMARY\(id\)/);
  assert.match(candidates[0].suggestedNotes ?? '', /Columns: status\(1待支付 2已支付 3已完成\); amount_cents\(实付金额\(分\)\)/);

  assert.equal(candidates[1].tier, 'summary');
  assert.equal(candidates[1].suggestedChunkColumn, 'dt');
  assert.equal(candidates[1].suggestedChunkMode, 'time');

  assert.equal(candidates[2].tier, 'dimension');
  assert.deepEqual(candidates[2].suggestedFilterColumns, []);
  assert.equal(candidates[2].suggestedChunkColumn, 'id');
  assert.equal(candidates[2].suggestedChunkMode, 'integer');
});

test('buildSchemaCandidates recognizes indexed Unix epoch integer time columns on large detail tables', () => {
  const candidates = buildSchemaCandidates([
    {
      table: 'logs',
      estimatedRows: 92_600_000,
      sizeMb: 68_000,
      indexes: [
        { name: 'PRIMARY', columns: ['id'], unique: true },
        { name: 'idx_createat_username', columns: ['created_at', 'username'], unique: false },
        { name: 'idx_logs_username', columns: ['username'], unique: false },
      ],
      columnTypes: { id: 'bigint', created_at: 'bigint', username: 'varchar' },
    },
  ]);

  assert.equal(candidates[0].tier, 'detail');
  assert.equal(candidates[0].suggestedChunkColumn, 'created_at');
  assert.equal(candidates[0].suggestedChunkMode, 'integer');
  assert.deepEqual(candidates[0].suggestedFilterColumns, ['created_at', 'id']);
});
