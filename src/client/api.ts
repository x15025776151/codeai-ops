import i18next from 'i18next';
import { opsApiUrl, opsRequestHeaders, triggerOpsUnauthorized } from './host.js';

export type ApiRequest = <T>(url: string, init?: RequestInit) => Promise<T>;

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(opsApiUrl(url), {
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...opsRequestHeaders(),
        ...init?.headers,
      },
    });
  } catch {
    throw new Error(i18next.t('ops.common.networkError'));
  }
  if (response.status === 401) { triggerOpsUnauthorized(); throw new Error(i18next.t('ops.common.authExpired')); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
  return response.status === 204 ? undefined as T : (await response.json()).data as T;
}
