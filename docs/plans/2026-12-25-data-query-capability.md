# 数据查询能力增强（方案 B：证据分阶 + 结果表 + 分析工具）实施计划

> **执行者必读：** 建议逐步骤执行，每个步骤完成后验证再进入下一步。所有路径相对仓库根 `ops-prototype/`。

**目标：** 让诊断 Agent 拉得更多（结构化结果表不受 8KB 截断）、算得动（对已有证据二次过滤/聚合/对比）、记得住（追问轮可按 id 复用完整结果）。

**架构：** 不动 `ops_collect` 单工具分发协议；新增「结构化结果表」作为证据的完整 payload（内联持久化在 `run.events`，单条 ≤256KB）；新增独立只读工具 `ops_analyze` 做filter / aggregate / compare 纯函数变换，结果作为新证据回流，报告引用链不变。

**技术栈：** TypeScript + zod（契约单一源）、Node 原生（无新增 npm 依赖）、node:test。

**已确认的决策（来自用户）：**

| 决策 | 结论 |
|------|------|
| 优先痛点 | B1 证据被截断 / B3 SQL 6KB 太小 / B2 拉到数据算不了 |
| 方案范围 | B（证据分阶 + 结果表 + 分析工具）；不拆 collect 工具；不新增 Prometheus/Loki（可作后续计划） |
| 完整 payload 持久化 | `state.json` 内联，单条上限 256KB |
| 前端 | 本轮不做，仅后端；前端只需在证据详情里排除 `table` 字段 |
| 分析工具 | 独立工具 `ops_analyze`，三类变换 filter / aggregate / compare |

---

## 1. 需求理解

**核心目标：** 解决"结果被截断、拉到数据算不了"两个痛点，让 Agent 具备运行时按需查询 + 二次分析能力。

**功能范围：**
- 结构化结果表：采集器可返回 `{ columns, rows, truncated, note }` 表格 payload，替代"字符串 + 8KB 截断"。
- 证据分阶：每条证据同时持有「给模型看的摘要 excerpt」与「宿主保留的完整 table」。
- 分析工具：`ops_analyze` 对结果表执行 filter / aggregate / compare，输出仍是结果表（可链式）。
- SQL 预算提升：`sql_query` / `database_read` 的字节上限提升，完整表保留 256KB，模型看到的摘要提升到 20KB。
- 按需展开：collect 侧新增 `evidence_read` 操作，按 evidence id 分页/选列读取完整表。
- 追问轮复用：追问时把「可用结果表清单」注入 prompt，模型可基于旧表继续分析而不重查。

**约束条件：**
- 严格遵守 `ARCHITECTURE.md` §1 依赖矩阵与 §2.3 扩展点清单；不新增运行时依赖。
- `ops_analyze` 与 `evidence_read` 均为只读；`ops_analyze` 不访问任何资源，只做纯函数变换。
- 诊断 Agent 不设轮次 / 调用次数 / 金额上限（用户既定要求，见记忆 `unlimited-diagnostic-budget`）。
- 单条完整 table ≤256KB；超出按行二分裁剪并标记 `truncated`。

**隐含需求：**
- 两个引擎（Claude / CodeAI）都必须装配新工具，行为一致。
- 证据脱敏（`redaction.ts`）必须同时作用于 excerpt 与 table，且先脱敏后裁剪。
- 旧 run 数据兼容：无 `table` 字段的证据按现状工作，`evidence_read` / `ops_analyze` 对其返回明确错误。
- 本轮不做前端新组件，不新增 locale key。

---

## 2. 现状分析

### 可复用资源

| 资源 | 路径 | 复用方式 |
|------|------|---------|
| zod 契约单一源 | `src/shared/contracts.ts` | 新增 `resultTable` / `analyzeInput` / `ANALYZE_ACTIONS`，扩展 `Evidence` 与 `toolInput` |
| Collector 接口 | `src/server/collectors/types.ts` | 扩展 `collect` 返回类型允许 `ResultTable` |
| `boundSqlResult` | `src/server/collectors/sql.ts:22-37` | 改造为输出 `ResultTable`，复用其裁剪循环 |
| Grafana `normalizeFrames` | `src/server/collectors/grafana.ts:57-85` | 改造为输出 `ResultTable`（wide 格式，时间为首列） |
| `excerpt` / `redact` | `src/server/redaction.ts` | table 渲染与脱敏复用 |
| `evidenceLimitFor` | `src/server/collectors/index.ts:23-25` | 保留，作为 excerpt 预算来源 |
| `buildConversationContext` | `src/server/conversationContext.ts` | 扩展返回 `tables` 清单给追问 prompt |
| CodeAI 引擎工具装配 | `src/server/codeaiAgent.ts:62-75,151,154` | 追加 `ops_analyze` 工具与 toolGate 放行 |
| Claude 引擎 MCP 工具 | `src/server/agent.ts:79-81,83,91` | 追加 `analyze` 工具与放行 |
| `architecture.test.ts` 注册表契约 | `src/server/architecture.test.ts` | 补 `evidence_read` 与 analyze 契约断言 |

### 需修改的现有文件

| 文件 | 修改内容 | 影响范围 |
|------|---------|---------|
| `src/shared/contracts.ts` | 新增 `resultColumn` / `resultTable` / `ANALYZE_ACTIONS` / `analyzeFilter` / `analyzeInput` / `ANALYZE_TOOL_NAME` / `EVIDENCE_TABLE_MAX_BYTES`；`TOOL_OPERATIONS` 加 `evidence_read`；`toolInput` 加 `evidenceId` / `offset` / `columns`；`Evidence` 加 `table?` | 高 |
| `src/server/collectors/types.ts` | `collect` 返回类型改为 `Promise<string \| ResultTable>` | 中 |
| `src/server/collectors/sql.ts` | `boundSqlResult` 改为返回 `ResultTable`；`SQL_RESULT_MAX_BYTES` 提至 48000；新增 `evidenceMaxBytes: 20000`；`describe` / `describeTool` 预算文案同步 | 高 |
| `src/server/collectors/grafana.ts` | `grafana_query` 输出改为 `ResultTable`（时间列 + 各 series 数值列） | 中 |
| `src/server/diagnosis.ts` | collect 回调支持 ResultTable 分阶与 `evidence_read` 本地分支；新增 `analyze` 回调；`AgentRunOptions` 注入 | 高 |
| `src/server/agent.ts` | `AgentRunOptions` 加 `analyze`；Claude 引擎注册 `analyze` MCP 工具并放行 | 中 |
| `src/server/codeaiAgent.ts` | 注册 `ops_analyze`；`ALLOWED_TOOL_NAMES` 与 toolGate 放行 | 中 |
| `src/server/prompts.ts` | 追问 prompt 加「可用结果表清单」；系统提示词加 analyze 指南 | 中 |
| `src/server/scenarios.ts` | 各场景文案提及结果表与 analyze（仅文案，不加分支） | 低 |
| `src/server/conversationContext.ts` | `ConversationContext` 加 `tables` 清单 | 中 |
| `src/client/trace.ts` | 无需改动（只读 `excerpt`），仅新增用例锁定"不读 table" | 低 |
| `src/server/runEvents.ts` | SSE 发布 `evidence` 事件时剔除 `table` 字段（前端不用，避免每条推 256KB） | 低 |
| `src/server/architecture.test.ts` | fixtures 与断言补 `evidence_read`、analyze 契约 | 中 |

### 参考实现

- **`collectors/http.ts`**：最新采集器范式（`describe` / `describeTool` 写法、`evidenceMaxBytes` 声明、错误文案风格）。
- **`collectors/sql.ts` 的 `boundSqlResult`**：有界结果信封 + 截断标记 + 行数裁剪循环，直接改造为 ResultTable。
- **`codeaiAgent.ts` 的 `ops_collect` 装配**：`tools` 数组、`toolGate`、`allowedTools` 三处联动，`ops_analyze` 照抄。

---

## 3. 方案设计

### 架构概览

```plantuml
@startuml
rectangle "模型" as M
rectangle "ops_collect\n(既有, 31 ops)" as C
rectangle "ops_analyze\n(新, filter|aggregate|compare)" as A
rectangle "evidence_read\n(新 op, 按需展开)" as R
rectangle "diagnosis.ts\ncollect/analyze 回调\n证据登记" as D
rectangle "run.events\nEvidence{excerpt, table?}" as E
rectangle "Collectors\nsql / grafana / ..." as COL
rectangle "analysis.ts\n纯函数变换" as F

M --> C : operation+args
M --> A : evidenceId + transform
M --> R : evidenceId + offset/columns
C --> COL : collect()
COL --> D : string | ResultTable
D --> E : excerpt(预算) + table(≤256KB)
R --> D : 读 E 中的 table
A --> F : 读 E 中的 table
F --> D : 变换结果 → 新证据
D --> M : 返回 excerpt
@enduml
```

### 核心数据契约（zod 单一源，写入 `src/shared/contracts.ts`）

```ts
export const EVIDENCE_TABLE_MAX_BYTES = 256 * 1024;

const resultCell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const resultColumn = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(['string', 'number', 'boolean', 'time', 'null']),
}).strict();
export const resultTable = z.object({
  columns: z.array(resultColumn).min(1).max(64),
  rows: z.array(z.array(resultCell).max(64)).max(5000),
  truncated: z.boolean(),
  note: z.string().max(1000).optional(),
}).strict();
export type ResultTable = z.infer<typeof resultTable>;

export const ANALYZE_ACTIONS = ['filter', 'aggregate', 'compare'] as const;
export type AnalyzeAction = typeof ANALYZE_ACTIONS[number];

const analyzeColumn = z.string().min(1).max(200);
export const analyzeFilter = z.object({
  field: analyzeColumn,
  op: z.enum(['=', '!=', '>', '>=', '<', '<=', 'contains', 'notContains', 'in', 'isNull', 'notNull']),
  value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]).optional(),
}).strict();
export const analyzeMetric = z.object({
  column: analyzeColumn.optional(),
  fn: z.enum(['count', 'sum', 'avg', 'min', 'max', 'p50', 'p90', 'p99']),
  as: z.string().min(1).max(200).optional(),
}).strict();
export const analyzeInput = z.object({
  evidenceId: z.uuid().describe('Evidence id of a result table returned by a previous collect or analyze call'),
  action: z.enum(ANALYZE_ACTIONS),
  filters: z.array(analyzeFilter).max(20).optional(),
  groupBy: z.array(analyzeColumn).max(8).optional(),
  metrics: z.array(analyzeMetric).max(12).optional(),
  orderBy: z.array(z.object({ column: analyzeColumn, direction: z.enum(['asc', 'desc']) }).strict()).max(3).optional(),
  limit: z.number().int().min(1).max(5000).default(500),
}).strict();
export type AnalyzeInput = z.infer<typeof analyzeInput>;
export const ANALYZE_TOOL_NAME = 'mcp__ops_diagnostic__analyze';
```

`toolInput` 新增三个字段（`evidence_read` 专用，均 `.optional()`，由 operation 决定是否必填，缺参在 collect 回调里给出可读错误）：

```ts
evidenceId: z.string().trim().min(1).max(120).describe('For evidence_read: evidence id returned by a previous collect/analyze call').optional(),
offset: z.number().int().min(0).max(1_000_000).describe('For evidence_read: row offset (default 0), page size 200').optional(),
columns: z.array(z.string().trim().min(1).max(200)).max(64).describe('For evidence_read: optional column selection').optional(),
```

`Evidence` 类型扩展：

```ts
export type Evidence = { id: string; resourceId?: string; operation: ToolInput['operation']; at: string; excerpt: string; table?: ResultTable };
```

`DiagnosticEvent` 的 `evidence` 事件类型是 `{ type: 'evidence'; callId?: string; evidence: Evidence }`，`Evidence` 加 `table?` 后自动透传，无需改事件联合。

### 证据分阶规则（在 `diagnosis.ts` collect 回调实现）

1. **excerpt**：采集器返回 `ResultTable` 时，摘要 = 对该表的紧凑 JSON 渲染（`type: 'time'` 列的 epoch ms 转 RFC 3339 字符串），经 `redact` 脱敏，字节数上限取采集器 `evidenceMaxBytes ?? 8192`；超出在末尾追加 `[OUTPUT TRUNCATED]`。
2. **table**：完整表，字符串单元格经 `redact`（非字符串原样）；整表 JSON 超 `EVIDENCE_TABLE_MAX_BYTES`（256KB）时按行二分反复裁剪直到入预算，发生裁剪则 `truncated = true` 并把省略行数写入 `note`。
3. **非表格输出**：采集器返回纯字符串时保持现状（`excerpt = excerpt(value, limit)`），`table` 为 `undefined`。
4. **顺序**：先脱敏后裁剪，脱敏同时覆盖 excerpt 与 table。
5. `evidence_read` 与 `analyze` 的输出都是结果表，同样适用规则 1–2。

### evidence_read（按需展开）

- 输入：`operation: 'evidence_read'`、`evidenceId`（必填）、`offset`（默认 0）、`columns`（可选）。
- 行为：在**本轮已登记的证据**中按 id 查找；无 `table` 则返回可读错误（"该证据没有结构化结果表（旧版本或非表格采集）"）；返回该表分页视图（固定每页 200 行）+ 选列，作为新的结果表证据登记（可继续被 analyze）。
- 实现位置：**`diagnosis.ts` collect 回调的本地分支**（与 `inventory` 同样方式），不经 Collector 注册表。原因：需要访问本轮证据集合，而 Collector 接口无 run 态参数；扩展接口会牵动全部采集器。
- 连带调整：`architecture.test.ts` 中「`TOOL_OPERATIONS` 被采集器恰好覆盖一次」的断言需把 `evidence_read` 与 `inventory` 同样豁免。

### ops_analyze（分析工具）

- 独立工具，不占用 collect 的 operation enum。
- 入参 `analyzeInput`：`evidenceId` + `action` + 变换参数。
- 宿主从本轮证据取出该表，依次执行 **filter → aggregate → orderBy → limit**，输出新的结果表，登记为 `operation: 'analyze'` 的新证据（`resourceId` 继承源证据）。
- `compare` 动作：对同一表按 `groupBy` 分组后，对每个 `metrics` 计算与"基准组"（`orderBy` 首列 asc 的第一组，或用户通过 `filters` 指定的组）的差异百分比；输出列 = groupBy 列 + 各 metric 的 `value` / `baseline` / `deltaPct`。
- 只读、不访问资源、纯函数；实现放在新模块 `src/server/analysis.ts`。可见范围 = 本轮 run 已登记的证据。
- 两个引擎都必须装配并放行工具闸。

### 追问轮复用

`buildConversationContext` 新增返回 `tables: Array<{ id, operation, resourceId?, at, rows, columns, truncated }>`（仅含有 `table` 的证据，按时间倒序，最多 20 条，列入 `maxEvidenceTotalChars` 预算外、单独 4000 字符预算）。`buildPrompt` 的追问分支追加一段 `Available result tables (analyze or evidence_read them by id instead of re-collecting): [...]`。

### 文件结构

| 动作 | 文件 | 职责 |
|------|------|------|
| 创建 | `src/server/tableOps.ts` | 结果表通用工具：`isResultTable` / `renderTableExcerpt` / `boundTable` / `inferColumns` |
| 创建 | `src/server/tableOps.test.ts` | 行二分裁剪、ISO 时间渲染、ResultTable 判别、脱敏先行 |
| 创建 | `src/server/analysis.ts` | `applyAnalyze(table, input): ResultTable`，实现 filter / aggregate / compare |
| 创建 | `src/server/analysis.test.ts` | 三类变换与错误路径 |
| 修改 | `src/shared/contracts.ts` | 见「核心数据契约」 |
| 修改 | `src/server/collectors/types.ts` | `collect` 返回类型 |
| 修改 | `src/server/collectors/sql.ts` | `boundSqlResult` 输出 ResultTable；预算调整 |
| 修改 | `src/server/collectors/grafana.ts` | `grafana_query` 输出 ResultTable |
| 修改 | `src/server/diagnosis.ts` | 分阶、`evidence_read` 本地分支、`analyze` 回调 |
| 修改 | `src/server/agent.ts` | `AgentRunOptions.analyze`；Claude 引擎注册 analyze 工具 |
| 修改 | `src/server/codeaiAgent.ts` | 注册 `ops_analyze`；放行 |
| 修改 | `src/server/prompts.ts` | 结果表清单段 + analyze 指南 |
| 修改 | `src/server/scenarios.ts` | 场景文案（仅文案） |
| 修改 | `src/server/conversationContext.ts` | `tables` 清单 |
| 创建 | `src/server/runEvents.test.ts` | `sseFrame` 剥离 table、非 evidence 事件原样 |
| 修改 | `src/server/architecture.test.ts` | 断言补 `evidence_read`（与 `inventory` 同款写法）、analyze 契约 |
| 修改 | `src/server/runEvents.ts` | SSE 出口剔除 `table` |
| 修改 | `src/client/trace.test.ts` | 锁定"只用 excerpt" |
| 修改 | `src/server/sqlResult.test.ts` | `boundSqlResult` 断言改为 ResultTable 形态 |
| 修改 | `src/server/collectors/grafana.test.ts` | `grafana_query` 用例改为 ResultTable 断言 |
| 修改 | `src/server/diagnosis.test.ts` | 补分阶 / `evidence_read` / analyze / 两引擎装配断言 |
| 修改 | `src/server/conversationContext.test.ts` | 补 `tables` 清单与预算断言 |
| 修改 | `src/server/prompts.test.ts` | 补结果表清单与 analyze 指南断言 |
| 修改 | `src/server/codeaiAgent.test.ts` | 补 `ops_analyze` 注册与放行断言 |
| 修改 | `src/server/architecture.test.ts` | fixtures 与断言补 `evidence_read`、analyze 契约；覆盖一次断言豁免 |

---

## 4. 实施步骤

### 步骤 1：契约层（zod 单一源）
- **目标：** 定义 ResultTable、analyzeInput、新字段与新常量。
- **文件：** 修改 `src/shared/contracts.ts`
- **产出：** 新增 `EVIDENCE_TABLE_MAX_BYTES`、`resultColumn`、`resultTable`、`ResultTable`、`ANALYZE_ACTIONS`、`analyzeFilter`、`analyzeMetric`、`analyzeInput`、`AnalyzeInput`、`ANALYZE_TOOL_NAME`；`TOOL_OPERATIONS` 追加 `'evidence_read'`；`toolInput` 追加 `evidenceId` / `offset` / `columns`；`Evidence` 追加 `table?: ResultTable`。
- **注意：** `TOOL_OPERATIONS` 加项后 `architecture.test.ts` 的「恰好覆盖一次」断言会立即失败，这是预期的，在步骤 10 修复；本步骤只跑 typecheck。
- **验证：** `pnpm typecheck` 通过；`node --import tsx -e "import('./src/shared/contracts.ts').then(m=>console.log(m.resultTable.parse({columns:[{name:'a',type:'number'}],rows:[[1]],truncated:false}).rows.length))"` 输出 `1`。

### 步骤 2：结果表通用工具
- **目标：** 实现结果表的判别、摘要渲染、有界裁剪。
- **文件：** 创建 `src/server/tableOps.ts`、`src/server/tableOps.test.ts`
- **产出：**
  - `isResultTable(value: unknown): value is ResultTable` —— 用 `resultTable.safeParse` 判别。
  - `renderTableExcerpt(table: ResultTable, maxBytes: number): string` —— 紧凑 JSON；`type:'time'` 列的 number 转 `new Date(ms).toISOString()`；整体 `redact`；超限末尾加 `\n[OUTPUT TRUNCATED]`（与 `redaction.ts` 的 `excerpt` 标记一致）。
  - `boundTable(table: ResultTable, maxBytes = EVIDENCE_TABLE_MAX_BYTES): ResultTable` —— 字符串单元格 `redact`；`JSON.stringify` 超限时循环 `kept = kept.slice(0, floor(kept.length/2))`，累计 `omitted`；最终 `truncated = 原值 || omitted > 0`，`omitted > 0` 时 `note = \`omittedRows=${omitted}; ${原 note ?? ''}\`.slice(0, 1000)`。
  - `inferColumns(rows: Record<string, unknown>[]): resultColumn[]` —— 按**首行非空值**推断类型（`number` → number；`boolean` → boolean；其余 string），空列记 `null`；列数 >64 时只保留前 64 列并在 note 标注。
- **测试用例（必须写入）：**
  - `renderTableExcerpt` 对 `type:'time'` 列输出 ISO 字符串；超过 maxBytes 时末尾含 `[OUTPUT TRUNCATED]`。
  - `boundTable` 输入 1000 行、maxBytes 设小值，结果 `truncated===true`、`note` 含 `omittedRows=`、`JSON.stringify(result).length <= maxBytes`。
  - `boundTable` 对含 `"password=abc"` 的字符串单元格输出 `[REDACTED]`。
  - `inferColumns` 对 `[{a:1,b:'x',c:true,d:null}]` 推断出 number/string/boolean/null。
- **验证：** `node --import tsx --test src/server/tableOps.test.ts` 全部通过。

### 步骤 3：Collector 接口允许返回 ResultTable
- **目标：** 让采集器可以返回结构化表。
- **文件：** 修改 `src/server/collectors/types.ts`
- **产出：** `collect(...)` 返回类型改为 `Promise<string | ResultTable>`；从 `../../shared/contracts.js` 导入 `type ResultTable`。文件头注释补一句"返回 ResultTable 时诊断层按分阶规则生成 excerpt 与完整 table"。
- **验证：** `pnpm typecheck` 通过（此时 `collectRemote` 返回类型跟随变为 `Promise<string | ResultTable>`，`diagnosis.ts:168` 赋值给 `value: unknown` 无需改）。

### 步骤 4：SQL 采集器输出 ResultTable 并提升预算
- **目标：** 解决 B3：SQL 结果从 6KB 字符串升级为完整表 + 更大摘要。
- **文件：** 修改 `src/server/collectors/sql.ts`、`src/server/sqlResult.test.ts`
- **产出：**
  - `SQL_RESULT_MAX_BYTES` 从 6000 改为 48000（完整表预算，仍远低于 256KB）。
  - 新增 `sqlCollector.evidenceMaxBytes: 20000`（模型看到的摘要上限）。
  - `boundSqlResult(rawRows, maxBytes = SQL_RESULT_MAX_BYTES): ResultTable`：`rows` 为对象数组时经 `inferColumns` 得列定义，再把每行映射为数组；内部裁剪循环改为产出 `ResultTable`（`columns / rows / truncated / note`），`RESULT_NOTE` 文案改为"Results are capped at 500 rows, about 48000 bytes and 15s per statement; the model sees a 20KB excerpt, the full table is kept and can be paged with evidence_read or analyzed with ops_analyze. When truncated is true, aggregate in SQL or narrow the time range; never infer totals from truncated rows."
  - `describe` / `describeTool` 中 "about 6000 bytes" 改为 "about 48000 bytes (20KB excerpt)"，并追加一句"Full result tables can be re-read with evidence_read and transformed with ops_analyze instead of re-querying."
- **测试用例：** 既有 `sqlResult.test.ts` 的断言从解析 JSON 字符串改为直接断言 `ResultTable` 对象（`columns[0].name==='id'`、`truncated`、`omittedRows` 进 `note`）；新增用例"超过 maxBytes 时按行二分且 truncated 为 true"。
- **验证：** `node --import tsx --test src/server/sqlResult.test.ts` 通过；`grep -n "6000" src/server/collectors/sql.ts` 无输出。

### 步骤 5：Grafana 采集器输出 ResultTable
- **目标：** 时序数据结构化，可被 analyze。
- **文件：** 修改 `src/server/collectors/grafana.ts`、`src/server/collectors/grafana.test.ts`
- **产出：** `grafana_query` 返回值改为 `ResultTable`：首列 `{ name: 'time', type: 'time' }`，后续每 series 一列（`name` = series.name，`type: 'number'`）；行按时间戳对齐（缺失点填 `null`），最多 `MAX_POINTS_PER_SERIES` 行；`truncated` 取 `normalizeFrames` 的 truncated；`note` 记录 `series=N, pointsPerSeries<=200`。`normalizeFrames` 签名与行为不变（仍返回 `{series, truncated}`），只在其后做转换，减少对既有测试的破坏。`grafana_status` / `grafana_read` 仍返回字符串 JSON。
- **测试用例：** 新增"normalizeFrames 结果转 ResultTable 后首列为 time、series 名成列、缺失点为 null"；既有 `grafana.test.ts` 中针对 `grafana_query` 输出的用例改为 ResultTable 断言。
- **验证：** `node --import tsx --test src/server/collectors/grafana.test.ts` 通过。

### 步骤 6：诊断层证据分阶与 evidence_read
- **目标：** 打通 B1：结果表不丢、摘要可读、可按需展开。
- **文件：** 修改 `src/server/diagnosis.ts`、`src/server/diagnosis.test.ts`
- **产出：**
  - 导入 `isResultTable` / `renderTableExcerpt` / `boundTable`（from `./tableOps.js`）与 `EVIDENCE_TABLE_MAX_BYTES`。
  - collect 回调中 `inventory` 分支旁新增 `case 'evidence_read'`：取 `input.evidenceId`，在 `run.events` 过滤出的 evidence 列表中查找；找不到 → `throw new Error('evidence not found in this run; pass an evidence id from a previous collect result')`；找到但无 `table` → `throw new Error('that evidence has no result table (legacy or non-tabular collection)')`；否则 `offset = input.offset ?? 0`，`page = table.rows.slice(offset, offset + 200)`，`columns` 选列时按名过滤列与单元格；产出新 `ResultTable`（`truncated = offset + 200 < table.rows.length`，note 写 `rows ${offset}-${offset+page.length} of ${table.rows.length}`）。
  - 证据登记处改为：
    ```ts
    const limit = evidenceLimitFor(input.operation) ?? 8192;
    let excerptText: string; let table: ResultTable | undefined;
    if (isResultTable(value)) { table = boundTable(value); excerptText = renderTableExcerpt(table, limit); }
    else excerptText = excerpt(value, limit);
    const evidence: Evidence = { id: randomUUID(), at: eventTime(), operation: input.operation, resourceId: input.resourceId, excerpt: excerptText, ...(table ? { table } : {}) };
    ```
  - `collectRemote` 抛错路径不变。
- **测试用例（必须写入 `diagnosis.test.ts`）：**
  - "collect returning a ResultTable keeps the full table on evidence and a bounded excerpt"：用假 collect 返回 `{columns:[{name:'n',type:'number'}],rows:[[1],[2]],truncated:false}`，断言 `evidence.table.rows.length===2` 且 `excerpt` 含 `"n"`。
  - "evidence_read pages a previous result table by evidence id"：第一轮 collect 返回 250 行表，第二轮 collect 以 `operation:'evidence_read', evidenceId:<id>, offset:200` 调用，断言返回证据 `table.rows.length===50`、`truncated===false`、`excerpt` 含 `rows 200-250 of 250`。
  - "evidence_read on an evidence without table returns an actionable error"：断言 collect 返回字符串以 `Collection failed for evidence_read:` 开头且含 `no result table`。
- **验证：** `node --import tsx --test src/server/diagnosis.test.ts` 通过。

### 步骤 7：分析模块（ops_analyze 核心）
- **目标：** 解决 B2：对结果表做纯函数变换。
- **文件：** 创建 `src/server/analysis.ts`、`src/server/analysis.test.ts`
- **产出：** `export function applyAnalyze(table: ResultTable, input: AnalyzeInput): ResultTable`
  - 内部先把列数组转为行对象 `Record<string, cell>` 便于按名操作；列不存在 → `throw new Error(\`column "${name}" not found; available: ${names.join(', ')}\`)`。
  - **filter**：对每个 `filters` 逐行求值（`in` 的 value 为字符串数组；`isNull` / `notNull` 忽略 value；数值比较把单元格 `Number()` 转换，NaN 视为不匹配；`contains` 仅对字符串）。无 `filters` 时原样返回（仍经 boundTable）。
  - **aggregate**：需要 `groupBy`（可为空数组表示整体聚合）与 `metrics`；`count` 不需要 column；`sum/avg/min/max` 对数值列忽略非数值单元格；`p50/p90/p99` 用最近秩法（排序后 `ceil(p*n)-1`）；输出列 = `groupBy` 列 + 每个 metric 一列（名取 `as ?? \`${fn}_${column ?? 'rows'}\``）。
  - **compare**：需要 `groupBy` 与 `metrics`；按 groupBy 分组后，基准组 = `orderBy` 首列 asc 的第一组（无 orderBy 时取分组字典序第一组）；每个 metric 输出三列 `${name}` / `${name}_baseline` / `${name}_deltaPct`（`deltaPct = baseline === 0 ? null : round((value - baseline) / baseline * 10000) / 100`）。
  - 公共尾部：`orderBy`（按列名，number 列数值排序、time 列按数值、其余字符串比较）→ `limit` 截断（超出置 `truncated = true`，note 记 `omittedRows`）→ `boundTable`。
  - 导出 `describeAnalyzeTool(): string`（工具描述，纯文本，列出三类 action、参数语义与"evidenceId 必须来自本轮 collect/analyze 结果；只能引用有 result table 的证据"）。
- **测试用例（必须写入）：**
  - filter `status = 'error'` 只保留匹配行。
  - aggregate `groupBy=['region'], metrics=[{fn:'count'},{fn:'avg',column:'latency',as:'avg_latency'}]` 输出每 region 一行且 avg 正确。
  - compare 以字典序首组为基准，输出 `_baseline` 与 `_deltaPct` 列，基准组自身 `deltaPct===0`。
  - 列不存在抛错且信息含可用列名。
  - `limit` 小于结果行数时 `truncated===true`。
- **验证：** `node --import tsx --test src/server/analysis.test.ts` 通过。

### 步骤 8：引擎装配（Claude + CodeAI）
- **目标：** 两个引擎都能调用 `ops_analyze`。
- **文件：** 修改 `src/server/agent.ts`、`src/server/codeaiAgent.ts`、`src/server/diagnosis.ts`、`src/server/codeaiAgent.test.ts`
- **产出：**
  - `agent.ts` 的 `AgentRunOptions` 加 `analyze?: (input: AnalyzeInput) => Promise<string>`；Claude 引擎在 `createSdkMcpServer` 的 `tools` 数组追加 `tool('analyze', describeAnalyzeTool(), analyzeInput.shape, async input => ({ content: [{ type: 'text', text: await analyze(input) }] }))`；`allowedTools` 加 `ANALYZE_TOOL_NAME`；`canUseTool` 放行 `ANALYZE_TOOL_NAME`。`analyze` 未提供时不注册该工具（测试用的假 agent 不受影响）。
  - `codeaiAgent.ts` 的 `tools` 数组追加 `{ name: 'ops_analyze', description, inputSchema: ANALYZE_INPUT_JSON_SCHEMA, readOnly: true, execute }`，execute 按 `ctx.sessionId` 取 `this.analyzers.get(sessionId)`；`AgentHost` 构造同 `collectors` 新增 `analyzers` Map；`run()` 里 `registerSession` 同时 `this.analyzers.set(id, analyze)`，finally 中删除；`toolGate` 放行 `'ops_analyze'`；`ALLOWED_TOOL_NAMES` 加 `'ops_analyze'`。
  - `contracts.ts` 追加 `export const ANALYZE_INPUT_JSON_SCHEMA = jsonSchemaOf(analyzeInput);`（若步骤 1 未加）。
  - `diagnosis.ts` 在 `agent.run({...})` 的参数里追加 `analyze: async raw => {...}`：`analyzeInput.safeParse(raw)` 失败 → 返回 `Invalid analyze input: ...`；在 `run.events` 中找 `evidenceId` 对应证据且需有 `table`，否则返回可读错误；`value = applyAnalyze(evidence.table, parsed.data)`；登记为 `operation: 'analyze'`、`resourceId` 继承源证据的新 Evidence（复用步骤 6 的分阶逻辑，抽成局部函数 `registerEvidence(operation, resourceId, value)`），emit `tool_start`（operation `'analyze'`）与 `evidence` 事件；返回 `JSON.stringify(evidence)`。
  - `ToolInput['operation']` 类型需包含 `'analyze'`：在 `contracts.ts` 用 `z.enum([...TOOL_OPERATIONS, 'analyze'])` 定义 `evidenceOperation`，`Evidence.operation` 改用该类型（`DiagnosticEvent.tool_start` 等保持 `ToolInput['operation']`，`'analyze'` 不走 tool_input 校验，由 analyze 回调自行 emit）。
- **测试用例：** `codeaiAgent.test.ts` 新增"ops_analyze is registered and allowed by the tool gate"（断言 `toolGate('ops_analyze').behavior==='allow'`、`'Bash'` 为 deny）；`diagnosis.test.ts` 新增"analyze callback registers a new evidence with operation analyze and inherits resourceId"。
- **验证：** `pnpm typecheck` 通过；`node --import tsx --test src/server/codeaiAgent.test.ts src/server/diagnosis.test.ts` 通过。

### 步骤 9：提示词与追问上下文
- **目标：** 让模型知道有表可复用、有分析工具可用。
- **文件：** 修改 `src/server/prompts.ts`、`src/server/conversationContext.ts`、`src/server/scenarios.ts`、`src/server/prompts.test.ts`、`src/server/conversationContext.test.ts`
- **产出：**
  - `conversationContext.ts`：`ConversationContext` 加 `tables: Array<{ id: string; operation: string; resourceId?: string; at: string; rows: number; columns: string[]; truncated: boolean }>`；`buildConversationContext` 从 `allEvidence` 过滤 `table` 存在者，按 `at` 倒序取前 20 条映射；`CONVERSATION_BUDGET` 加 `maxTables: 20`。
  - `prompts.ts`：`PromptInput` 加 `tables: ConversationContext['tables']`；追问分支在 `Recent evidence` 段之后追加 `${tables.length ? \` Available result tables (use ops_analyze or evidence_read by id instead of re-collecting): ${JSON.stringify(input.tables)}.\` : ''}`；`agentSystemPrompt` 在 `${toolPolicyGuide()}` 之后追加固定句 `ANALYZE_GUIDE`（常量：`When a collect or analyze result is a result table, you can call the analyze tool with its evidence id to filter rows, compute aggregates (count/sum/avg/min/max/p50/p90/p99 grouped by any column) or compare groups against a baseline, and evidence_read to page a large table; prefer analyzing an existing table over re-running the same query.`）。
  - `diagnosis.ts` 的 `buildPrompt({...})` 调用补 `tables: context.tables`。
  - `scenarios.ts`：`DATA.modeRules` 追加一句"For multi-step questions, keep intermediate results as tables and refine them with the analyze tool instead of issuing near-duplicate SQL."；`GENERAL.modeRules` 追加"Use the analyze tool to aggregate or compare collected tables before drawing conclusions."。仅追加文案，不加分支。
- **测试用例：** `conversationContext.test.ts` 新增"tables list only includes evidence with a result table, newest first, capped at 20"；`prompts.test.ts` 新增"follow-up prompt lists available result tables"与"system prompt mentions the analyze tool for result tables"。
- **验证：** `node --import tsx --test src/server/prompts.test.ts src/server/conversationContext.test.ts` 通过。

### 步骤 10：架构契约测试与 SSE 瘦身
- **目标：** 让 `pnpm verify` 全绿，并避免 256KB 表经 SSE 推给不用它的前端。
- **文件：** 修改 `src/server/architecture.test.ts`、`src/server/runEvents.ts`、`src/server/runEvents.test.ts`（若无则新建）、`src/client/trace.test.ts`
- **产出：**
  - `architecture.test.ts:49` 的断言当前写法是 `assert.deepEqual([...operations, 'inventory'].sort(), [...TOOL_OPERATIONS].sort())`——`inventory` 的"豁免"方式是把它补进采集器操作集合。`evidence_read` 同样是本地分支，照抄改为 `assert.deepEqual([...operations, 'inventory', 'evidence_read'].sort(), [...TOOL_OPERATIONS].sort())`。新增断言"`analyzeInput` 导出且 `ANALYZE_ACTIONS` 为 filter/aggregate/compare"。
  - 新建 `src/server/runEvents.test.ts`：用例"sseFrame strips the result table from evidence events but keeps excerpt"，断言输出字符串不含 `"table"` 且含 excerpt 文本；同时断言非 evidence 事件原样输出。
  - `runEvents.ts`：剥离点放在 **`sseFrame(event)`**（而非 `publish`），因为 `routes/runs.ts:187` 的 SSE 重放路径（`for (const event of run.events) if (event.seq > last) res.write(sseFrame(event))`）也经过它，两处一并覆盖。实现：`const payload = event.type === 'evidence' && event.evidence.table ? { ...event, evidence: ({ table: _table, ...lean } => lean)(event.evidence) } : event;` 然后 `JSON.stringify(payload)`。`run.events` 里仍保留完整 `table`（analyze / evidence_read / 追问上下文都依赖它），只是 SSE 出口不带。`_table` 变量用于绕过 `noUnusedLocals`，与仓库既有解构丢弃风格一致（若无先例则改用 `delete` 拷贝对象上的字段）。
  - 前端无需改动：`trace.ts:87,94` 与 `DiagnosisWorkspace.tsx:264` 只读 `evidence.excerpt`，从不展开整个对象。在 `trace.test.ts` 新增用例"evidence action detail uses excerpt only, table payload is not required"，用带 `table` 的 evidence 事件喂 `buildTrace`，断言产物不含 `columns`/`rows` 字段。
- **验证：** `pnpm verify` 通过（typecheck + arch:guard + test + build）。

### 步骤 11：端到端冒烟（真实引擎可选）
- **目标：** 确认真实链路可用。
- **文件：** 无代码改动。
- **产出：** 启动 `pnpm dev`，在一个配置了 MySQL/PostgreSQL 的项目上以 `data` 模式提问"按天统计最近 7 天订单量并对比周一与周末的差异"；观察 SSE 时间线：出现 `sql_query` 证据（excerpt ≈ 20KB、`table` 存在）、随后出现 `analyze` 证据、报告 `evidenceIds` 同时引用两者。再发追问"只看华东"，预期模型调用 `ops_analyze` 而非重跑 SQL。
- **验证：** 时间线出现 `operation: 'analyze'` 的 `tool_start` 与 `evidence` 事件；追问轮未出现新的 `sql_query`。

---

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对策略 |
|------|--------|------|---------|
| `state.json` 体积膨胀（最坏 ≈ runs × 证据数 × 256KB，30 条 × 20 run ≈ 150MB） | 高 | 高 | 单表 ≤256KB + `MAX_PERSISTED_RUNS` 兜底；风险表明示；若实测超预期，退路是后续把 table 改为 dataDir 落盘文件 + 引用（已与用户确认先内联） |
| `analyze` 的 `compare` 语义（基准组选择）被模型误用 | 中 | 中 | 工具描述明确"基准组 = orderBy 首列 asc 第一组"；输出带 `_baseline` 列让模型可自查；`deltaPct` 为 null 时表示 baseline 为 0 |
| `toolInput` 新增 3 个可选字段后工具描述继续膨胀（B5 未根治） | 中 | 低 | 用户已决定本轮不拆工具；字段 `describe` 写明"For evidence_read"，减少误用 |
| `Evidence.operation` 类型扩展为含 `'analyze'` 波及前端/事件类型 | 中 | 中 | 用独立 `evidenceOperation` 类型，只改 `Evidence.operation`；`DiagnosticEvent.tool_start` 保持原类型，`'analyze'` 由 analyze 回调自行 emit（类型用 `as ToolInput['operation']` 收窄处需加注释） |
| 旧 run（无 table）追问时模型仍尝试 analyze | 中 | 低 | analyze 回调与 evidence_read 均返回可读错误；prompt 的 tables 清单只含有 table 的证据 |
| SQL `evidenceMaxBytes` 提到 20KB 后单次工具返回变大，长会话上下文压力上升 | 中 | 中 | `CONVERSATION_BUDGET.maxEvidenceChars`（16000）在追问轮仍裁剪；CodeAI 引擎 `compactThreshold: 0.95` 已有自动压缩；用户明确不接受轮次/金额上限，不加新限制 |
| `inferColumns` 按首行推断遇到混合类型列 | 中 | 低 | 非数值单元格在聚合时忽略；渲染时统一 `String()`；note 提示类型为推断值 |
| 行二分裁剪导致小表被过度裁剪（如 2 行超限） | 低 | 低 | 循环条件 `kept.length > 0`；极端情况保留 1 行并标 truncated |

---

## 6. 预估工作量

| 步骤 | 工作量 |
|------|--------|
| 1 契约层 | 小 |
| 2 tableOps + 测试 | 中 |
| 3 Collector 接口 | 小 |
| 4 SQL ResultTable | 中 |
| 5 Grafana ResultTable | 中 |
| 6 诊断层分阶 + evidence_read | 大 |
| 7 analysis 模块 + 测试 | 大 |
| 8 两引擎装配 | 中 |
| 9 提示词与上下文 | 中 |
| 10 架构契约测试 + SSE 瘦身 | 小 |
| 11 端到端冒烟 | 小 |
| **总计** | **约 1.5–2 个工作日；新增约 4 文件、修改约 15 文件，无新增依赖** |

---

## 7. 后续可选（本轮不做）

- 方案 C：新增 Prometheus（PromQL）/ Loki（LogQL）只读资源类型，走 §2.1 扩展点清单，可直接复用本轮 ResultTable 分阶。
- B5 根治：按"数据查询 / 主机采集"拆分 collect 工具，缩小 enum。
- 前端可交互表格/图表卡片（需引入 ECharts 并同步 `arch-allowlist.json`，须用户确认）。
