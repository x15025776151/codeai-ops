export class LockConflictError extends Error {
  constructor(message = '项目正在诊断或修改环境，请完成后重试') {
    super(message);
    this.name = 'LockConflictError';
  }
}

/**
 * 项目级互斥 + 全局维护屏障：
 * - 诊断之间不互斥；仅「诊断 ↔ 环境/资源/仓库修改」互斥；
 * - 同一项目写操作严格串行（原子检查 isBusy 后占锁，拒绝重入）；
 * - 全局迁移/导入通过 runGlobal 独占屏障，与所有诊断和项目编辑互斥。
 */
export function createProjectLock(hasActiveRun: (projectId: string) => boolean, hasAnyActiveRun: () => boolean = () => false) {
  const edits = new Set<string>();
  let globalLocked = false;
  const isEditing = (projectId: string) => globalLocked || edits.has(projectId);
  const isBusy = (projectId: string) => globalLocked || edits.has(projectId) || hasActiveRun(projectId);
  return {
    isGlobalLocked: () => globalLocked,
    hasAnyEdit: () => globalLocked || edits.size > 0,
    isEditing,
    isBusy,
    async run<T>(projectId: string, action: () => Promise<T>): Promise<T> {
      if (isBusy(projectId)) throw new LockConflictError();
      edits.add(projectId);
      try { return await action(); }
      finally { edits.delete(projectId); }
    },
    async runGlobal<T>(action: () => Promise<T>, message = '有诊断、环境修改或维护任务正在进行，请完成后重试'): Promise<T> {
      if (globalLocked || edits.size > 0 || hasAnyActiveRun()) throw new LockConflictError(message);
      globalLocked = true;
      try { return await action(); }
      finally { globalLocked = false; }
    },
  };
}
