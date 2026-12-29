# 诊断会话卡死（grep_log 后 Channel concurrency limit exceeded）排查与修复计划

**目标：** 让模型请求失败重试、上游请求悬挂不再表现为「会话卡住」——重试可见、悬挂有兜底、错误文案不被吞。
**架构：** `diagnose()` 经 `DiagnosticAgentPort` 驱动 CodeAI / Claude 两种引擎。CodeAI 引擎的运行时（vendored `@codeai/agent-runtime` 0.7.0）已把模型重试广播为 `tool_retry` 事件，ops-prototype 此前未订阅，重试期间 run 无任何事件、前端持续显示 running。本改动订阅该事件并透传到时间线，另加无活动超时兜底，并修复 Claude 引擎错误被吞的问题。

---

## 1. 需求理解

- 现象：诊断会话执行卡住，最后可见日志是 `grep_log /xxx-master.log`，随后出现 `Channel concurrency limit exceeded`。
- 取证结论：`Channel concurrency limit exceeded` 在本仓与 vendored 包中均无出处 → 为上游模型网关（new-api）返回的并发限流类错误。运行时对其按可重试错误（429/529/5xx/网络）静默退避重试（`maxRetries=4`，退避 `1/2/4/8s`，`retry-after` 封顶 60s）；重试期间 ops-prototype 无任何事件发出，表现为卡死。且 provider fetch 无请求级超时，上游悬挂时 run 会永久停在 running。
- 本地 `~/.codeai-ops/state.json` 只有已完成 run，无法取到线上现场；修复按「可观测性 + 兜底」推进。

## 2. 现状分析

| 位置 | 现状 |
|------|------|
| `src/server/codeaiAgent.ts` | 订阅了 `context_usage` / `tool_use_start` / `tool_input_complete` / `tool_use_result` / `close`，**未订阅 `tool_retry`** |
| `@codeai/agent-runtime` `host/AgentHost.js:1640` | 已把模型重试广播为 `tool_retry`：`{ sessionId, attempt, maxRetries, error }` |
| `@codeai/agent-core` `llm/gateway.js` | 重试与退避策略；`classifyHttpError` 429→rate_limit / 529→overloaded / 5xx→server |
| `@codeai/agent-core` `llm/adapters/anthropicMessages.js` | `fetch` 只接用户取消信号，无请求级超时 |
| `src/server/agent.ts` | Claude 引擎 `result` 非 success 时直接 `break` → 统一抛 `Agent did not return a result`，错误文案被吞 |
| `src/server/diagnosis.ts` | `classifyDiagnosisError` 未识别 concurrency/rate-limit 文案 |
| `src/client/trace.ts` | `buildTrace` 无 `model_retry` 分支；`text` 会无条件并入上一条 note |

## 3. 方案设计

```plantuml
@startuml
participant "AgentHost 广播" as RT
participant "codeaiAgent.ts" as Agent
participant "diagnosis.ts" as Diag
participant "SSE / trace.ts" as UI

RT --> Agent : tool_retry { sessionId, attempt, maxRetries, error }
Agent -> Agent : 按 sessions 集合过滤（只认本会话）
Agent -> Diag : callbacks.onModelRetry(info)
Diag -> UI : emit({ type: 'model_retry', attempt, maxRetries, error })
UI -> UI : 时间线追加「模型请求重试 1/4：Channel concurrency limit exceeded」
@enduml
```

兜底：`CodeAIDiagnosticAgent.run` 维护 `lastActivityAt`（文本 / 工具 / 用量 / 重试事件都会 touch），超过 `CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS`（默认 10 分钟，0 关闭）无活动则中止本轮并抛出明确错误。该保护是时间型、非轮次/调用次数/金额上限，已征得用户确认。

### 文件结构

- 修改：`src/shared/contracts.ts` — `DiagnosticEvent` 新增 `model_retry` 变体
- 修改：`src/server/agent.ts` — `AgentCallbacks.onModelRetry`；Claude 引擎非 success result 携带真实错误抛出
- 修改：`src/server/codeaiAgent.ts` — 订阅 `tool_retry`；无活动超时保护
- 修改：`src/server/diagnosis.ts` — 转发 `model_retry` 事件；`classifyDiagnosisError` 补 rate-limit / concurrency / overloaded 归类到 `network`
- 修改：`src/client/trace.ts` — `model_retry` 渲染为独立 note；`text` 只并入 `note-*` 条目
- 修改：`src/server/codeaiAgent.test.ts`、`src/client/trace.test.ts` — 新增用例

## 4. 实施步骤

1. 契约新增 `model_retry` 事件 → 验证：`diagnosis.test.ts` 通过
2. `AgentCallbacks.onModelRetry` + Claude 引擎错误透传 → 验证：typecheck
3. `CodeAIDiagnosticAgent` 订阅 `tool_retry` 并按会话过滤 → 验证：`codeaiAgent.test.ts`
4. 无活动超时保护（`CODEAI_OPS_MODEL_IDLE_TIMEOUT_MS`，默认 10 分钟）→ 验证：新增「stalled model request」用例
5. `diagnosis.ts` 转发事件 + 错误分类关键词 → 验证：`diagnosis.test.ts`
6. `trace.ts` 渲染 `model_retry` 并收紧 `text` 合并 → 验证：新增 trace 用例
7. 测试与门禁：`node --import tsx --test src/server/codeaiAgent.test.ts src/client/trace.test.ts src/server/diagnosis.test.ts`、`tsc --noEmit`、`node scripts/arch-guard.mjs`、`node --import tsx scripts/eval-suggest.ts`

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对 |
|------|--------|------|------|
| 报错实际不来自模型网关 | 低 | 中 | 本地现场缺失，已按现象对齐代码路径；若后续拿到现场可按同样事件链复核 |
| 重试事件刷屏 | 中 | 低 | `error` 截断 300 字符；`text` 不并入 retry note |
| 并发会话串台 | 低 | 中 | 复用 `sessions.has(event.sessionId)` 过滤 |
| 无活动超时误杀合法长请求 | 低 | 中 | 仅在所有事件都无活动时触发，默认 10 分钟可用环境变量调整或置 0 关闭 |
| Claude 引擎改动引入回归 | 低 | 中 | 仅改非 success 分支的抛错文案 |

## 6. 预估工作量

全部 7 步合计小到中（约 1 小时）。评测回归：`eval:suggest` 推荐 15 场景 lab 评测，需以 `CODEAI_OPS_ENABLE_LAB=1` 启动且测试环境 running，执行前与用户确认。
