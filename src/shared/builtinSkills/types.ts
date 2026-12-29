import type { Resource, RunMode } from '../contracts.js';
import type { RuntimeProviderId } from '../runtime.js';

/** 内置手册的资源匹配条件：满足列表中的任一项即在当前资源组展示。 */
export type BuiltinSkillResourceMatch =
  | { kind: Exclude<Resource['kind'], 'runtime'>; requireSsh?: boolean }
  | { kind: 'runtime'; provider: RuntimeProviderId };

/**
 * 内置通用排查手册（随产品发布，代码内常量）。
 * 结构采用 Goal / Workflow / Synthesize Findings / Remediation Draft 四段式，正文按本产品只读操作契约编写。
 * 项目手册同名（name 大小写不敏感）时会覆盖内置手册。
 */
export type BuiltinSkill = {
  id: string;
  name: string;
  description: string;
  content: string;
  /** 正文中会调用的顶层采集 TOOL_OPERATIONS 名，供单测与正文双向校验。 */
  operations: readonly string[];
  /** 适用的诊断模式；默认仅故障诊断与常规分析，不包含 data 数据查询。 */
  modes: readonly RunMode[];
  /** 适用的资源匹配条件（满足任一项即适用）；留空表示不依赖特定远端资源（通用应用类）。 */
  resources?: readonly BuiltinSkillResourceMatch[];
};
