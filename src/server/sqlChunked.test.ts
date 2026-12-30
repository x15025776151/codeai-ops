import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqlChunkedSpecSchema } from '../shared/contracts.js';
import { buildInitialSlices, compileChunkedSql, executeChunkedSql, mergeChunkRows, type ChunkQueryDriver } from './sqlChunked.js';
import type { PlanGuardConfig } from './sqlPlanGuard.js';

const passGuard: PlanGuardConfig = { enabled: true, maxFullScanRows: 500_000, maxEstimatedRows: 2_000_000, maxPgCost: 500_000 };

test('compileChunkedSql enforces read-only guard and compiles dialect placeholders', () => {
  const mysql = compileChunkedSql('SELECT COUNT(*) AS cnt FROM orders WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}};', 'mysql');
  assert.equal(mysql.sql, 'SELECT COUNT(*) AS cnt FROM orders WHERE created_at >= ? AND created_at < ?');
  assert.deepEqual(mysql.bindOrder, ['start', 'end']);

  const pg = compileChunkedSql('SELECT COUNT(*) AS cnt FROM orders WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}}', 'postgresql');
  assert.equal(pg.sql, 'SELECT COUNT(*) AS cnt FROM orders WHERE created_at >= $1 AND created_at < $2');
  assert.deepEqual(pg.bindOrder, ['start', 'end']);

  assert.throws(() => compileChunkedSql('DELETE FROM orders WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}}', 'mysql'), /Only one read-only/);
  assert.throws(() => compileChunkedSql('SELECT COUNT(*) FROM orders WHERE created_at >= {{chunk_start}}', 'mysql'), /chunk_end/);
});

test('buildInitialSlices formats MySQL 5.7 wall-clock timestamps and integer ranges', () => {
  const timeSpec = sqlChunkedSpecSchema.parse({
    sql: 'SELECT COUNT(*) AS c FROM orders WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}}',
    chunkMode: 'time',
    rangeStart: '2026-01-01T00:00:00Z',
    rangeEnd: '2026-01-04T00:00:00Z',
    initialStep: '1d',
  });
  const mysqlSlices = buildInitialSlices(timeSpec, 'mysql');
  assert.equal(mysqlSlices.slices.length, 3);
  assert.equal(mysqlSlices.formatBound(mysqlSlices.slices[0].start), '2026-01-01 00:00:00');
  assert.equal(mysqlSlices.formatBound(mysqlSlices.slices[0].end), '2026-01-02 00:00:00');

  const intSpec = sqlChunkedSpecSchema.parse({
    sql: 'SELECT COUNT(DISTINCT user_id) AS uv FROM orders WHERE user_id >= {{chunk_start}} AND user_id < {{chunk_end}}',
    chunkMode: 'integer',
    rangeStart: 0,
    rangeEnd: 1_000_000,
    initialStep: 250_000,
  });
  const intSlices = buildInitialSlices(intSpec, 'postgresql');
  assert.equal(intSlices.slices.length, 4);
  assert.equal(intSlices.formatBound(intSlices.slices[3].end), 1_000_000);
});

test('mergeChunkRows accurately merges multi-column groupBy with sum/min/max', () => {
  const table = mergeChunkRows(
    [
      [{ channel: 'app', order_cnt: '10', gmv: 100.5, min_amt: 5, max_amt: 20 }],
      [{ channel: 'app', order_cnt: '25', gmv: 250.25, min_amt: 3, max_amt: 50 }, { channel: 'web', order_cnt: 4, gmv: 40, min_amt: 10, max_amt: 10 }],
    ],
    {
      groupBy: ['channel'],
      aggregations: [
        { column: 'order_cnt', op: 'sum' },
        { column: 'gmv', op: 'sum' },
        { column: 'min_amt', op: 'min' },
        { column: 'max_amt', op: 'max' },
      ],
    },
    'merged',
  );
  assert.deepEqual(table.columns.map(c => c.name), ['channel', 'order_cnt', 'gmv', 'min_amt', 'max_amt']);
  assert.deepEqual(table.rows, [
    ['app', 35, 350.75, 3, 50],
    ['web', 4, 40, 10, 10],
  ]);
});

test('executeChunkedSql runs serially, adapts via binary split on chunk timeout, and merges cleanly', async () => {
  const spec = sqlChunkedSpecSchema.parse({
    sql: 'SELECT channel, COUNT(*) AS cnt, SUM(amount) AS total FROM orders WHERE created_at >= {{chunk_start}} AND created_at < {{chunk_end}} GROUP BY channel',
    chunkMode: 'time',
    rangeStart: '2026-01-01 00:00:00',
    rangeEnd: '2026-01-03 00:00:00',
    initialStep: '1d',
    groupBy: ['channel'],
    aggregations: [{ column: 'cnt', op: 'sum' }, { column: 'total', op: 'sum' }],
    cooldownMs: 0,
  });

  let active = 0;
  let maxActive = 0;
  const seenRanges: string[] = [];
  const driver: ChunkQueryDriver = {
    async explainJson() {
      return JSON.stringify({ query_block: { table: { table_name: 'orders', access_type: 'range', key: 'idx_created_at', rows_examined_per_scan: 50_000 } } });
    },
    async listIndexes() { return []; },
    async queryChunk(_sql, params) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const label = `${params[0]}..${params[1]}`;
      seenRanges.push(label);
      try {
        // 模拟第二天整天超时，触发二分拆成两个 12h 片
        if (params[0] === '2026-01-02 00:00:00' && params[1] === '2026-01-03 00:00:00') {
          const err = new Error('Query execution was interrupted, maximum statement execution time exceeded') as Error & { errno?: number };
          err.errno = 3024;
          throw err;
        }
        return [{ channel: 'app', cnt: 100, total: 500 }];
      } finally {
        active -= 1;
      }
    },
  };

  const result = await executeChunkedSql({
    dialect: 'mysql',
    spec,
    driver,
    signal: new AbortController().signal,
    planGuardConfig: passGuard,
  });

  assert.equal(maxActive, 1, 'must execute strictly serially');
  assert.deepEqual(seenRanges, [
    '2026-01-01 00:00:00..2026-01-02 00:00:00',
    '2026-01-02 00:00:00..2026-01-03 00:00:00',
    '2026-01-02 00:00:00..2026-01-02 12:00:00',
    '2026-01-02 12:00:00..2026-01-03 00:00:00',
  ]);
  assert.deepEqual(result.rows, [['app', 300, 1500]]);
  assert.match(result.note ?? '', /chunks=3, adaptiveSplits=1/);
});

test('executeChunkedSql aborts on Chunk #0 EXPLAIN full-scan risk without running any chunks', async () => {
  const spec = sqlChunkedSpecSchema.parse({
    sql: 'SELECT COUNT(*) AS cnt FROM orders WHERE unindexed_col >= {{chunk_start}} AND unindexed_col < {{chunk_end}}',
    chunkMode: 'integer',
    rangeStart: 0,
    rangeEnd: 100_000,
    initialStep: 50_000,
    cooldownMs: 0,
  });
  let chunkCalls = 0;
  const driver: ChunkQueryDriver = {
    async explainJson() {
      return JSON.stringify({ query_block: { table: { table_name: 'orders', access_type: 'ALL', rows_examined_per_scan: 90_000_000 } } });
    },
    async listIndexes() { return [{ name: 'idx_created_at', columns: ['created_at'], unique: false }]; },
    async queryChunk() { chunkCalls += 1; return []; },
  };
  await assert.rejects(
    () => executeChunkedSql({ dialect: 'mysql', spec, driver, signal: new AbortController().signal, planGuardConfig: passGuard }),
    /Blocked by SQL plan guard/,
  );
  assert.equal(chunkCalls, 0);
});

test('executeChunkedSql reports progress when aborted by overall wall-clock TimeoutError and preserves manual cancellation', async () => {
  const spec = sqlChunkedSpecSchema.parse({
    sql: 'SELECT COUNT(*) AS cnt FROM logs WHERE id >= {{chunk_start}} AND id < {{chunk_end}}',
    chunkMode: 'integer',
    rangeStart: 0,
    rangeEnd: 300_000,
    initialStep: 100_000,
    aggregations: [{ column: 'cnt', op: 'sum' }],
    cooldownMs: 0,
  });

  // 模拟外层 AbortSignal.timeout 在第 2 片执行时触发 TimeoutError 并销毁连接
  const timeoutCtrl = new AbortController();
  let calls = 0;
  const driver: ChunkQueryDriver = {
    async explainJson() {
      return JSON.stringify({ query_block: { table: { table_name: 'logs', access_type: 'range', key: 'PRIMARY', rows_examined_per_scan: 100_000 } } });
    },
    async listIndexes() { return []; },
    async queryChunk() {
      calls += 1;
      if (calls === 1) return [{ cnt: 10 }];
      const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      timeoutCtrl.abort(timeoutErr);
      throw new Error('Connection lost');
    },
  };

  await assert.rejects(
    () => executeChunkedSql({ dialect: 'mysql', spec, driver, signal: timeoutCtrl.signal, planGuardConfig: passGuard }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /sql_chunked_query exceeded overall timeout/);
      assert.match(error.message, /completed 1 chunks up to 100000 \(2 remaining, adaptiveSplits=0\)/);
      return true;
    },
  );

  // 手动取消应保留取消原因而不是包装成超时
  const cancelCtrl = new AbortController();
  cancelCtrl.abort(new Error('User cancelled'));
  await assert.rejects(
    () => executeChunkedSql({ dialect: 'mysql', spec, driver, signal: cancelCtrl.signal, planGuardConfig: passGuard }),
    /User cancelled/,
  );
});
