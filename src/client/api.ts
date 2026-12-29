import { authHeaders, requireReauth } from './auth.js';
import i18n from './i18n.js';

export type ApiRequest = <T>(url: string, init?: RequestInit) => Promise<T>;

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...authHeaders(), ...init?.headers } });
  } catch {
    throw new Error(i18n.t('ops.common.networkError'));
  }
  if (response.status === 401) { requireReauth(); throw new Error(i18n.t('ops.common.authExpired')); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
  return response.status === 204 ? undefined as T : (await response.json()).data as T;
}
