import { APP_AND_DB_SKILLS } from './builtinSkills/appAndDb.js';
import { INFRA_SKILLS } from './builtinSkills/infra.js';
import { RUNTIME_AND_APM_SKILLS } from './builtinSkills/runtimeAndApm.js';
import type { BuiltinSkill } from './builtinSkills/types.js';

export type { BuiltinSkill, BuiltinSkillResourceMatch } from './builtinSkills/types.js';

/** 内置通用排查手册汇总（覆盖全部 11 类只读资源与常见故障场景）。 */
export const BUILTIN_SKILLS: BuiltinSkill[] = [
  ...APP_AND_DB_SKILLS,
  ...INFRA_SKILLS,
  ...RUNTIME_AND_APM_SKILLS,
];
