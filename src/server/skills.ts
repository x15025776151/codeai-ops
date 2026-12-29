import type { Project, Resource, RunMode } from '../shared/contracts.js';
import { BUILTIN_SKILLS, type BuiltinSkill, type BuiltinSkillResourceMatch } from '../shared/builtinSkills.js';

export type SkillSummary = { id: string; name: string; description: string; source: 'builtin' | 'project' };
export type SkillCatalogOptions = {
  /** 诊断模式；传入时仅保留适用该模式的内置手册，项目自有手册始终保留。 */
  mode?: RunMode;
  /** 当前资源组已启用的资源清单；传入时仅保留匹配这些资源的内置手册，项目自有手册始终保留。 */
  resources?: readonly Resource[];
};

function matchesResource(resource: Resource, match: BuiltinSkillResourceMatch): boolean {
  if (match.kind === 'runtime') return resource.kind === 'runtime' && resource.provider === match.provider;
  if (match.kind === 'docker' && match.requireSsh) return resource.kind === 'docker' && Boolean(resource.ssh);
  return resource.kind === match.kind;
}

function matchesBuiltinSkill(skill: BuiltinSkill, options?: SkillCatalogOptions): boolean {
  if (options?.mode && !skill.modes.includes(options.mode)) return false;
  if (options?.resources && skill.resources?.length) {
    return skill.resources.some(match => options.resources!.some(resource => matchesResource(resource, match)));
  }
  return true;
}

/** 合并内置与项目手册目录：同名（大小写不敏感）项目手册覆盖内置；按需依据模式与当前资源组裁剪内置手册。 */
export function skillCatalog(project: Pick<Project, 'skills'>, options?: SkillCatalogOptions): SkillSummary[] {
  const byName = new Map<string, SkillSummary>();
  for (const skill of BUILTIN_SKILLS) {
    if (!matchesBuiltinSkill(skill, options)) continue;
    byName.set(skill.name.toLowerCase(), { id: skill.id, name: skill.name, description: skill.description, source: 'builtin' });
  }
  for (const skill of project.skills ?? []) {
    byName.set(skill.name.trim().toLowerCase(), { id: skill.id, name: skill.name, description: skill.description, source: 'project' });
  }
  return [...byName.values()];
}

/** 按 id 精确匹配或 name 唯一匹配读取手册正文；未命中报错并列出可选条目。 */
export function readProjectSkill(project: Pick<Project, 'skills'>, query: string | undefined): string {
  const catalog = skillCatalog(project);
  const value = (query ?? '').trim();
  let found = catalog.find(item => item.id === value);
  if (!found && value) {
    const byName = catalog.filter(item => item.name.toLowerCase() === value.toLowerCase());
    if (byName.length === 1) found = byName[0];
  }
  if (!found) {
    const options = catalog.map(item => `${item.id} — ${item.name} (${item.source})`).join('; ');
    throw new Error(`Unknown skill. Use an id or unique name from the skills catalog: ${options}`);
  }
  const content = found.source === 'builtin'
    ? BUILTIN_SKILLS.find(skill => skill.id === found.id)!.content
    : project.skills!.find(skill => skill.id === found.id)!.content;
  return `<skill id="${found.id}" name="${found.name}" source="${found.source}">\nThese are troubleshooting directions, not evidence. Follow the steps with read-only collect operations; every conclusion in the final report must still cite collected evidence IDs.\n${content}\n</skill>`;
}

/** 注入 user prompt 的手册目录段：只含 id/name/description/source，不含正文；目录为空时返回空串。 */
export function skillsPromptSection(project: Pick<Project, 'skills'>, options?: SkillCatalogOptions): string {
  const catalog = skillCatalog(project, options).map(({ id, name, description, source }) => ({ id, name, description, source }));
  if (!catalog.length) return '';
  return ` Available troubleshooting skills (procedures/directions, not evidence; distinct from project knowledge facts): ${JSON.stringify(catalog)}. After inventory (or alongside it when a skill clearly matches the symptom), call collect with {"operation":"skill_read","skillId":"<id>"} and use its Workflow as the primary read-only investigation path; adapt steps to the resources present in inventory, follow concrete new leads if evidence points elsewhere, and do not repeat always-on facts from project knowledge as skill steps.`;
}
