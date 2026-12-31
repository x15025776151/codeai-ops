# ops-prototype 架构说明与护栏

> 本文件是架构规则的**唯一真源**：分层依赖矩阵、扩展点操作清单、反模式红线、代码评审清单、机器门禁对照。
> AI 或开发者改动前先读本文件；本地开发按需运行轻量校验（`pnpm verify:quick` 或受影响单文件测试），完整 `pnpm verify` 由 CI 兜底。
> 机器门禁脚本：`scripts/arch-guard.mjs`（规则表见 §5），例外清单：`scripts/arch-allowlist.json`。

---

## 1. 分层与依赖方向

```plantuml
@startuml
rectangle "src/shared\n契约 / 动作元数据 / 默认值" as SH
rectangle "src/server/routes/*\nHTTP 适配" as ROUTES
rectangle "src/server 顶层服务\nstore / runEvents / projectLock / scenarios / prompts / diagnosis" as SVC
rectangle "src/server/resourceKinds/*\n资源类型注册表" as RK
rectangle "src/server/collectors/*\n只读采集器注册表" as COL
rectangle "src/client\n页面 / hooks / api" as CLIENT

ROUTES --> SVC
ROUTES --> RK
ROUTES --> COL
SVC --> RK
SVC --> COL
RK --> COL : 仅共享连接工具
RK --> SH
COL --> SH
SVC --> SH
ROUTES --> SH
CLIENT --> SH
@enduml
```

### 依赖矩阵（与 `scripts/arch-guard.mjs` 共用同一张表）

| 来源层 | 允许依赖 | 禁止依赖 |
|--------|---------|---------|
| `src/shared/**` | 相对路径 shared 内部；第三方仅 `zod` | `src/server/**`、`src/client/**`、其他第三方 |
| `src/server/collectors/**` | `src/shared/**`、同目录、server 工具模块（`dbDiagnostics` / `sqlGuard` / `redisGuard` / `runtimeProviders` / `dockerClient` / `dockerConnection` / `kubernetesClient` / `httpClient` / `repository`） | `routes/**`、`store.ts`、`runEvents.ts`、`projectLock.ts`、`main.ts`、`diagnosis.ts`、`src/client/**` |
| `src/server/resourceKinds/**` | `src/shared/**`、`collectors/connection.ts`、`runtimeProviders.ts`、`dockerClient.ts`、`dockerConnection.ts`、`kubernetesClient.ts`、`httpClient.ts`、同目录 | `routes/**`、`store.ts`、`runEvents.ts`、`projectLock.ts`、`main.ts`、`diagnosis.ts`、`src/client/**` |
| `src/server/routes/**` | `src/shared/**`、server 顶层服务模块、`routes/deps.ts`、`resourceKinds/index.ts`、`collectors/index.ts` | 其他 `routes/<other>.ts`、`collectors/<具体实现>.ts`、驱动库（`ssh2` / `pg` / `mysql2` / `mysql2/promise` / `ioredis`）、`src/client/**` |
| `src/server` 顶层服务（除 `main.ts`） | `src/shared/**`、其他 server 顶层模块、`collectors/index.ts`、`resourceKinds/index.ts`、`scenarios.ts` | `routes/**`、`src/client/**` |
| `src/server/main.ts`（装配根） | 任意 server 模块、`routes/**`、`src/shared/**` | `src/client/**` |
| `src/client/**` | `src/shared/**`、client 内部 | `src/server/**` |

### 目录职责速查

| 目录/文件 | 职责 |
|-----------|------|
| `src/shared/contracts.ts` | zod 契约单一源：`resourceInput`、`toolInput`、`reportSchema`、`reportOutputSchema`、`TOOL_INPUT_JSON_SCHEMA`、`REPORT_OUTPUT_JSON_SCHEMA` |
| `src/shared/resourceKinds.ts` | 资源类型默认端口、Docker 默认 socket、表单默认值 |
| `src/shared/{runtime,docker,kubernetes}.ts` | 动作元数据清单 |
| `src/server/resourceKinds/` | 资源类型注册表：`publicKeys` / `validate` / `inventory` / `normalize` |
| `src/server/collectors/` | 只读采集器注册表：`Collector` 实现 + `resolve.ts` 名称解析 + `connection.ts` 连接/隧道工厂 |
| `src/server/scenarios.ts` | 诊断场景注册表：`ScenarioSpec`（角色、采集策略、报告语义、文案） |
| `src/server/prompts.ts` | 仅模板拼装，不写场景分支 |
| `src/server/diagnosis.ts` | 单轮诊断编排（工具调用管线、证据、报告清洗） |
| `src/server/projectService.ts` / `runService.ts` / `resourceService.ts` | 领域服务：项目/仓库/资源互斥与回滚、诊断启动/追问/重试与评估编排 |
| `src/server/routes/*` | 纯 HTTP/SSE 适配层：`system.ts` / `projects.ts` / `runs.ts` / `lab.ts` 等，依赖经 `routes/deps.ts` 注入 |
| `src/server/store.ts` | 项目/诊断/评估状态 + `state.json` 持久化/恢复/迁移 |
| `src/server/runEvents.ts` | 诊断事件发布与 SSE 订阅（`RunEventBus`） |
| `src/server/projectLock.ts` | 项目级原子互斥锁与全局维护屏障（诊断 ↔ 环境/资源修改；全局迁移/导入与所有读写互斥） |
| `src/server/main.ts` | 仅装配：状态初始化、鉴权与全局 JSON 错误中间件、注册路由、静态资源、启动与优雅关停 |
| `src/client/resourceKinds.tsx` | 客户端资源类型 UI 注册表（选项文案、徽标、图标、端点格式化） |
| `src/client/useOpsApp.ts` | 组合跨域 hooks（`useNavigation` / `useModelSettings` / `useProjectsState` / `useDiagnosisRun`）；资源表单状态局部留在 `EnvironmentsPage` |
| `src/client/api.ts` | `request` 封装（鉴权头、401 重登） |

---

## 2. 扩展点清单

### 2.1 新增资源类型

1. `src/shared/contracts.ts` · `resourceInput` 的 `z.union([...])` 增加该 kind 的 schema 分支。
2. 新建 `src/server/resourceKinds/<kind>.ts`：实现 `ResourceKindModule<'<kind>'>`（`kind` / `publicKeys` / `validate` / `inventory` / `normalize`）。
3. `src/server/resourceKinds/index.ts` · `RESOURCE_KINDS` 注册该模块。
4. `src/shared/resourceKinds.ts` · `RESOURCE_KINDS`、`RESOURCE_DEFAULT_PORTS`、`RESOURCE_FORM_DEFAULTS` 补默认值。
5. 新建 `src/server/collectors/<kind>.ts`：实现 `Collector`（`id` / `operations` / `supports` / `describe` / `describeTool` / `collect`）。
6. `src/server/collectors/index.ts` · `COLLECTORS` 注册该采集器。
7. `src/client/resourceKinds.tsx` 补齐 `RESOURCE_KIND_UI` 注册项（文案、徽标、图标、端点格式化），并在 `src/client/useResourceForm.ts` + 独立 `*ResourceFields.tsx` 补齐表单字段。
8. `src/server/architecture.test.ts` 的 fixtures 列表补该 kind 的样例。
9. 运行 `pnpm verify`。

### 2.2 新增场景（诊断模式）

1. `src/shared/contracts.ts` · `RUN_MODES` 增加 id。
2. `src/server/scenarios.ts` · `SCENARIOS` 增加 `ScenarioSpec`（role / initialStrategy / followupLead / followupRules / modeRules / reportMeaning / followupClosing / subject / originalLabel / turnLabel / failurePlaceholder / failureFallback）。
3. 客户端模式文案（`src/client/locales/zh.ts` / `en.ts`、`DiagnosisWorkspace.tsx` 模式选择）。
4. 更新 `src/server/prompts.test.ts` 与 `src/server/architecture.test.ts`（自动校验 `SCENARIOS` 与 `RUN_MODES` 一致）。
5. 运行 `pnpm verify`。

### 2.3 新增采集操作

1. `src/shared/contracts.ts` · `TOOL_OPERATIONS` 增加操作名。
2. 若属某领域动作清单，更新 `src/shared/<domain>.ts`（`runtime.ts` / `docker.ts` / `kubernetes.ts`）及对应描述函数。
3. 对应 `src/server/collectors/<kind>.ts` 的 `operations` 数组加入该操作，并在 `collect()` 实现分发。
4. 如需新的底层客户端函数，放在 server 顶层对应客户端模块（如 `dockerClient.ts`），**不要**在 route 或 collector 里直接 new 驱动客户端。
5. 更新单测；`src/server/architecture.test.ts` 自动校验 `TOOL_OPERATIONS` 被采集器恰好覆盖一次。
6. 运行 `pnpm verify`。

### 2.4 新增路由

1. 新建 `src/server/routes/<domain>.ts`，导出 `register<Domain>Routes(deps: RouteDeps)`。
2. `src/server/main.ts` 调用注册函数。
3. 需要的依赖只加在 `src/server/routes/deps.ts` 的 `RouteDeps` 类型与 `main.ts` 的装配对象中；**路由内部不 new 客户端、不直接引驱动库**。
4. 运行 `pnpm verify`。

### 2.5 替换或扩展 Agent 引擎

1. 实现 `DiagnosticAgentPort`（`src/server/agent.ts`，`run(options: AgentRunOptions)` 返回报告 JSON 字符串）。
2. 在 `src/server/kernel.ts` / `src/server/runService.ts` 的引擎装配处接入（单测与宿主嵌入可通过 `OpsServerHostOptions.agent` / `startServer({ agent })` 注入）。
3. 运行 `pnpm verify`。

### 2.6 新增 Runtime Provider

1. `src/shared/runtime.ts` · `RUNTIME_PROVIDER_IDS` 与 `RUNTIME_PROVIDERS` 增加 provider 元数据（label / defaultBasePath / actions）。
2. `src/server/runtimeProviders.ts` 实现 `RuntimeProvider` 并注册到 `getRuntimeProvider`。
3. `src/server/contracts.ts` 若需要新的默认 basePath 分支，在 `resourceInput` 里补充 `runtimeSchema(...)`。
4. `src/server/architecture.test.ts` 自动校验 `RUNTIME_PROVIDERS` 与 `getRuntimeProvider` 一致。
5. 运行 `pnpm verify`。

---

## 3. 反模式红线

- **路由里不写领域规则**：校验、回滚、互斥、inventory 都不应出现在 `routes/*.ts`；路由只做解析入参 → 调服务 → 响应。
- **路由之间不互相 import**（`routes/deps.ts` 除外）。
- **不新增 `resource.kind === 'xxx'` 分支到 routes / diagnosis / client**：资源专属逻辑放 `src/server/resourceKinds/<kind>.ts` 或 `src/shared/resourceKinds.ts`。
- **不写 `mode === 'general'` 这类模式分支到 `diagnosis.ts` / `prompts.ts`**：场景差异只能加 `src/server/scenarios.ts` 的 `ScenarioSpec`。
- **不手写 JSON Schema**：模型工具入参与报告输出契约只能由 `src/shared/contracts.ts` 的 zod 定义导出（`TOOL_INPUT_JSON_SCHEMA` / `REPORT_OUTPUT_JSON_SCHEMA`）。
- **不在客户端重复资源默认值**：默认端口、默认 socket、表单默认值统一来自 `src/shared/resourceKinds.ts`。
- **不在路由/采集器里直接 import 驱动库**（`ssh2` / `pg` / `mysql2` / `ioredis`）：统一走 `src/server/collectors/connection.ts` 或对应客户端模块。
- **不直接改例外清单**：向 `scripts/arch-allowlist.json` 的 `exceptions` / `runtimeDeps` 添加条目必须先说明原因并取得用户确认。
- **不新增运行时依赖**而不更新 `scripts/arch-allowlist.json`（新增依赖必须先征询用户）。
- **不把临时脚本/一次性文件留在 `src/`**：临时实验放 `/tmp` 或删除后再提交；`src/` 只放正式模块。

---

## 4. 代码评审清单

提交/合入前逐项确认：

1. 改动是否遵循 §1 依赖矩阵，无跨层 import（`pnpm arch:guard` 通过）。
2. 是否新增了 §3 列出的任一反模式（硬编码 kind 分支、模式分支、手写 schema、重复默认值）。
3. 若新增扩展点（资源类型 / 场景 / 采集操作 / 路由 / 引擎 / provider），是否按 §2 对应清单全部注册。
4. `src/server/architecture.test.ts` 是否已覆盖新的扩展点（fixture / 断言）。
5. `pnpm verify` 是否通过（typecheck + arch:guard + test + build）。
6. 是否有未使用导入/变量/参数（`tsconfig` 已开启 `noUnusedLocals` / `noUnusedParameters`）、无调试残留（`console.log`、临时 TODO）。
7. 是否新增运行时依赖；若有，是否已获用户确认并同步 `scripts/arch-allowlist.json`。
8. 是否触碰了 `scripts/arch-allowlist.json` 的 `exceptions`；若有，原因是否合理且已获确认。
9. 文件行数是否在预算内（`pnpm arch:guard` 的 R11）；超预算应拆分模块而不是调高预算。

### 周期性动作

- 每个里程碑或每两周运行一次 `pnpm arch:report`：查看行数 Top、TODO/FIXME 计数、运行时依赖清单、例外数量。
- `exceptions` 只减不增：清理技术债后同步删除对应例外。
- 依赖升级或新扩展落地后复查 `ARCHITECTURE.md` 与本表是否仍准确。

---

## 5. 机器门禁对照

`scripts/arch-guard.mjs` 规则表：

| 规则 ID | 检查内容 | 级别 |
|---------|---------|------|
| R1 | shared 不得依赖 server/client；第三方仅允许 `zod` | error |
| R2 | client 不得依赖 server、Node 内置模块（`node:*`）或服务端包 | error |
| R3 | server 不得依赖 client | error |
| R4 | routes 文件不得互相 import（仅允许 `routes/deps.ts`） | error |
| R5 | routes 不得直接 import 驱动库（`ssh2`/`pg`/`mysql2`/`mysql2/promise`/`ioredis`） | error |
| R6 | routes 不得直接 import `collectors/<具体实现>.ts`（只允许 `collectors/index.ts`） | error |
| R7 | resourceKinds 不得依赖 routes 或顶层编排模块（store/runEvents/projectLock/main/diagnosis） | error |
| R8 | collectors 不得依赖 routes 或顶层编排模块（store/runEvents/projectLock/main/diagnosis） | error |
| R9 | 顶层服务模块（`src/server/*.ts` 除 `main.ts`）不得依赖 routes，且只能经 `collectors/index.ts` 或 `collectors/connection.ts` 访问采集器 | error |
| R10 | `src/**` 不允许循环依赖 | error |
| R11 | 文件行数预算（见 `scripts/arch-allowlist.json` 的 `budgets`） | error |
| R12 | `package.json` `dependencies` 必须与 `scripts/arch-allowlist.json` 的 `runtimeDeps` 完全一致，且无未被 `src/` 导入的死依赖 | error |
| R13 | 例外只能来自 `scripts/arch-allowlist.json` 的 `exceptions`，每条必须含 `file`/`rule`/`reason` | guard 自检 |
| `--report` | 打印行数 Top 20、预算余量、TODO/FIXME 计数、运行时依赖、例外清单；退出码 0 | 仅输出 |
| `--quick` | 只跑 import 规则 + 预算/白名单，静默成功（供编辑器 hook 用） | — |

其他门禁：

- `tsconfig.json`：`strict` + `noUnusedLocals` + `noUnusedParameters` + `noFallthroughCasesInSwitch`。
- `src/server/architecture.test.ts`：注册表契约测试（资源类型 / 采集器与操作 / 场景与 prompt / runtime provider / Docker・K8s 动作 / inventory 与 publicResource）。
- `eslint.config.mjs`：`typescript-eslint` 推荐规则 + `no-floating-promises` / `no-misused-promises` / `consistent-type-imports` 等。
- `.github/workflows/verify.yml`：CI 上运行 `pnpm verify`。
- 门禁分层：迭代期按需用 `pnpm verify:quick`（typecheck + arch:guard）+ 受影响单文件测试；本地提交前不再强制运行完整 `pnpm verify`（约 72s），由 CI 兜底，需要时可手动运行 `pnpm verify` / `pnpm verify:commit`。护栏规则本身在 quick 与 verify 中均执行，不因分层弱化。
- Claude Code hooks（`.claude/settings.json`）：编辑后运行 `node scripts/arch-guard.mjs --quick`；Stop 时不再跑 arch-guard + tsc（避免每次回答结束卡约 18s）。

### 后续可选收紧项（暂不启用）

- `noUncheckedIndexedAccess`
- `exactOptionalPropertyTypes`
- 引入 `knip` 做死代码检测（当前不启用）
