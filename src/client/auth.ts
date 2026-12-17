const TOKEN_KEY = 'codeai-ops.token';
export const AUTH_REQUIRED_EVENT = 'codeai-ops:auth-required';

export function readToken(): string {
  try { return localStorage.getItem(TOKEN_KEY) ?? ''; } catch { return ''; }
}

export function saveToken(token: string) {
  try { localStorage.setItem(TOKEN_KEY, token); } catch { /* 存储不可用时仅当前会话生效 */ }
}

export function clearToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export function authHeaders(): Record<string, string> {
  const token = readToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** 任意请求收到 401 时调用：清除令牌并通知 App 显示登录页。 */
export function requireReauth() {
  clearToken();
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
}

export async function verifyToken(token: string): Promise<boolean> {
  const response = await fetch('/api/v1/auth/verify', { headers: { Authorization: `Bearer ${token}` } });
  return response.ok;
}
