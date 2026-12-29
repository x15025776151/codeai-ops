# AGENTS.md — `ops-prototype` (Ops Desk)

> 本文件是所有 AI 编程 Agent 的根目录通用入口；架构分层、扩展点清单、反模式红线与机器门禁规则的**唯一真源**见 `ARCHITECTURE.md`。

## 1. 项目定位与技术栈

`ops-prototype` 是独立运行的 AI 运维**只读**诊断原型（Ops Desk）：前端 SPA + Node 服务端，支持开发联调、单文件可执行程序（Node SEA）与 Linux / CentOS 7 Docker 打包。

| 维度 | 栈与版本 | 说明 |
|------|----------|------|
| 运行时 / 包管理 | Node `22.x`（`.nvmrc`） / `pnpm` 10 | ESM（`"type": "module"`） |
| 语言与编译 | TypeScript `5.7`（`strict` + `module: NodeNext`） | 分离 `tsconfig.server.json` / `tsconfig.client.json` / `tsconfig.json` |
| 服务端 | Express 5 + Zod v4 | 端口默认 `38771`，数据目录默认 `~/.codeai-ops`（`CODEAI_OPS_HOME` 可覆盖） |
| 客户端 | React 19 + Vite 6 + Tailwind CSS v4 + `i18next` | 开发端口 `38772`（`/api` 代理到 `38771`），构建产物输出到 `public-build/` |
| 测试框架 | Node 内置 `node:test` + `node:assert/strict` | 通过 `tsx --test` 运行，**不是** Vitest / Jest |
| 架构门禁 | `scripts/arch-guard.mjs` + `scripts/arch-allowlist.json` | 检查分层依赖、循环依赖、文件行数预算、运行时依赖白名单 |

## 2. 常用命令速查

```sh
# 开发联调
pnpm dev                                              # 同时启动 API (38771) 与 Vite (38772)
pnpm dev:api / pnpm dev:web                           # 独立终端分别启动后端 / 前端

# 迭代期轻量校验（推荐日常按需执行）
pnpm verify:quick                                     # typecheck + arch:guard
pnpm arch:guard                                       # 仅跑架构与行数预算门禁
pnpm arch:report                                      # 查看文件行数 Top 20、预算余量、TODO/FIXME 与依赖
node --import tsx --test src/server/<name>.test.ts    # 跑受影响的单文件测试
node --import tsx --test src/server/architecture.test.ts  # 契约与注册表一致性测试

# 完整校验与评测触发（CI .github/workflows/verify.yml 运行完整 pnpm verify）
pnpm lint                                             # eslint src
pnpm test                                             # 全量服务端与前端单测
pnpm verify:commit                                    # lint + test + build
pnpm verify                                           # typecheck + arch:guard + lint + test + build（约 72s）
pnpm eval:suggest                                     # 改动诊断链路后查看受影响的 lab 评测场景与命令

# 构建与发布产物
pnpm build                                            # dist/（server）+ public-build/（client）
pnpm build:binary && pnpm verify:binary               # 构建并冒烟验证单文件 SEA 二进制
pnpm docker:build:linux / pnpm docker:build:centos7   # Linux / CentOS 7 容器化构建
```

## 3. 目录导航与分层上下文（按需读取）

改动特定子目录前，先读对应子目录的 `AGENTS.md`：

| 路径 | 职责 / 延伸指南 |
|------|-----------------|
| `ARCHITECTURE.md` | **架构唯一真源**：分层依赖矩阵、6 类扩展点清单、反模式红线、代码评审清单与 `arch-guard` 规则 |
| `CLAUDE.md` | Claude Code 入口（编码行为准则、护栏与 `.claude/settings.json` hooks） |
| `src/shared/` | 前后端共享 Zod 契约（`contracts.ts`）、资源默认值（`resourceKinds.ts`）、动作清单与内置排查手册；第三方依赖**仅允许 `zod`** |
| `src/server/` | 服务端实现 → 详读 `src/server/AGENTS.md` |
| `src/client/` | 前端 SPA 实现 → 详读 `src/client/AGENTS.md` |
| `test-environment/` | Docker Compose 隔离故障评测夹具与 15 个场景 → 详读 `test-environment/AGENTS.md` |
| `scripts/` | 架构门禁（`arch-guard.mjs`）、评测辅助（`eval-suggest.ts` / `lab-eval.mjs`）、SEA 与 Docker 打包脚本 |
| `vendor/` | 离线打包的内部依赖（`@codeai/agent-core` / `@codeai/agent-runtime`） |
| `docs/plans/` | 历史功能设计方案（了解既有设计背景，非实时真源） |
| `README.md` | 完整产品使用文档与资源接入说明 |

## 4. 核心领域术语

> 注意区分：本仓库本身是 **Ops Desk 产品源码**；产品内管理的「项目（Project）」「项目知识（knowledge）」「排查手册（skills）」是产品运行时给诊断 Agent 使用的业务实体，勿与本仓库的开发文档混淆。

- **Project（项目）**：绑定多个本地 Git `Repository`、多个运维 `Resource`、`knowledge`（长期事实，≤4000 字）与 `skills`（按需加载的排查手册，最多 20 本）。
- **Environment（资源组）**：项目内资源分组，默认 `default`（大小写不敏感、统一转小写存储）；同一诊断只可见所选资源组内已启用资源，SSH 跳板机 `via` 必须与依赖资源同组。
- **Run / Turn / Evidence / Report**：一次诊断会话（`Run`）包含多轮追问（`Turn`）、采集证据（`Evidence`）与结构化结论（`Report`）；报告落盘前服务端执行 `grounding.ts` 证据接地校验。
- **RunMode（会话模式）**：`incident`（故障诊断）/ `general`（常规分析）/ `data`（数据查询），差异全部定义在 `src/server/scenarios.ts`。
- **AgentEngineId**：`codeai`（默认）或 `claude`，通过 `DiagnosticAgentPort` 适配。

## 5. 通用编码约定与高频坑位

1. **ESM `NodeNext` 必须写 `.js` 相对后缀**：`src/` 下所有相对导入必须写 `.js`（例如 `import { x } from './foo.js'`），即使目标文件是 `.ts` / `.tsx`；漏写后缀会导致 `tsc` / 运行时报错。
2. **严格 TypeScript 与 ESLint**：
   - `tsconfig.json` 开启 `strict`、`noUnusedLocals`、`noUnusedParameters`、`noFallthroughCasesInSwitch`；有意未用参数/变量须以 `_` 开头。
   - `eslint.config.mjs` 强制 `no-floating-promises`、`no-misused-promises`、`consistent-type-imports`、`eqeqeq: smart`、`@ts-expect-error` 至少 6 字说明。
3. **架构护栏速记（完整规则见 `ARCHITECTURE.md`）**：
   - 任何跨层改动或新增扩展点前先读 `ARCHITECTURE.md §2` 对应清单。
   - 禁止在 routes / diagnosis / client 新增 `resource.kind === ...` 分支；资源专属逻辑只落在 `src/server/resourceKinds/`、`src/shared/resourceKinds.ts`、`src/client/resourceKinds.tsx`。
   - 禁止在 `diagnosis.ts` / `prompts.ts` 写模式分支；场景差异只落在 `src/server/scenarios.ts`。
   - 模型工具与报告 Schema 只由 `src/shared/contracts.ts` 的 Zod 导出，禁止手写 JSON Schema。
   - 禁止绕过 `scripts/arch-guard.mjs`；不得擅自修改 `scripts/arch-allowlist.json` 的 `exceptions` / `runtimeDeps`（新增运行时依赖前先征询用户）。
   - 不把临时脚本或一次性文件留在 `src/`。
4. **只读与安全底线**：采集器严格只读，绝不接受任意 shell/写操作；凭据走加密 `SecretStore`，不得写入 `state.json`、日志或对外 API 响应。
5. **评测回归**：改动命中 `src/server/evalTrigger.ts` 规则表后，先运行 `pnpm eval:suggest` 确认是否需要跑 lab 评测或单测。
6. **行为准则**：先思考再编码（存在多种解读或假设时先向用户澄清）；极简优先、外科手术式改动（不顺手重构无关代码、不删既有死代码）；以可验证测试/门禁闭环交付。
