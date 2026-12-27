# 从已完成诊断沉淀排查手册（Skill Draft）实施计划

> 计划保存位置：`docs/plans/2026-12-27-skill-draft-from-run.md`

**目标：** 在已完成诊断的报告区增加「沉淀为排查手册」入口：点击后由服务端确定性骨架 + 当前模型改写生成可编辑草稿，用户确认后保存为项目排查手册。
**架构：** 新 `src/server/skillDraft.ts` 负责骨架提取、prompt 构造、JSON 解析与操作白名单校验；`src/server/routes/skillDraft.ts` 暴露 `POST /api/v1/runs/:id/skill-draft`；模型调用复用已有 `ModelConfigService.complete()`；客户端新增 `SkillDraftDialog`，保存复用现有项目手册 POST 路由；不新增数据结构、不改诊断循环、不改 `skill_read` 机制。

## 关键约束

- 不自动保存；LLM 只在用户点击后调用一次
- 不把 `evidence.table` 或完整原始数据送进模型；摘要走 `excerpt()`（已脱敏 + 截断）
- 复用现有 `Project.skills[]`、`skills.ts` 目录注入与 `skill_read`、现有项目手册 CRUD
- 不新增运行时依赖；不改 `TOOL_OPERATIONS` / 诊断工具面；不加任何诊断预算上限
- 测试项目（lab）run 不可沉淀

## 实施步骤

1. 契约类型 `SkillDraft`（`src/shared/contracts.ts`）
2. `src/server/skillDraft.ts`：`lastReport` / `toolCallSummary` / `keyEvidenceExcerpts` / `buildSkillDraftPrompt` / `parseSkillDraft` / `assertDraftOperations` / `generateSkillDraft`
3. `src/server/skillDraft.test.ts` 单测
4. `src/server/routes/skillDraft.ts` + `main.ts` 注册
5. i18n 5 个 key + README
6. `src/client/components/SkillDraftDialog.tsx`
7. `DiagnosisWorkspace.tsx` 按钮与弹窗挂载
8. 回归与冒烟
