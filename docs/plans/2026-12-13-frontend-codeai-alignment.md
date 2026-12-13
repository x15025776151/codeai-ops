# 前端对齐 CodeAI 设计体系 实施计划（已执行）

> 日期：2026-12-13 · 状态：已完成

**目标**：把 ops-prototype 前端从原生 CSS 深绿单主题迁移到 CodeAI 的 Tailwind v4 设计体系与骨架，为后续作为模块集成进 `codeai-web-cc` 做准备。

**范围**：完整对齐（设计 token + lucide 图标 + 组件拆分 + i18n 中英）、CodeAI 式骨架（48px 活动栏 + 页头 + 圆角卡片）、深浅双主题（`codeai_theme` / `html.dark`，与宿主同源）。

---

## 落地结构

```
src/client/
  main.tsx              # 只做 createRoot + 字体/CSS/i18n 引入
  App.tsx               # 骨架：ActivityRail + WorkspaceHeader + 板块切换
  useOpsApp.ts          # 原 main.tsx 的全部状态、SSE、CRUD 动作（逻辑原样搬运）
  useTheme.ts           # codeai_theme 持久化 + <html>.dark 同步
  i18n.ts               # react-i18next 初始化
  locales/zh.ts|en.ts   # ops.* 扁平命名空间；en 以 Record<keyof zh,string> 约束
  index.css             # Tailwind v4 + @theme + 深浅主题变量/工具类重映射
  styles.ts             # btnPrimary / input / card / eyebrow 等类名常量
  CollectionTrace.tsx   # 逻辑不变，JSX 改 Tailwind + 双主题
  components/
    ActivityRail.tsx    # 4 个板块 + 主题/语言切换
    WorkspaceHeader.tsx # 标题 + 模型状态胶囊
    Pager.tsx
    DiagnosisWorkspace.tsx
    ContextSidebar.tsx
    RepositoriesPage.tsx
    EnvironmentsPage.tsx
    ModelSettingsPage.tsx
```

保留不动：`trace.ts`、`trace.test.ts`、`src/shared/*`、`src/server/*`。

## 关键约定

- 主题 key `codeai_theme`（`light|dark`，默认 dark）；首帧脚本防闪烁，支持 `?theme=` 预览。
- 语言 key `codeai_language`（`zh|en`，默认 zh），默认中文 fallback。
- i18n 统一 `ops.*` 命名空间，避免与 CodeAI 语言包冲突。
- 颜色只走 token / Tailwind 类，不硬编码 hex；所有组件同时书写 Light / Dark。
- 资源校验提示与模型设置消息改用语义 code（`validating` / `fingerprint-done` / `saved` 等），在组件层 translate，服务端错误原样展示。

## 验证

- `tsc -p tsconfig.json --noEmit` 通过
- `pnpm build` 通过
- `pnpm test` 75/75 通过
- 无头 Chrome 截图核对：深/浅主题像素分别为 `#1e1f22/#2b2d30` 与 `#f8fafc/#ffffff`；四个板块与中英切换均正常渲染
