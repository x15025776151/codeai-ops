import type { Project } from '../shared/contracts.js';
import { BUILTIN_SKILLS } from '../shared/builtinSkills.js';

export type SkillSummary = { id: string; name: string; description: string; source: 'builtin' | 'project' };

/** 合并内置与项目手册目录：同名（大小写不敏感）项目手册覆盖内置。 */
export function skillCatalog(project: Pick<Project, 'skills'>): SkillSummary[] {
  const byName = new Map<string, SkillSummary>();
  for (const skill of BUILTIN_SKILLS)
    byName.set(skill.name.toLowerCase(), { id: skill.id, name: skill.name, description: skill.description, source: 'builtin' });
  for (const skill of project.skills ?? [])
    byName.set(skill.name.trim().toLowerCase(), { id: skill.id, name: skill.name, description: skill.description, source: 'project' });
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

/** 注入 user prompt 的手册目录段：只含 id/name/description/source，不含正文。 */
export function skillsPromptSection(project: Pick<Project, 'skills'>): string {
  const catalog = skillCatalog(project).map(({ id, name, description, source }) => ({ id, name, description, source }));
  return ` Available troubleshooting skills (procedures/directions, not evidence; distinct from project knowledge facts): ${JSON.stringify(catalog)}. When a skill description matches the issue, FIRST call collect with {"operation":"skill_read","skillId":"<id>"} and follow its Workflow steps with read-only tools; do not invent steps beyond the skill and do not repeat always-on facts from project knowledge as skill steps.`;
}
