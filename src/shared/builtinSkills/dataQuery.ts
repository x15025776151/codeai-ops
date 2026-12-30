import type { BuiltinSkill } from './types.js';

const DATA_MODES = ['data'] as const;
const DB_RESOURCES = [{ kind: 'mysql' }, { kind: 'postgresql' }] as const;

export const DATA_QUERY_SKILLS: readonly BuiltinSkill[] = [
  {
    id: 'builtin-large-table-safe-aggregation',
    name: 'large-table-safe-aggregation',
    description: '千万/亿级大表运营统计、跨周/跨月汇总、防 SQL 超时、分片聚合与口径核对 / large-table safe aggregation',
    operations: ['database_read', 'sql_query', 'sql_chunked_query', 'repo_search', 'repo_read'],
    modes: DATA_MODES,
    resources: DB_RESOURCES,
    content: `## Goal
Answer operational and business analytics questions over large (10M-100M+ rows) direct online OLTP MySQL/PostgreSQL tables accurately and without causing query timeouts or production load spikes.

## Workflow
1. **Check semantics & templates first**: If the prompt includes a project data catalog, call \`data_catalog_read\` for any matching template, metric definition, or table constraint before writing SQL. If a verified summary table (\`preferredSummaryTable\`) covers the question, query the summary table instead of the raw detail table.
2. **Verify schema, sizes & indexes**: Run \`database_read\` \`tables\` (and \`SHOW INDEX FROM <table>\` or \`pg_indexes\` via \`sql_query\` when needed) to identify table sizes and indexed time/ID columns. Only read repository code (\`repo_search\` / \`repo_read\`) when enum meanings, status filters, currency units (cents vs yuan), or soft-delete rules are unclear.
3. **Never blindly scan multi-week/multi-month detail tables in one \`sql_query\`**:
   - \`sql_query\` enforces an automatic \`EXPLAIN\` cost guard and will block large full/range scans before execution.
   - For multi-day or multi-month totals over large tables, use \`sql_chunked_query\` with a half-open indexed range \`WHERE col >= {{chunk_start}} AND col < {{chunk_end}}\` and initial step \`1d\` (or \`6h\` for ultra-hot tables, or integer PK batch like \`500000\`). It executes **serially with cooldown and automatic half-splitting on timeout**, protecting the online database.
4. **Merge math rules**:
   - Additive metrics (\`COUNT(*)\`, \`SUM(x)\`, \`MIN(x)\`, \`MAX(x)\`): pass matching \`groupBy\` and \`aggregations\` (\`sum\` for both COUNT and SUM, \`min\`, \`max\`).
   - \`AVG(x)\` or conversion rates: return numerator (\`SUM(x)\`) and denominator (\`COUNT(x)\`) per chunk, merge both with \`sum\`, then compute the ratio accurately with \`analyze\` or in the final report.
   - Non-additive metrics (\`COUNT(DISTINCT user_id)\`, multi-day retention): NEVER sum daily distinct counts across days. Either (a) shard by an indexed \`user_id\` integer range (\`chunkMode: "integer"\`) so buckets are mathematically disjoint and exact, or (b) query a pre-aggregated summary table, or (c) report daily trend and explicitly state in \`gaps\` why cross-period exact deduplication is unsafe on the direct OLTP table.
5. **MySQL 5.7 compatibility**: MySQL 5.7 does NOT support CTEs (\`WITH ...\`) or window functions (\`OVER (...)\`). If a query fails with syntax error near \`WITH\` or \`OVER\`, rewrite using derived tables / subqueries and \`GROUP BY\`.

## Synthesize Findings
State exact numbers first (with compact GFM Markdown tables for grouped/trend results), followed by explicit metric definitions (time range, timezone, status/test-account filters, units, deduplication rule) in \`summary\` and \`gaps\`. Cite the \`sql_query\` / \`sql_chunked_query\` / \`analyze\` evidence IDs. Do not propose code or schema changes.`,
  },
];
