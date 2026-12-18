export type Resolution<T> =
  | { ok: true; item: T }
  | { ok: false; message: string };

export function listAvailable<T>(items: readonly T[], describe: (item: T) => string) {
  return items.map(describe).join('; ') || 'none';
}

/**
 * 按 id 精确匹配优先；否则按唯一名称匹配；失败时返回含可用清单的可读错误。
 * resourceId 与 repoId 共用同一套解析规则与报错措辞。
 */
export function resolveByIdOrName<T extends { id: string; name: string }>(
  items: readonly T[],
  raw: string,
  options: {
    label: string;
    noun: string;
    instruction: string;
    describe: (item: T) => string;
    /** 省略 raw 时的错误（仅仓库解析使用）。 */
    empty?: (available: string) => string;
  },
): Resolution<T> {
  if (!raw && options.empty) {
    if (items.length === 1) return { ok: true, item: items[0] };
    return { ok: false, message: options.empty(listAvailable(items, options.describe)) };
  }
  const byId = items.find(item => item.id === raw);
  if (byId) return { ok: true, item: byId };
  const byName = items.filter(item => item.name === raw);
  if (byName.length === 1) return { ok: true, item: byName[0] };
  const available = listAvailable(items, options.describe);
  const reason = byName.length > 1 ? `is ambiguous (${byName.length} ${options.noun} share this name)` : 'was not found';
  return { ok: false, message: `Unknown ${options.label} "${raw.slice(0, 120)}" ${reason}. ${options.instruction} Available ${options.noun}: ${available}` };
}
