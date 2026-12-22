type ValidationIssue = { path?: Array<string | number>; message?: string; code?: string; errors?: ValidationIssue[][] };

/** 从 zod 校验错误中提取第一条可读文案（union 分支取与 kind 匹配的分支），非 zod 错误保持原 message。 */
export function readableError(error: unknown, fallback: string) {
  const issues = error && typeof error === 'object' ? (error as { issues?: ValidationIssue[] }).issues : undefined;
  const root = Array.isArray(issues) ? issues[0] : undefined;
  let issue = root;
  if (root?.code === 'invalid_union' && Array.isArray(root.errors)) {
    const groups = root.errors;
    issue = groups.find(group => !group.some(item => (item.path ?? [])[0] === 'kind'))?.[0] ?? groups[0]?.[0] ?? root;
  }
  if (!issue?.message) return error instanceof Error ? error.message : fallback;
  const where = (issue.path ?? []).map(String).join('.');
  return where ? `${where}：${issue.message}` : issue.message;
}
