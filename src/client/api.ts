import { authHeaders, requireReauth } from './auth.js';

export type ApiRequest = <T>(url: string, init?: RequestInit) => Promise<T>;

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...authHeaders(), ...init?.headers } });
  if (response.status === 401) { requireReauth(); throw new Error('访问令牌无效或已失效，请重新输入'); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
  return response.status === 204 ? undefined as T : (await response.json()).data as T;
}
