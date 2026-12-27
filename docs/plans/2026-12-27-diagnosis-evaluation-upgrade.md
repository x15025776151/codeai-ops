# 评测闭环升级（Evaluation Upgrade）实施计划

> 执行方式：按步骤顺序执行，每步验证通过再进入下一步。**不修改任何诊断链路预算或轮次上限**；judge 只在确定性判定未命中时调用一次。

**目标：** 评测覆盖 `summary + findings` 与场景 `expectedOutput[]`；确定性未命中时用当前模型配置做一次 LLM 裁判；每次评测记录工具调用/证据/耗时/token 指标；提供批量多迭代回归脚本。
**架构：** 纯函数 `src/server/evaluation.ts` 做确定性判定与指标统计（`testEnvironment.ts` 委托调用）；`src/server/evalJudge.ts` 构造裁判 prompt 并解析结果；`ModelConfigService.complete()` 提供一次非流式文本补全；`routes/runs.ts` 在评测落库处按 `expectsJudge` 调用 judge；`scripts/lab-eval.mjs` 零依赖批量 runner。
**技术栈：** TypeScript、zod、node:test、Node 22 原生 `fetch`。

---

## 1. 需求理解

**核心目标：** 让现有 8 个 lab 场景的评测更能反映真实诊断质量、可量化回归。
**功能范围：**
- `contracts.ts`：`EvalMetrics`、`EvalJudge`、`Evaluation` 增加可选字段、`DiagnosticScenario.expectedOutput?`
- `evaluation.ts`：`reportText`、`metricsOf`、`evaluateDeterministic`、`expectsJudge`
- `evalJudge.ts`：`buildJudgePrompt`、`parseJudgeResponse`、`judgeEvaluation`
- `modelConfig.ts`：新增 `complete(system, user, maxTokens?)`
- `testEnvironment.ts`：`evaluate()` 委托 `evaluateDeterministic`，新增 `scenarioById()`
- `routes/runs.ts`：完成评测时按需调用 judge 并写 `evaluation.judge`、重算 `passed`
- `test-environment/app/scenarios.json`：8 场景补 `expectedOutput`
- `scripts/lab-eval.mjs`：批量迭代 runner
- 新增 `evaluation.test.ts`、`evalJudge.test.ts`
- `README.md`：评测说明与脚本用法

**约束条件：** 不新增运行时依赖；`Evaluation` 新字段全部可选；`passed` 仍要求 `evidenceMatched`；judge 不参与确定性命中路径；不引入任何次数/金额上限；judge 使用「模型设置」当前配置。

---

## 2. 现状分析

### 可复用资源
| 资源 | 路径 | 复用方式 |
|---|---|---|
| 现有评测逻辑 | `src/server/testEnvironment.ts`（`evaluate` + `resourceForSource`） | 迁移到 `evaluation.ts`，`testEnvironment.ts` 保留薄委托 |
| 评测类型 | `src/shared/contracts.ts` `Evaluation`、`DiagnosticScenario` | 扩字段 |
| 评测挂载 | `src/server/routes/runs.ts` | 加 judge 兜底 |
| 模型配置与请求 | `src/server/modelConfig.ts`（`resolveModel` / `test` / URL 与 header 构造） | 抽 helper 后新增 `complete()` |
| JSON 容错解析 | `src/server/reportJson.ts` | 参考 `parseJudgeResponse` |
| 场景夹具 | `test-environment/app/scenarios.json`（8 个场景） | 补 `expectedOutput` |
| 事件流 | `Run.events`、`Run.turns` | 统计 `metrics` |

---

## 3. 方案设计

### 契约定义（`src/shared/contracts.ts`）
```ts
export type EvalMetrics = {
  toolCalls: number; evidenceCount: number; turns: number; durationMs: number;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number;
};
export type EvalJudge = { invoked: boolean; passed?: boolean; reasoning?: string; model?: string };
export type Evaluation = {
  passed: boolean; rootCauseMatched: boolean; evidenceMatched: boolean;
  expectedOutputMatched?: boolean; details: string[];
  failureReasons?: string[]; metrics?: EvalMetrics; judge?: EvalJudge;
};
export type DiagnosticScenario = {
  id: string; title: string; description: string; symptoms: string[];
  rootCauseTerms: string[][]; evidence: string[]; rootCause: string;
  expectedOutput?: string[];
};
```

### 后端设计
- `evaluation.ts`：
  - `reportText(run)`：最后一条 `report` 事件 `summary + findings(title+cause)`，小写
  - `metricsOf(run)`：`tool_start` 数、`evidence` 数、completed user 轮数、首末事件耗时、`usage` 累加
  - `evaluateDeterministic(run, scenario, resourceIds)`：根因 + `expectedOutput` + 证据覆盖；返回 `failureReasons` / `details` / `metrics`
  - `expectsJudge(evaluation)`：`!rootCauseMatched || expectedOutputMatched === false`
- `evalJudge.ts`：`buildJudgePrompt` / `parseJudgeResponse`（容错 fence 与嵌入 JSON）/ `judgeEvaluation`（异常兜底 `{invoked:true, passed:false, reasoning:'judge error: ...'}`）
- `modelConfig.ts`：抽 `endpoint(protocol, baseUrl)`；新增 `complete(system, user, maxTokens=1024)`，OpenAI 走 system message，Anthropic 走顶层 `system`
- `testEnvironment.ts`：`scenarioById(id)`；`evaluate(run)` 委托
- `routes/runs.ts`：评测完成块按 `expectsJudge` 调一次 judge，`passed = evidenceMatched && (judge.passed || 确定性命中)`，保持 `rootCauseMatched` 原语义不变
- `scenarios.json`：8 场景 `expectedOutput`（从英文 `rootCause` 取原文短语）
- `scripts/lab-eval.mjs`：零依赖；`--base --token --iterations --scenarios --engine --out`；流程 inject → probe(triggers) → POST runs → 轮询 → 读 evaluations → 表格 + JSON

---

## 4. 实施步骤

1. **评测类型扩展** — 修改 `src/shared/contracts.ts`；验证 `pnpm typecheck`
2. **evaluation.ts 纯函数** — 创建 `src/server/evaluation.ts`；验证 `pnpm typecheck`
3. **evaluation.ts 单测** — 创建 `src/server/evaluation.test.ts`；验证单测全绿
4. **testEnvironment 委托改造** — 修改 `src/server/testEnvironment.ts`；验证 `testEnvironment.test.ts`
5. **场景夹具补 expectedOutput** — 修改 `test-environment/app/scenarios.json`；验证 `testEnvironment.test.ts`
6. **modelConfig.complete** — 修改 `src/server/modelConfig.ts`；验证 `pnpm typecheck` 与现有相关测试
7. **evalJudge 模块** — 创建 `src/server/evalJudge.ts`；验证 `pnpm typecheck`
8. **evalJudge 单测** — 创建 `src/server/evalJudge.test.ts`；验证单测全绿
9. **routes/runs.ts 挂接 judge** — 修改 `src/server/routes/runs.ts`；验证 `pnpm arch:guard`
10. **批量回归脚本** — 创建 `scripts/lab-eval.mjs`；验证 `--help` 与单场景跑通
11. **文档** — 修改 `README.md`
12. **回归** — `pnpm verify:quick` + 相关单测 + `pnpm build`

---

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对 |
|---|---|---|---|
| judge 多一次模型调用产生成本 | 确定（仅未命中时） | 低 | 仅 `expectsJudge` 为真时调用；`judge.invoked` 落库可审计 |
| judge 误判放过错误结论 | 低 | 中 | `passed` 仍强制 `evidenceMatched`；`judge.reasoning` 入库 |
| `expectedOutput` 写得过死导致误杀 | 中 | 中 | 只取英文 `rootCause` 原文短语；judge 兜底可翻转 |
| `complete()` 改造影响现有 `test()` | 低 | 中 | 只抽 URL/header 构造；跑现有测试兜底 |
| 旧评测记录缺新字段 | 低 | 低 | 新字段全部可选 |
| `lab-eval.mjs` 依赖未明确接口字段 | 中 | 低 | 实现前先 grep 确认真实接口形状 |

## 6. 预估工作量

**总计：约 1 天**
