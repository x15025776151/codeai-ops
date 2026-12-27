# 排查手册沉淀推荐（按钮带推荐标识）实施计划

> 计划保存位置：`docs/plans/2026-12-27-skill-recommendation.md`
> 前置：`docs/plans/2026-12-27-skill-draft-from-run.md`（沉淀基础功能）

**目标：** 对已完成的诊断会话，用确定性规则评估是否值得沉淀为排查手册；值得时报告区「沉淀为排查手册」按钮显示「推荐」标识与原因提示，点击流程不变。
**架构：** 纯函数 `src/server/skillRecommendation.ts`（不访问网络、不读写存储）→ `routes/skillDraft.ts` 增加 `GET /api/v1/runs/:id/skill-recommendation` → `DiagnosisWorkspace.tsx` 在 run 完成时拉取并在按钮上显示徽标与 tooltip。不调模型、不落库、不改诊断循环。

## 判据

硬门槛（任一不过不推荐）：G1 已完成；G2 有最终报告；G3 至少 1 条接地结论（非 low 且 evidenceIds 命中真实证据）；G4 采集调用 ≥3 次且去重操作 ≥2；G5 证据来源类型 ≥2；G6 路径无 `skill_read`；G7 模式为 incident。

评分：硬门槛全过基础 60；changeDrafts 或 nextSteps ≥1 → +20；findings ≥2 → +10；`tool_error` ≥3 → −15；`recommended = 硬门槛全过 && score ≥ 60`。

## 实施步骤

1. `SkillRecommendation` 类型（`src/shared/contracts.ts`）
2. `src/server/skillRecommendation.ts` 纯函数 `recommendSkill(run, project)`
3. `src/server/skillRecommendation.test.ts` 单测
4. `routes/skillDraft.ts` 追加 GET 路由
5. `DiagnosisWorkspace.tsx` 拉取 + 徽标/tooltip
6. i18n 2 个 key
7. README
8. 回归与冒烟
