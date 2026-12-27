const LAST_PROJECT_KEY = 'codeai_last_project';

/** 上次在分析台选中的项目 id；localStorage 不可用时返回空串。 */
export function readLastProject(): string {
  try { return localStorage.getItem(LAST_PROJECT_KEY) ?? ''; } catch { return ''; }
}

export function rememberProject(projectId: string) {
  if (!projectId) return;
  try { localStorage.setItem(LAST_PROJECT_KEY, projectId); } catch { /* 存储不可用时仅当前会话生效 */ }
}

/** 初始选中：上次记住且仍存在的项目 → 顺序回退列表第一项 → 空串。 */
export function resolveInitialProject(projects: Array<{ id: string }>, remembered: string): string {
  if (remembered && projects.some(item => item.id === remembered)) return remembered;
  return projects[0]?.id ?? '';
}
