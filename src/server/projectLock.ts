/** 项目级互斥：诊断之间不互斥；仅「诊断 ↔ 环境/资源修改」互斥，同一会话内轮次互斥由路由保证。 */
export function createProjectLock(hasActiveRun: (projectId: string) => boolean) {
  const edits = new Set<string>();
  return {
    hasAnyEdit: () => edits.size > 0,
    isEditing: (projectId: string) => edits.has(projectId),
    isBusy: (projectId: string) => edits.has(projectId) || hasActiveRun(projectId),
    async run<T>(projectId: string, action: () => Promise<T>): Promise<T> {
      edits.add(projectId);
      try { return await action(); }
      finally { edits.delete(projectId); }
    },
  };
}
