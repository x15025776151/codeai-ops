# ops-prototype 架构防偏离与垃圾代码治理 实施计划

**日期**：2026-12-18
**状态**：已实施（步骤 11 knip 按用户要求跳过）

**目标**：用「文档真源 + 机器门禁 + 契约测试 + AI 工作流钩子 + 定期体检」五层机制，防止规模增长后 AI coding 堆积重复/临时代码与架构偏离。

## 实施内容

1. **`ARCHITECTURE.md`**：架构真源。分层依赖矩阵、目录职责、扩展点清单（资源类型 / 场景 / 采集操作 / 路由 / 引擎 / Runtime Provider）、反模式红线、代码评审清单、机器门禁对照（R1–R13）、周期体检动作。
2. **`CLAUDE.md`**：追加「架构护栏（强制）」章节，指向 `ARCHITECTURE.md` 与 `pnpm verify`，禁止随意修改例外清单与新增运行时依赖。
3. **`scripts/arch-guard.mjs`**（零新增依赖，用已有 `typescript` AST 解析 import）：
   - R1–R9 分层 import 规则（shared/client/server/routes/resourceKinds/collectors/顶层服务）
   - R10 循环依赖检测（修复了 `kubernetesClient.ts` ↔ `kubernetesExec.ts` 的类型循环：`K8sConnection` 迁到 `kubernetesExec.ts` 并由 client 再导出）
   - R11 文件行数预算（`scripts/arch-allowlist.json` 的 `budgets`）
   - R12 运行时依赖白名单（`package.json` dependencies ↔ `runtimeDeps`）
   - R13 例外表自检（`exceptions` 条目必须含 file/rule/reason）
   - `--quick`（编辑器 hook 用）、`--report`（行数 Top、TODO/FIXME 计数、依赖、例外）
4. **`package.json` scripts**：`typecheck` / `arch:guard` / `arch:report` / `verify:quick` / `verify` / `lint`。
5. **`tsconfig.json`**：开启 `noUnusedLocals`、`noUnusedParameters`、`noFallthroughCasesInSwitch`；修复存量 6 处未用声明（`connectors.ts` 死函数 `forward`、`repository.ts` 未用形参等）。
6. **`src/server/architecture.test.ts`**：10 项注册表契约测试（resourceInput ↔ RESOURCE_KINDS、模块完整性、采集器 ↔ TOOL_OPERATIONS、采集器描述与路由覆盖、SCENARIOS ↔ RUN_MODES、prompt 由 ScenarioSpec 驱动、runtime provider 一致、Docker/K8s 动作一致、inventory/publicResource/normalize 遵循模块声明）。
7. **`.claude/settings.json`**：合并追加 PostToolUse（`Write|Edit|MultiEdit|NotebookEdit` → `node scripts/arch-guard.mjs --quick || exit 2`）与 Stop（`arch-guard --quick && tsc --noEmit || exit 2`），保留原有归因与音频 hook。
8. **`README.md`**：验证章节补充 `pnpm verify` 等命令与指向 `ARCHITECTURE.md` 的指引。
9. **ESLint**：devDependencies 增加 `eslint`、`typescript-eslint`；`eslint.config.mjs` 使用类型信息规则（`no-floating-promises`、`no-misused-promises` 等），测试文件放宽 floating 规则。
10. **CI**：`.github/workflows/verify.yml` 在 push/PR 上运行 `pnpm verify`。
11. **跳过**：knip 死代码检测（用户确认不需要）。

## 验证

- `node scripts/arch-guard.mjs` → `arch-guard: OK (123 files)`
- `./node_modules/.bin/tsc -p tsconfig.json --noEmit` → 通过
- `./node_modules/.bin/eslint src` → 0 error（3 个 `consistent-type-imports` warning 为存量测试文件 import() 类型标注）
- 全量测试（含新增 10 项契约测试）→ 通过
- `vite build` → 通过
- arch-guard 负向验证：临时在 routes 写违规 import 能报 R4/R5 并退出 1，清理后恢复 OK

## 周期动作

每个里程碑或每两周运行一次 `pnpm arch:report`；`exceptions` 只减不增；新增扩展点按 `ARCHITECTURE.md` §2 清单操作。
