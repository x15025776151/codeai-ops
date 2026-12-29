type ValidationIssue = { path?: Array<string | number>; message?: string; code?: string; errors?: ValidationIssue[][] };

const DISCRIMINATOR_KEYS = new Set(['kind', 'mode', 'transport', 'provider']);

/** 递归在 union 错误中挑出判别字段最匹配的分支，避免多变体资源（如 Redis cluster / Docker tcp）误报首个分支错误。 */
function pickBestIssue(root: ValidationIssue | undefined): ValidationIssue | undefined {
  let current = root;
  while (current?.code === 'invalid_union' && Array.isArray(current.errors) && current.errors.length) {
    const groups = current.errors;
    const matched =
      groups.find(group => !group.some(item => {
        const key = String((item.path ?? []).at(-1) ?? '');
        return DISCRIMINATOR_KEYS.has(key);
      }))
      ?? groups.find(group => !group.some(item => String((item.path ?? []).at(-1) ?? '') === 'kind'))
      ?? groups[0];
    current = matched?.[0];
  }
  return current;
}

/** 从 zod 校验错误中提取第一条可读文案，非 zod 错误保持原 message。 */
export function readableError(error: unknown, fallback: string) {
  const issues = error && typeof error === 'object' ? (error as { issues?: ValidationIssue[] }).issues : undefined;
  const root = Array.isArray(issues) ? issues[0] : undefined;
  const issue = pickBestIssue(root);
  if (!issue?.message) return error instanceof Error ? error.message : fallback;
  const where = (issue.path ?? []).map(String).join('.');
  return where ? `${where}：${issue.message}` : issue.message;
}
