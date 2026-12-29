/** 统一从 catch 异常提取可读消息，避免把 `Error: ...` 前缀直接透出到 UI 提示栏。 */
export function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
