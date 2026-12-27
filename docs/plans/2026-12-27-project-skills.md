# 排查手册按需加载（Project Skills）实施计划

> 执行方式：按步骤顺序执行，每步验证通过再进入下一步。涉及改动一律遵循 `ARCHITECTURE.md` 的依赖矩阵与行数预算（`diagnosis.ts` 350 行、`routes/*.ts` 250 行、`components/*.tsx` 500 行、`hooks/*.ts` 250 行）。

**目标：** 增加「内置通用 + 项目自有」两级排查手册，prompt 只注入目录，Agent 命中后通过 `skill_read` 按需读取正文。
**架构：** 内置 8 本手册为代码常量（`builtinSkills.ts`）；项目手册存 `Project.skills[]`；`skills.ts` 负责目录合并（同名项目覆盖内置）、读取与提示词片段生成；`diagnosis.ts` 的 `collect` 回调在资源解析前处理 `skill_read`（不登记证据）；`prompts.ts` 的 user prompt 拼接目录；REST CRUD 由独立 `routes/projectSkills.ts` 提供；客户端在「仓库管理」项目卡片编辑。
**技术栈：** TypeScript、zod、Express 风格路由、React（Tailwind 双主题）、node:test（`node --import tsx --test`）。

---

## 1. 需求理解

**核心目标：** 让排查套路可按场景拆分维护、按需加载，避免现有单个 `Project.knowledge`（4000 字）每轮整体注入的稀释。
**功能范围：**
- `src/shared/contracts.ts`：`SKILL_*` 上限常量、`projectSkillInput`、`ProjectSkill`、`Project.skills?`、`TOOL_OPERATIONS` 增加 `skill_read`、`toolInput` 增加 `skillId`
- `src/server/builtinSkills.ts`：8 本内置通用手册
- `src/server/skills.ts`：`skillCatalog` / `readProjectSkill` / `skillsPromptSection`
- `diagnosis.ts`：`collect` 分发 `skill_read`（不登记 evidence；`tool_start`/`tool_error` 可审计）
- `prompts.ts`：首轮与追问 user prompt 注入目录；`agentSystemPrompt` 不动
- `src/server/routes/projectSkills.ts` + `main.ts` 注册：项目手册 CRUD
- `envTransfer.ts`：导出/导入携带 `skills`
- 客户端：`ProjectSkillsEditor.tsx` + `RepositoriesPage.tsx` + `useProjectsState.ts` + `useOpsApp.ts` + `locales/{zh,en}.ts`
- 更新 `architecture.test.ts` 宿主本地操作断言与相关单测、README 功能说明

**约束条件：** 不新增运行时依赖；shared 仅依赖 zod；routes 不互相 import；`skill_read` 不进 collectors；不新增任何轮次/调用上限。

---

## 2. 现状分析

### 可复用资源
| 资源 | 路径 | 复用方式 |
|---|---|---|
| 项目知识注入 | `src/server/prompts.ts` | 参考模式（在 `projectKnowledge` 旁拼 `skillsCatalog`） |
| 宿主本地操作分发 | `src/server/diagnosis.ts`（`inventory` / `evidence_read` 分支） | 扩展 `skill_read` 分支 |
| `evidence_read` 实现 | `src/server/diagnosis.ts` | 参考：处理函数放独立模块、不登记 evidence |
| 项目知识 CRUD 与回滚 | `src/server/routes/projects.ts` | 参考：校验→修改→`persist()`，失败回滚内存 |
| 项目知识编辑 UI | `src/client/components/RepositoriesPage.tsx`、`useProjectsState.ts`、`useOpsApp.ts` | 参考模式 |
| 环境迁移 | `src/server/envTransfer.ts` | 扩充 schema 与映射 |
| 架构契约测试 | `src/server/architecture.test.ts` | 修改宿主本地操作数组 |

---

## 3. 方案设计

### 契约定义（`src/shared/contracts.ts`）
```ts
export const SKILL_NAME_MAX = 60;
export const SKILL_DESCRIPTION_MAX = 200;
export const SKILL_CONTENT_MAX = 8000;
export const SKILLS_MAX = 20;
export const projectSkillInput = z.object({
  name: z.string().trim().min(1).max(SKILL_NAME_MAX),
  description: z.string().trim().min(1).max(SKILL_DESCRIPTION_MAX),
  content: z.string().trim().min(1).max(SKILL_CONTENT_MAX),
}).strict();
export type ProjectSkill = z.infer<typeof projectSkillInput> & { id: string };
```
- `Project` 增加 `skills?: ProjectSkill[]`
- `TOOL_OPERATIONS` 末尾追加 `'skill_read'`
- `toolInput` 追加 `skillId` 字段

### 内置手册清单（`src/server/builtinSkills.ts`）
8 本：`builtin-app-config-missing`、`builtin-app-exception`、`builtin-db-connection-auth`、`builtin-mysql-slow-query`、`builtin-db-lock-deadlock`、`builtin-host-resource-pressure`、`builtin-redis-memory-pressure`、`builtin-container-k8s-unhealthy`。

每本含 `id/name/description/content/operations`，正文含 `## Goal` / `## Workflow` / `## Synthesize Findings` / `## Remediation Draft`。

### 后端设计
- `skills.ts`：`skillCatalog` / `readProjectSkill` / `skillsPromptSection`
- `prompts.ts`：`PromptInput.skillsCatalog`，首轮与追问 prompt 均拼接
- `diagnosis.ts`：`collect` 在 `resolveResourceId` 之前处理 `skill_read`（emit `tool_start`、不登记 evidence、失败 emit `tool_error`）
- `routes/projectSkills.ts`：`GET/POST/PUT/DELETE /api/v1/projects/:id/skills[/:skillId]`
- `envTransfer.ts`：项目导出/导入带 `skills`

### 前端设计
- `ProjectSkillsEditor.tsx`：列表 + 新增/编辑/删除（浅色 + `dark:` 双主题）
- `RepositoriesPage.tsx`：项目卡片「项目手册」按钮 + 条件渲染编辑器
- `useProjectsState.ts` / `useOpsApp.ts`：`skillsEditor` 状态与 CRUD 函数
- `locales/{zh,en}.ts`：新增 i18n key

---

## 4. 实施步骤

1. **契约与常量** — 修改 `src/shared/contracts.ts`；验证 `pnpm typecheck`
2. **内置手册数据** — 创建 `src/server/builtinSkills.ts`（8 本）；验证导出 8 个 id
3. **内置手册校验测试** — 创建 `src/server/builtinSkills.test.ts`；验证单测全绿
4. **skills.ts 核心逻辑** — 创建 `src/server/skills.ts`；验证 `pnpm typecheck`
5. **skills.ts 单测** — 创建 `src/server/skills.test.ts`；验证单测全绿
6. **接入 collect 分发与架构断言** — 修改 `diagnosis.ts`、`architecture.test.ts`；验证 `pnpm arch:guard` 与单测
7. **diagnosis 测试补充** — 修改 `src/server/diagnosis.test.ts`；验证单测全绿
8. **prompt 注入** — 修改 `prompts.ts`、`diagnosis.ts`；验证 `prompts.test.ts`
9. **项目手册 REST 路由** — 创建 `src/server/routes/projectSkills.ts`、修改 `main.ts`；验证 `pnpm arch:guard`
10. **环境导出/导入携带 skills** — 修改 `src/server/envTransfer.ts`；验证 `envTransfer.test.ts`
11. **客户端状态与 API** — 修改 `useProjectsState.ts`、`useOpsApp.ts`；验证 `pnpm typecheck`
12. **客户端编辑器组件与入口** — 创建 `ProjectSkillsEditor.tsx`、修改 `RepositoriesPage.tsx`；验证 `pnpm build`
13. **i18n** — 修改 `locales/zh.ts`、`en.ts`；验证 `pnpm typecheck`
14. **文档更新** — 修改 `README.md`
15. **整体回归** — `pnpm verify:quick` + 相关单测 + `pnpm build`

---

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对 |
|---|---|---|---|
| 内置手册引用不存在的操作/配方名 | 中 | 中 | `operations` 字段 + 单测强制属于 `TOOL_OPERATIONS` |
| 模型未先调用 `skill_read` 就采集 | 中 | 中 | 指引句写 `FIRST`；评测可统计 |
| `diagnosis.ts` 接近 350 行预算 | 中 | 低 | 逻辑放 `skills.ts`，`diagnosis.ts` 仅加分支与一个入参 |
| `main.ts` 注册后超 220 行 | 低 | 低 | 只增 1 import + 1 调用 |
| 环境导出 schema 变严格导致旧包导入失败 | 低 | 中 | `skills` 为 optional |

## 6. 预估工作量

**总计：约 1 天**
