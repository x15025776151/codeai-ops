# 代码仓生产 commit 按资源组配置 + 线上版本切换 实施计划

> 2026-12-21 确认执行：全部需求（Phase A + Phase B）均实施。

## 目标

1. 仓库的「生产 commit」按资源组（environment）分别配置，输入时服务端强制校验 commit 存在于本机 Git 历史（`git rev-parse --verify <sha>^{commit}`），校验通过后规范化为完整 40 位 SHA。
2. 诊断时按所选资源组的生产 commit 创建只读 detached `git worktree`，让 `repo_list/read/search/blame/log/show/symbols/trace/architecture` 与 Codebase Memory 索引命中线上版本；未配置的资源组回退本地工作区，`repo_diff` 报该资源组未配置。

## 数据模型

```ts
// src/shared/contracts.ts
Repository.productionCommits?: Record<environment, sha>
repositoryCommit(repository, environment) // 读取当前资源组 commit
```

旧 `productionCommit` 迁移到 `productionCommits.default`（`state.json` `STATE_VERSION` 4→5；环境包旧字段兼容读取）。

## 服务端

- `src/server/repository.ts`：`resolveCommit`、`resolveRepositoryCommits`（校验 + 规范化）、导出 `runGit`。
- `src/server/store.ts`：迁移旧字段、`makeRepository` 接收 `productionCommits`。
- `src/server/routes/projects.ts`：创建/添加/更新仓库时强制校验，PATCH 按资源组合并/清空；删除或修改 commit 后清理 worktree。
- `src/server/diagnosis.ts` / `prompts.ts` / `collectors/repo.ts`：按 `run.environment` 解析 commit；仓库工具切到 worktree 根。
- `src/server/repoWorktree.ts`（新增）：worktree 创建/复用/清理；数据目录由 `main.ts` 注入。
- `src/server/routes/codebaseMemory.ts`：`environment` 查询参数确定索引目标根。
- `src/server/envTransfer.ts` + `src/shared/envTransfer.ts`：导出/导入 `productionCommits`，兼容旧 `productionCommit`，不存在的 commit 产生 warning。

## 客户端

- `useProjectsState.ts`：新增表单写 `productionCommits.default`，编辑表单维护 `productionCommits` 映射。
- `RepositoriesPage.tsx`：按资源组编辑/展示生产 commit；CBM 区可选目标资源组。
- `ContextSidebar.tsx`：按资源组展示生产 commit。
- `locales/zh.ts` / `en.ts`：新增文案 key，双主题样式沿用现有 `input`/slate + `dark:` 类。

## 验证

- 单测：`repository.test.ts`（resolveCommit、worktree 创建/复用/清理）、`api.test.ts`（按组保存/合并/清空、不存在 commit 400、旧状态迁移）、`diagnosis.test.ts`（按资源组取 commit、worktree 读到线上版本文件）、`envTransfer.test.ts`（往返与旧字段兼容）。
- 门禁：`pnpm verify:quick`（typecheck + arch guard），受影响单测逐个运行。
