/** 项目级互斥：诊断、环境修改与资源/仓库开关在一个项目内互斥。 */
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
