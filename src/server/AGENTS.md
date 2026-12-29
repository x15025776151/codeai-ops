# `src/server/AGENTS.md` — 服务端开发指南

> 配合根目录 `AGENTS.md` 与 `ARCHITECTURE.md` 阅读。分层依赖与扩展点操作清单以 `ARCHITECTURE.md` 为准。

## 1. 两条核心主链路

### HTTP 装配与请求链路

1. `src/server/main.ts`（装配根）：初始化数据目录、加密 `SecretStore`、`store`、`runEvents`、`projectLock`、`modelConfig`、`environment`；对所有 `/api` 请求校验 Bearer 访问令牌（`auth.ts`）；注册各域路由；挂载全局错误处理（`LockConflictError` → HTTP `409`）；托管静态前端与 Node SEA 内嵌资源（`assets.ts`）。
2. `src/server/routes/*.ts`（纯 HTTP/SSE 适配）：`system.ts`、`projects.ts`、`projectSkills.ts`、`skillDraft.ts`、`runs.ts`、`lab.ts`（仅 `CODEAI_OPS_ENABLE_LAB=1` 时挂载）。路由只做入参解析、调用服务与返回 `{ data }` JSON，不写领域规则、不互相 import、不直接引驱动库。
3. 领域服务：`projectService.ts`、`resourceService.ts`、`runService.ts` 负责校验、互斥加锁、回滚与状态持久化（`store.ts` → `state.json`）。

### 诊断执行与事件流链路

1. `routes/runs.ts` → `runService.ts` 启动或追问 `Run`，注册 `AbortController` 并经 `runEvents.ts`（`RunEventBus`）向 SSE 订阅者实时广播事件。
2. `diagnosis.ts` 编排单轮诊断：拼装系统与用户提示词（`prompts.ts` + `scenarios.ts` + `skills.ts`）→ 调用 `DiagnosticAgentPort`（`codeaiAgent.ts` / `claudeRuntime.ts`）→ 分发只读工具到 `collectors/index.ts`、本地 `inventory` / `evidence_read` / `skill_read` 或结果表分析 `analysis.ts`（`analyze`）。
3. 报告解析与收口：`reportJson.ts` 解析并经 `src/shared/contracts.ts` 的 `reportSchema` 校验 → `grounding.ts` 执行证据接地校验（无有效证据引用的高/中置信度结论降级为低置信度并补充缺口）→ 持久化并结束本轮。

## 2. 按任务找文件速查

| 改动目标 | 关注模块 |
|----------|----------|
| 新增/修改 HTTP API | `src/server/routes/*.ts`、`src/server/routes/deps.ts`、`src/server/main.ts` |
| 新增资源类型（11 种现有） | `src/server/resourceKinds/*.ts` + `src/server/collectors/*.ts`（按 `ARCHITECTURE.md §2.1` 全链路执行） |
| 诊断策略 / 会话模式 | `src/server/scenarios.ts`、`src/server/prompts.ts`、`src/server/diagnosis.ts`、`src/server/grounding.ts` |
| 结果表分页与聚合分析 | `src/server/tableOps.ts`、`src/server/analysis.ts`、`src/server/diagnosisEvidence.ts` |
| 本地 Git 仓库只读采集 | `src/server/collectors/repo.ts`、`src/server/repository.ts`、`src/server/repoWorktree.ts` |
| 只读护栏、连接与脱敏 | `src/server/collectors/connection.ts`、`src/server/sqlGuard.ts`、`src/server/redisGuard.ts`、`src/server/logGuard.ts`、`src/server/redaction.ts`、`src/server/secrets.ts` |
| 数据目录、持久化与迁移 | `src/server/store.ts`、`src/server/storage.ts`、`src/server/envTransfer.ts`、`src/server/resourceMigration.ts` |
| 排查手册与沉淀草稿 | `src/server/skills.ts`、`src/server/skillDraft.ts`、`src/server/skillRecommendation.ts` |
| 模型配置与 Agent 引擎 | `src/server/modelConfig.ts`、`src/server/agent.ts`、`src/server/codeaiAgent.ts`、`src/server/claudeRuntime.ts` |
| 评测规则与触发 | `src/server/evalTrigger.ts`、`src/server/evaluation.ts`、`src/server/evalJudge.ts`、`src/server/testEnvironment.ts` |

## 3. 关键不变量与易踩坑位

1. **`RouteDeps` 的可变服务必须每次调用 getter，严禁缓存**：`/api/v1/storage/migrate` 与测试注入会触发 `rebindDataDir()` 重建 `dataDir`、`environment`、`modelConfig`、`secrets`。路由内必须用 `deps.modelConfig()`、`deps.environment()`、`deps.dataDir()`、`deps.configuredAgent()`、`deps.codeaiAgent()`。
2. **项目级互斥与全局维护屏障**：修改项目/仓库/资源/排查手册必须通过 `projectLock` 与运行中诊断互斥；存储迁移与环境包导入需获取全局屏障。冲突抛出 `LockConflictError`（由 `main.ts` 统一转为 409）。
3. **凭据与对外脱敏**：所有对外返回的项目/资源对象必须经 `publicProject` / `publicResource`（由 `resourceKinds` 的 `publicKeys` 控制）裁剪，绝不将密码/Token 落盘到 `state.json` 或返回给前端。
4. **驱动库隔离**：`ssh2`、`pg`、`mysql2`、`ioredis` 等驱动不得在 `routes/*.ts` 直接 import；统一经 `collectors/connection.ts` 或对应客户端模块封装。
5. **关键环境变量**：
   - `CODEAI_OPS_HOME`：指定并锁定数据目录（默认 `~/.codeai-ops`）。
   - `CODEAI_OPS_PORT`（默认 `38771`；未显式设置时端口冲突自动递增回退）/ `CODEAI_OPS_HOST`（默认 `0.0.0.0`）。
   - `CODEAI_OPS_AGENT_ENGINE`：`codeai`（默认）或 `claude`。
   - `CODEAI_OPS_ENABLE_LAB=1`：挂载 `routes/lab.ts` 故障评测路由。
   - `CODEAI_OPS_NO_OPEN=1`：SEA 模式下禁止自动打开浏览器。
6. **文件行数预算（`scripts/arch-allowlist.json`）**：
   - `resourceKinds/*.ts` ≤ 80、`main.ts` ≤ 220、`routes/*.ts` / `scenarios.ts` / `prompts.ts` / `store.ts` / `runEvents.ts` / `projectLock.ts` / `projectService.ts` / `runService.ts` ≤ 250、`collectors/*.ts` / `diagnosis.ts` ≤ 350。超限应拆分模块，不要调大预算。

## 4. 测试与评测约定

- **测试写法**：使用 `node:test` + `node:assert/strict`，测试文件与被测模块同目录（`*.test.ts`，不计入生产文件行数预算）。
- **HTTP/API 集成测试**：`NODE_ENV=test` 时 `main.ts` 跳过 `bootstrap()`；参考 `src/server/api.test.ts`，通过 `startServer({ listen: false, restoreState: false, agent, secrets, token })` 注入 mock `DiagnosticAgentPort` 与 `mkdtemp` 临时目录。
- **架构契约测试**：凡改动 `src/shared/contracts.ts`、资源类型、采集器、场景或运行时 provider，必跑：
  ```sh
  node --import tsx --test src/server/architecture.test.ts
  ```
- **诊断质量评测**：改动命中 `src/server/evalTrigger.ts` 规则表后，运行 `pnpm eval:suggest` 获取受影响场景与推荐命令（lab 运行细节见 `test-environment/AGENTS.md`）。
