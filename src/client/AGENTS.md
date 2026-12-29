# `src/client/AGENTS.md` — 前端开发指南

> 配合根目录 `AGENTS.md` 与 `ARCHITECTURE.md` 阅读。前端严禁 import `src/server/**`、`node:*` 或服务端包（`arch-guard` R2）。

## 1. 应用骨架与状态分层

- **启动入口**：`src/client/main.tsx` 引入离线字体 `@fontsource/noto-sans-sc`、`i18n.ts`、`index.css` 后挂载 `App.tsx`。
- **鉴权与工作区外壳**：`src/client/App.tsx` 先校验本地访问令牌（`AuthGate.tsx`），通过后渲染 `Workspace`（左侧 `ActivityRail.tsx` + 顶部 `WorkspaceHeader.tsx` + 6 个工作区视图）：
  - `components/DiagnosisWorkspace.tsx`（分析与诊断，含 `ContextSidebar.tsx`、`CollectionTrace.tsx`、`SkillDraftDialog.tsx`）
  - `components/RepositoriesPage.tsx`（仓库管理，含 `ProjectSkillsEditor.tsx`、`DirectoryPickerModal.tsx`）
  - `components/EnvironmentsPage.tsx`（环境与资源管理，含 `DuplicateResourcePanel.tsx` 与各资源表单字段组件）
  - `components/TransferPage.tsx`（环境包导出/导入）
  - `components/StoragePage.tsx`（数据目录迁移）
  - `components/ModelSettingsPage.tsx`（多模型配置管理）
- **状态管理边界**：
  - `src/client/useOpsApp.ts` 负责组合 4 个域 Hook：`hooks/useNavigation.ts`、`hooks/useModelSettings.ts`、`hooks/useProjectsState.ts`、`hooks/useDiagnosisRun.ts`，对外提供统一的 `OpsState`。
  - 资源创建/编辑表单状态保持局部在 `EnvironmentsPage.tsx` 与 `useResourceForm.ts` 中，不要提升进 `useOpsApp.ts`。

## 2. API 请求与鉴权约定

- 常规 JSON 请求统一走 `src/client/api.ts` 的 `request<T>(url, init)`：
  - 自动携带 `Authorization: Bearer <token>`（`auth.ts`）与 `Content-Type: application/json`。
  - 自动解包服务端 `{ data }` 响应体（`204` 返回 `undefined`）。
  - 遇到 `401` 自动触发 `AUTH_REQUIRED_EVENT` 切回 `AuthGate` 登录页。
- 仅 SSE 事件流或文件导出等非标准 JSON 场景直接复用 `authHeaders()`，并同样处理 `401`。

## 3. 资源类型 UI 与默认值

- 资源展示元数据（名称、徽标、图标、端点格式化）集中注册在 `src/client/resourceKinds.tsx`（`RESOURCE_KIND_UI`），**禁止**在页面组件中散落 `resource.kind === '...'` 分支。
- 每类资源表单字段拆分为独立组件 `src/client/components/*ResourceFields.tsx`，由 `useResourceForm.ts` 统一管理草稿与提交转换。
- 默认端口、Docker 默认 socket 与表单默认值统一从 `src/shared/resourceKinds.ts` 导入，不得在客户端重复硬编码。

## 4. 样式与暗色主题（Tailwind CSS v4）

- 设计 Token 与主题切换定义在 `src/client/index.css`（`@theme` + `@custom-variant dark` 驱动 `<html class="dark">` + `obsidian-*` 色阶）。
- **重要坑位**：新增任何自定义基础 CSS 必须放在 `@layer base` 内，避免未分层规则覆盖 `@layer utilities`（如 `dark:bg-obsidian-*`）。
- 优先复用 `src/client/styles.ts` 中的高频类名常量（`btnPrimary`、`btnSecondary`、`btnDanger`、`input`、`textarea`、`card`、`cardMuted`、`eyebrow`、`sectionTitle`、`label`、`hint`、`iconButton`），保持视觉统一。

## 5. 国际化（i18n）强制同步

- 所有用户可见文本必须经 `useTranslation()` 或 `i18n.t(...)` 读取，禁止在组件或报错提示中硬编码中文/英文文案。
- 增删改任意文案 key 时，**必须同时更新 `src/client/locales/zh.ts` 与 `src/client/locales/en.ts`** 并保持 key 路径完全对称。

## 6. 预算与测试

- **文件行数预算（`scripts/arch-allowlist.json`）**：`useOpsApp.ts` ≤ 200、`hooks/*.ts` ≤ 250、`src/client/*.tsx` ≤ 350、`src/client/*.ts` ≤ 420、`components/*.tsx` ≤ 500。
- **纯逻辑单测**：复杂前端纯函数逻辑（如轨迹归并 `trace.ts`、项目记忆 `lastProject.ts`）独立为 `.ts` 模块并编写同目录 `*.test.ts`，用 `node --import tsx --test src/client/<name>.test.ts` 验证。
- 改动后运行 `pnpm verify:quick`（覆盖 `tsconfig.client.json` 类型检查与 `arch-guard`）。
