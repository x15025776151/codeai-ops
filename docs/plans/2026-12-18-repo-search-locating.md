# 诊断工具仓库搜索/定位能力增强 实施计划

**目标：** 把诊断 Agent 的仓库定位能力从「字面搜索 + 猜路径」补强为「目录浏览 → 多条件检索 → 精准读取 → 历史追溯」的只读工具集，减少猜错路径和漏搜。

**方案概述：** 在现有 `repo` 采集器上扩展只读操作（`repo_list` / `repo_log` / `repo_show` / `repo_blame`），重写 `repo_search`（git grep 驱动，支持正则、路径过滤、上下文、未跟踪文件），修复 `repo_read` 参数解析与错误提示，复用 `isSource` 安全边界与无 shell 的 `execFile` 调用。

## 操作矩阵

| 操作 | 入参 | 行为 | 输出上限 |
|---|---|---|---|
| `repo_list`（新） | `argument` = 相对目录路径，空=根目录 | 列出直接子目录/文件；排除 `.`开头、`node_modules`、`vendor`、敏感名与符号链接 | 300 项，超出标记 `truncated`+`total` |
| `repo_search`（增强） | `argument`=pattern；可选 `pathGlob`、`regex`、`contextLines`(0–3) | `git grep --untracked`；`isSource` 过滤；无命中给出已扫描文件数 | 16KB，尾部 `[OUTPUT TRUNCATED: ...]` |
| `repo_read`（修复） | `path` 或 `path:start-end`（兼容 `path:start:end`） | 错误分因；目录提示用 `repo_list`；不存在给相近路径 | 32KB |
| `repo_log`（新） | `argument` = 可选路径/目录过滤 | `git log -n 20 --date=short --format="%h %ad %an %s" [-- path]` | 32KB |
| `repo_show`（新） | `argument` = `<7–40位SHA>` 或 `<SHA>:<path>` | 提交详情（stat+patch）或某提交下某文件内容 | 32KB / 4MB maxBuffer |
| `repo_blame`（新） | `argument` = `path` 或 `path:start-end` | `git blame [-L start,end] -- path` | 32KB |
| `repo_diff`（不变） | 可选路径过滤 | 生产 commit vs HEAD | 32KB |

## 实施步骤

1. 修复 `repo_read` 参数解析与错误提示（`src/server/repository.ts`）
2. 扩展输入 schema（`src/shared/contracts.ts`、`src/server/codeaiAgent.ts`）
3. 实现 `repo_list`（`src/server/repository.ts`）
4. 重写 `searchSource`（`src/server/repository.ts`、`src/server/collectors/repo.ts`）
5. 实现 `repo_log` / `repo_show` / `repo_blame`（`src/server/repository.ts`）
6. 接入采集器、诊断分发与 prompt 引导（`repo.ts`、`diagnosis.ts`、`prompts.ts`）
7. 前端时间线标签与 i18n 文案（`trace.ts`、`CollectionTrace.tsx`、`locales/zh.ts`、`locales/en.ts`）
8. 补充测试并全量验证（`repository.test.ts`、`collectors.test.ts`、`prompts.test.ts`）

完整细节见本轮对话中的实施步骤说明。验证命令：`npm test`、`npm run build`。
