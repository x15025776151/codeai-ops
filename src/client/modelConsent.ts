import type { PublicModelConfig } from '../shared/modelConfig.js';

const STORAGE_KEY = 'ops_model_consent_v1';
const MAX_SCOPES = 20;

export interface ConsentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): ConsentStorage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** 生成当前模型配置的授权作用域键；切换模型配置或服务商后需重新确认。 */
export function consentScopeKey(activeProfileId: string, modelConfig: Pick<PublicModelConfig, 'provider' | 'baseUrl' | 'model'>): string {
  const profile = activeProfileId.trim();
  if (profile) return `profile:${profile}`;
  const provider = modelConfig.provider.trim();
  const baseUrl = modelConfig.baseUrl.trim();
  const model = modelConfig.model.trim();
  if (!provider && !baseUrl && !model) return '';
  return `config:${provider}|${baseUrl}|${model}`;
}

function readScopes(storage: ConsentStorage | undefined): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
  } catch {
    return [];
  }
}

export function readModelConsent(scopeKey: string, storage: ConsentStorage | undefined = defaultStorage()): boolean {
  if (!scopeKey) return false;
  return readScopes(storage).includes(scopeKey);
}

export function writeModelConsent(scopeKey: string, accepted: boolean, storage: ConsentStorage | undefined = defaultStorage()): void {
  if (!scopeKey || !storage) return;
  try {
    const current = readScopes(storage).filter(item => item !== scopeKey);
    const next = accepted ? [...current.slice(-(MAX_SCOPES - 1)), scopeKey] : current;
    storage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}
