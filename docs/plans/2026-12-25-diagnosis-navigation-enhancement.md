# 诊断导航层增强（仓库地图）实施计划

> **执行者必读：** 建议逐步骤执行，每个步骤完成后验证再进入下一步。所有路径相对仓库根 `ops-prototype/`。

**目标：** 消除诊断 Agent「逐层爬目录」与「CBM 图查询不可读被弃用」两大导航浪费，让 Agent 首轮即拿到可用的仓库结构地图，直达关键代码。

**架构：** 三处增强，均不改工具协议与架构分层——① `inventory` 附带每个仓库的顶层目录摘要（含 CBM 可用性提示）；② `repo_list` 支持 `listDepth` 参数（1–3 层一次列出）；③ `repo_architecture` 支持 `aspect` 与 `argument`（目录前缀）参数并把输出重构为「模型可读摘要」（剥 qn 前缀、top-N、带下一步指引）；`repo_trace` 输出同理重构。

**技术栈：** TypeScript + zod（契约单一源）、Node 原生（无新增 npm 依赖）、node:test。

**实测依据（5 个历史 run + 8 个引擎会话转录，2026-12-25）：**
- 59 次工具调用的 run 里 20 次是 `repo_list`（34%），同一目录被列 4 遍——逐层爬目录是最大浪费源；
- 调用链分析 run 中 `repo_trace` 返回 196 个 callees 的原始 dump（qn 前缀冗长），模型看不懂后退回 34 次 grep；
- `repo_architecture` 的 `aspects_hint` 提示了 aspects 参数，但工具入参没暴露——模型无法按需深挖。

**已确认的决策（来自用户）：**
- 范围只做**导航层**；快赢层（schema/prompt 上限修复、prompt 裁剪）与纪律层（假设驱动）**不做**；
- StructuredOutput 校验上限、reasoning 档位**均不动**。

---

## 1. 需求理解

**核心目标：** Agent 首轮拿到仓库地图（顶层结构 + CBM 可用性），需要细节时一次调用拿到目标深度的目录树或聚焦的图查询摘要，不再逐层 `repo_list`、不再因 CBM 输出不可读而弃用。

**功能范围：**
- `inventory` 结果每个仓库附带 `layout`：顶层目录/文件清单 + 可选的两层展开，并附 CBM 索引状态提示（可用则建议直接 `repo_architecture`/`repo_symbols`/`repo_trace`）。
- `repo_list` 新增 `listDepth` 参数（1–3，默认 1）：一次调用列出多层目录，带每层条目上限。
- `repo_architecture` 新增 `aspect`（overview/structure/file_tree/routes/hotspots/clusters）参数，目录前缀过滤复用既有的 `argument` 字段；输出从原始 JSON dump 重构为摘要文本：QN 前缀剥离（`<项目名>.` 前缀）、表格转可读行、top-N 截断、尾部附「下一步」指引。
- `repo_trace` 输出同样重构：callee/caller 按模块分组、QN 前缀剥离、深度 1 时限定 top-N、超限时提示收窄 direction/depth。

**约束条件：**
- 不新增 npm 依赖；不新增 `TOOL_OPERATIONS`（仍是既有 10 个 repo 操作）；
- `toolInput` 新增字段必须全部 `.optional()` 且带 `describe`（JSON Schema 由 zod 导出，禁止手写）；
- 输出仍是 JSON 字符串（`collect` 返回 `string | ResultTable`，本计划只动 string 路径）；
- 行数预算：`repository.ts` 403 行（无预算表条目，默认不受 R11 约束但保持精简）；`codebaseMemory.ts` 259 行；`collectors/*.ts` 预算 350 行（repo.ts 当前 49 行）。

**隐含需求：**
- 旧数据兼容：模型不传新参数时行为与现在完全一致（`depth` 缺省 1 = 现状；`aspect` 缺省 overview = 现状字段集）;
- `prompts.test.ts` / `collectors.test.ts` / `architecture.test.ts` 的既有断言不得破坏。

---

## 2. 现状分析

### 可复用资源

| 资源 | 路径 | 复用方式 |
|------|------|---------|
| `listSource` | `src/server/repository.ts:233` | 扩展 depth 参数，复用现有过滤规则（隐藏目录/node_modules/vendor/敏感名） |
| `architectureOverview` / `traceFunction` | `src/server/codebaseMemory.ts:212-228` | 透传 aspect/path 参数 + 输出重构 |
| `sanitizeCbmResult` | `src/server/codebaseMemory.ts:181` | 重构输出前先过路径白名单（已在 `runTool` 内） |
| CBM CLI 实测能力 | `resources/codebase/codebase-memory-mcp` | `get_architecture --aspects/--path`、`trace_path --direction/--depth` 均已验证可用 |
| `inventoryEntry` | `src/server/resourceKinds/index.ts:42` | inventory 组装处直接扩展仓库条目结构 |
| `repoCollector.describeTool` | `src/server/collectors/repo.ts:27` | 追加新参数说明 |

### 需修改的现有文件

| 文件 | 修改内容 | 影响范围 |
|------|---------|---------|
| `src/shared/contracts.ts` | `toolInput` 加 `listDepth`（repo_list 用）与 `aspect`（repo_architecture 用）两个可选字段；目录前缀复用既有的 `argument` | 低（纯增量） |
| `src/server/repository.ts` | `listSource` 支持 depth 1–3 递归列举 | 中 |
| `src/server/codebaseMemory.ts` | `architectureOverview`/`traceFunction` 透传参数；新增输出重构函数 | 中 |
| `src/server/collectors/repo.ts` | `collect` 分发新参数；`describeTool`/`describe` 补说明 | 低 |
| `src/server/diagnosis.ts` | inventory 分支为每个仓库生成 `layout` 摘要 | 中 |

### 参考实现

- 现有 `listSource` 的过滤与安全校验（`directoryIssue`、realpath 范围检查）——depth 展开必须逐层复用同一规则；
- `boundSqlResult`（`src/server/collectors/sql.ts`）的「超限裁剪 + truncated 标记 + note 提示」信封模式——repo_list 多层输出沿用同一约定。

**并行改动注意：** 工作区有一份未提交的「数据查询能力增强」改动（`docs/plans/2026-12-25-data-query-capability.md`，evidence_read/analyze/ResultTable），同样触碰 `contracts.ts` 的 `toolInput` 与 `diagnosis.ts` 的 collect 回调。本计划的字段新增位置与其错开（见步骤 1），执行前先 `git diff src/shared/contracts.ts` 确认无行冲突。

---

## 3. 方案设计

### 架构图

```plantuml
@startuml
rectangle "inventory\n(首轮自动调用)" as INV
rectangle "repo_list depth=1-3\n(一次拿多层)" as LIST
rectangle "repo_architecture\naspect + argument 前缀" as ARCH
rectangle "repo_trace\n摘要化输出" as TRACE
rectangle "仓库文件系统" as FS
rectangle "CBM 图索引" as CBM

INV --> FS : 顶层目录摘要
INV --> CBM : 索引可用性探测
LIST --> FS : 递归列举 (≤3 层)
ARCH --> CBM : get_architecture\n--aspects --path
TRACE --> CBM : trace_path
@enduml
```

### 数据流（改动后的一轮典型诊断）

1. 模型调 `inventory` → 每个仓库带 `layout: { top: [...], cbm: { indexed, hint } }`；
2. 模型按 layout 判断入口目录，调 `repo_list(argument="server/src", depth=2)` 一次拿到两层；
3. 需要调用链时调 `repo_trace(argument="handleChatConnection", direction="outbound", depth=1)` → 得到按模块分组、QN 剥前缀的 top-N callee 摘要 + 「收窄方向/深度」提示；
4. 需要结构图时调 `repo_architecture(aspect="structure", argument="server/src/websocket")` → 聚焦子树概览。

### 文件结构

- 修改：`src/shared/contracts.ts` — `toolInput` 新增 3 个可选字段
- 修改：`src/server/repository.ts` — `listSource` depth 递归
- 修改：`src/server/codebaseMemory.ts` — 参数透传 + `formatArchitecture`/`formatTrace` 输出重构
- 修改：`src/server/collectors/repo.ts` — 分发新参数、更新工具说明
- 修改：`src/server/diagnosis.ts` — inventory 附带 layout 摘要

---

## 4. 实施步骤

> 验证命令统一用：`export PATH="/usr/local/bin:$PATH"` 后执行 `node --import tsx --test <文件>`（当前 shell 无 pnpm 时直接用 node；`pnpm typecheck` / `pnpm arch:guard` 同理）。
> 行数预算：`collectors/*.ts` ≤350 行、`diagnosis.ts` ≤350 行（当前 239+未提交改动 ≈ 300 行，注意余量）。

### 步骤 1：扩展 toolInput 契约（listDepth / aspect）

- **目标**：为 repo_list 与 repo_architecture 开通新参数入口。
- **文件**：
  - 修改：`src/shared/contracts.ts`
- **产出**：`toolInput` 对象内新增三个字段（插到 `depth` 既有定义之后、`evidenceId` 等并行改动字段之前，避免合并冲突）：
  ```typescript
  listDepth: z.number().int().min(1).max(3).describe('For repo_list: directory tree depth (1-3, default 1)').optional(),
  aspect: z.enum(['overview', 'structure', 'file_tree', 'routes', 'hotspots', 'clusters']).describe('For repo_architecture: focused view (default overview)').optional(),
  path: z.string().trim().max(300).describe('For repo_architecture: directory prefix to scope the view, e.g. server/src/websocket').optional(),
  ```
  注：repo_list 的深度字段命名用 `listDepth` 而非 `depth`——`depth` 已被 repo_trace 占用（1–5 语义不同），避免同一字段双义。
- **验证**：`node --import tsx -e "import { TOOL_INPUT_JSON_SCHEMA } from './src/shared/contracts.ts'; console.log(Object.keys(TOOL_INPUT_JSON_SCHEMA.properties))"` 输出包含 `listDepth`、`aspect`。

### 步骤 2：repo_list 支持 depth 递归列举

- **目标**：一次调用返回多层目录树，替代 N 次逐层调用。
- **文件**：
  - 修改：`src/server/repository.ts`（`listSource`）
- **产出**：`listSource(root, argument, signal, options?: { depth?: number })`：
  - depth 缺省 1 时输出与现状**完全一致**（`{ path, total, truncated, entries }`）；
  - depth ≥ 2 时输出 `{ path, depth, entries: [{ name, type: 'dir'|'file', children?: [...] }] }`，递归复用同一过滤规则（隐藏项/node_modules/vendor/敏感名），每层条目上限 `LIST_LIMIT`（300），超限标记 `truncated: true` 并在 note 说明；
  - 递归总节点数上限 1200，触顶时停止下钻并在 note 标注；
  - 安全检查复用现有 `directoryIssue` + realpath 范围校验（只对起始目录做一次）。
- **验证**：`node --import tsx --test src/server/repository.test.ts` 现有 12 个测试全过；新增测试用例（见步骤 7）后 `depth` 行为有断言。

### 步骤 3：CBM 输出重构（architecture + trace 摘要化）

- **目标**：把 CBM 原始 dump 重构为模型可读摘要，让图索引真正被用起来。
- **文件**：
  - 修改：`src/server/codebaseMemory.ts`
- **产出**：
  1. `architectureOverview(root, signal, options?: { aspect?: string; path?: string })`：透传 `--aspects=<aspect>`（overview 时不传，保持默认 languages/packages/entry_points）与 `--path=<path>`（有值时）。已实测：`--aspects=structure/file_tree/routes/hotspots/clusters` 与 `--path` 均为 CBM 0.x 支持的参数。
  2. 新增内部函数 `compactArchitecture(value: unknown): unknown`：
     - 剥离所有 `qn`/`qn_prefix`/`handler` 字符串中的 `<项目名>.` 前缀（项目名 = CBM project 名，形如 `Users-xhy-ai-codeai-web-cc`；从返回值 `project` 字段读取，替换 `<project>.` → ``）；
     - `file_tree` 表裁剪为 depth ≤ 3 的行（按 `/` 计数），超过 400 行时截断并标注；
     - `hotspots` 表保留 top 20 行（按 fan_in 降序，CBM 已排序）；
     - `entry_points` 表保留 top 30 行。
  3. 新增 `formatTraceSummary(value: unknown): string`：
     - `callees`/`callers` 的 groups 展开为 `{ module: <剥前缀 qn_prefix>, symbols: ["name", ...] }` 数组，按 module 名排序；
     - 深度 1 时限定总 symbol 数 top 60（超出时 note 提示 `narrow direction or depth`）；
     - 保留 `function`/`direction`/`self_recursive`/`recursive`/`<side>_total` 元信息；
     - 尾部追加 `next` 提示：`For any symbol, use repo_symbols to get its file and lines, then repo_read the definition; use repo_trace with direction=inbound to find callers.`
  4. `traceFunction` 改为返回 `formatTraceSummary(...)` 的结果字符串。
- **验证**：`node --import tsx --test src/server/codebaseMemory.test.ts` 现有 7 个测试全过（fake CLI 测试的 trace_path 返回形状简单，兼容新格式化函数——分组缺失时原样返回）。

### 步骤 4：repo 采集器分发新参数并更新工具说明

- **目标**：打通参数链路，并在工具说明里教会模型用新能力。
- **文件**：
  - 修改：`src/server/collectors/repo.ts`
- **产出**：
  - `collect` 内：`repo_list` 传 `{ depth: input.listDepth }`；`repo_architecture` 传 `{ aspect: input.aspect, path: input.argument }`；
  - `describeTool` 更新（追加新参数说明）：
    - `repo_list (argument=directory path; optional listDepth 1-3 to expand multiple levels in one call, each level capped at 300 entries)`
    - `repo_architecture (optional aspect overview|structure|file_tree|routes|hotspots|clusters and argument=directory prefix to scope the view; requires CBM index)`
  - `describe` 更新（导航策略句）：
    - 追加：`The inventory layout already lists each repository's top-level directories, so do not repo_list the root again; when you need a subtree, repo_list once with listDepth 2-3 instead of climbing level by level.`
- **验证**：`node --import tsx --test src/server/collectors.test.ts src/server/prompts.test.ts` 全过；`prompts.test.ts` 中 tool description 断言覆盖所有操作名不受影响。

### 步骤 5：inventory 附带仓库 layout 摘要

- **目标**：首轮即给模型仓库地图 + CBM 可用性提示。
- **文件**：
  - 修改：`src/server/diagnosis.ts`（inventory case 分支）
  - 修改：`src/server/repository.ts`（新增导出 `repoLayout`）
- **产出**：
  1. `repository.ts` 新增 `export async function repoLayout(root: string, signal: AbortSignal): Promise<{ top: string[]; truncated: boolean }>`：
     - 复用 `listSource` 的过滤规则列根目录（复用方式：直接调 `listSource(root, '', signal)` 再 parse，或提取公共 `visibleEntries` 辅助——取改动最小者）；
     - 返回 `{ top: [...], truncated }`。
  2. `diagnosis.ts` inventory 分支，每个仓库条目在 `head` 之外增加：
     ```typescript
     layout: { top: string[], truncated: boolean },
     cbm: { indexed: boolean, hint?: string }
     ```
     `cbm.indexed` 由 `cbmStatus(repository.path)` 获取（`indexed` 字段；探测失败按 `false` 处理，不阻塞 inventory）；`hint` 仅在 indexed 时输出：`CBM index available: prefer repo_architecture (aspect=structure) / repo_symbols / repo_trace over manual browsing.`
     并行改动注意：inventory 分支当前返回 `{ resources, repositories: [...] }`，数据查询计划的 `evidence_read` 不触碰此结构，直接在仓库 map 里加字段即可。
  3. 输出体积控制：`top` 超过 40 项时截断并置 `truncated: true`。
- **验证**：`node --import tsx --test src/server/diagnosis.test.ts` 全过（inventory 的既有断言只查 `resources`/`repositories` 存在性，新增字段不破坏）。

### 步骤 6：场景 prompt 补导航纪律

- **目标**：general 模式明确「先看 layout，禁止重复爬根目录」。
- **文件**：
  - 修改：`src/server/scenarios.ts`（`GENERAL.initialStrategy`）
- **产出**：`GENERAL.initialStrategy` 开头插入一句：
  ```
  The inventory response already includes each repository's top-level layout and CBM availability; use it to jump directly to the relevant directory, and never repo_list the repository root or re-list a directory already shown.
  ```
  `INCIDENT.modeRules` 追加（可选，同一句式）：当症状指向代码时先看 inventory layout 再定位。
- **验证**：`node --import tsx --test src/server/prompts.test.ts` 中 general 模式断言全过；`pnpm arch:guard` 通过（scenarios.ts 79→~85 行，预算 250 内）。

### 步骤 7：补测试

- **目标**：新行为全部有断言。
- **文件**：
  - 修改：`src/server/repository.test.ts`（新增 2 个用例）
  - 修改：`src/server/codebaseMemory.test.ts`（新增 2 个用例）
  - 修改：`src/server/diagnosis.test.ts`（新增 1 个用例）
- **产出**：
  1. repository.test.ts：
     - `repository list expands multiple levels with listDepth`：tmpdir 建 `a/b/c.ts` 三层，`listSource(root, '', signal, { depth: 2 })` 断言嵌套 entries 结构与 `type: 'dir'|'file'`；`depth: 1` 断言与旧输出 shape 完全一致（回归保护）。
     - `repository list caps each level and total nodes`：单层 301 个文件断言 `truncated: true`。
  2. codebaseMemory.test.ts：
     - `architectureOverview passes aspects and path flags and strips project qn prefixes`：fake CLI 返回带 `proj-a.` 前缀的 qn，断言输出中无 `proj-a.`。
     - `traceFunction summarizes callees by module with top-N cap`：fake CLI 返回 80 个 callee，断言输出按 module 分组、总数被截到 60 且 note 含 `narrow direction or depth`。
  3. diagnosis.test.ts：
     - `inventory includes repository layout and CBM availability`：断言 collect 返回的 inventory JSON 中每个仓库带 `layout.top` 数组与 `cbm` 对象。
- **验证**：`node --import tsx --test src/server/repository.test.ts src/server/codebaseMemory.test.ts src/server/diagnosis.test.ts` 全过（新增 5 个 + 既有全部）。

### 步骤 8：全量校验与回归

- **目标**：确认无架构违规、类型错误与回归。
- **文件**：无新增改动。
- **产出**：按顺序执行：
  1. `export PATH="/usr/local/bin:$PATH" && pnpm typecheck`（通过）
  2. `pnpm arch:guard`（通过；R11 检查 collectors/*.ts ≤350、diagnosis.ts ≤350）
  3. `pnpm test`（全部通过）
  4. `pnpm lint`（通过）
  5. 实机验证：启动应用，对 webcc 仓库提「对话功能的调用链是什么」——预期 `inventory` 后直接 `repo_trace`/定向 `repo_read`，不再出现连续 `repo_list`；对比 2026-12-19 基线（65 calls / 145s / 34 次 grep）确认调用数与耗时明显下降。
- **验证**：以上 5 项全部满足。

### 步骤 9：提交

- **目标**：落库。
- **文件**：无新增改动。
- **产出**：单独一个 commit（与数据查询计划的未提交改动分开提交）：
  ```
  feat(ops): 诊断导航层增强——inventory 布局摘要、repo_list 多层展开与 CBM 摘要化输出

  - inventory 附带仓库顶层布局与 CBM 可用性提示，首轮即得仓库地图
  - repo_list 支持 listDepth 1-3 一次展开多层，替代逐层爬目录
  - repo_architecture 支持 aspect/path 聚焦视图，QN 前缀剥离与 top-N 摘要
  - repo_trace 输出按模块分组摘要化，附带下一步指引
  ```
- **验证**：`git log --oneline -3` 确认提交独立；`git status` 只剩数据查询计划的改动。

---

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对 |
|---|---|---|---|
| CBM 版本差异导致 `--aspects`/`--path` 不支持 | 低（本仓 bundled 0.x 已实测支持） | aspect 传参报错 | 参数透传失败时 CBM 返回 error envelope，`parseEnvelopeUnexpected` 已转为可读 Error；模型会退回 overview |
| depth 展开在大仓库输出过大 | 中 | token 浪费 | 每层 300 条 + 总节点 1200 上限；超限 truncated 标记 + note 提示改用 pathGlob/搜索 |
| inventory 变慢（每仓库一次 CBM 探测） | 低 | 首轮延迟 | `cbmStatus` 有 LIST_TIMEOUT_MS 兜底；探测失败按未索引处理，不阻塞 inventory 返回 |
| 与数据查询计划改动合并冲突 | 中 | 行冲突 | 步骤 1 的字段插入位置避开 evidenceId 区；两计划分开提交 |
| QN 前缀剥离误伤同名项目目录 | 低 | 符号显示不全 | 只剥 `project + '.'` 完整前缀（CBM project 名做精确匹配），不做模糊替换 |

## 预估工作量

| 步骤 | 工作量 |
|---|---|
| 1 契约字段 | 小 |
| 2 repo_list depth | 中 |
| 3 CBM 输出重构 | 中（本计划核心） |
| 4 采集器分发 | 小 |
| 5 inventory layout | 中 |
| 6 场景 prompt | 小 |
| 7 测试 | 中 |
| 8 全量校验 | 小 |
| **总计** | **约 1 个工作日内完成（核心改动 ~250 行 + 测试 ~120 行）** |
