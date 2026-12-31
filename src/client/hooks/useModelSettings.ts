import { useCallback, useEffect, useState } from 'react';
import i18next from 'i18next';
import type { AgentEngineId, RunMode } from '../../shared/contracts.js';
import type { ModelProtocol, PublicModelConfig, PublicModelSettings } from '../../shared/modelConfig.js';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, formatContextWindow, parseContextWindow, preferredProfileIdForEngine } from '../../shared/modelConfig.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';

export type ModelProfileDraft = { name: string; provider: string; protocol: ModelProtocol; baseUrl: string; model: string; contextWindow: string };
export type ModelMessageKey = 'saving' | 'saved' | 'testing' | 'removed' | 'contextWindowInvalid';
export type ModelMessage = { kind: 'status'; key: ModelMessageKey } | { kind: 'detail'; text: string } | { kind: 'error'; message: string } | null;

const EMPTY_CONFIG: PublicModelConfig = { provider: '', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: '', contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, keyConfigured: false, source: 'missing' };
const EMPTY_SETTINGS: PublicModelSettings = { profiles: [], activeId: '', active: EMPTY_CONFIG };
const EMPTY_DRAFT: ModelProfileDraft = { name: '', provider: '', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: '', contextWindow: '' };

/** 模型配置（多配置列表 + 当前激活）与诊断默认引擎/模式（新建会话时使用）。 */
export function useModelSettings(setError: (error: string) => void, notify: (message: string) => void) {
  const [modelSettings, setModelSettings] = useState<PublicModelSettings>(EMPTY_SETTINGS);
  const [modelDraft, setModelDraft] = useState<ModelProfileDraft>(EMPTY_DRAFT);
  const [editingProfileId, setEditingProfileId] = useState<string>();
  const [modelFormOpen, setModelFormOpen] = useState(false);
  const [engineDefault, setEngineDefault] = useState<AgentEngineId>('codeai');
  const [engine, setEngine] = useState<AgentEngineId>('codeai');
  const [mode, setMode] = useState<RunMode>('general');
  const [modelApiKey, setModelApiKey] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelMessage, setModelMessage] = useState<ModelMessage>(null);

  const refreshModelSettings = useCallback(async () => {
    try {
      const [settings, engineInfo] = await Promise.all([
        request<PublicModelSettings>('/api/v1/model-config'),
        request<{ default: AgentEngineId }>('/api/v1/agent-engine'),
      ]);
      setModelSettings(settings);
      setEngineDefault(engineInfo.default);
      setEngine(current => current || engineInfo.default);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }, [setError]);

  useEffect(() => { void refreshModelSettings(); }, [refreshModelSettings]);

  function resetDraft() {
    setModelDraft(EMPTY_DRAFT);
    setEditingProfileId(undefined);
    setModelApiKey('');
  }
  function startNewModelProfile() {
    if (modelFormOpen && !editingProfileId) { resetDraft(); setModelMessage(null); setModelFormOpen(false); return; }
    resetDraft();
    setModelMessage(null);
    setModelFormOpen(true);
  }
  function editModelProfile(id: string) {
    const profile = modelSettings.profiles.find(item => item.id === id);
    if (!profile) return;
    setModelDraft({ name: profile.name, provider: profile.provider, protocol: profile.protocol, baseUrl: profile.baseUrl, model: profile.model, contextWindow: formatContextWindow(profile.contextWindow) });
    setEditingProfileId(id);
    setModelApiKey('');
    setModelMessage(null);
    setModelFormOpen(true);
  }
  function cancelModelEdit() {
    resetDraft();
    setModelMessage(null);
    setModelFormOpen(false);
  }

  async function saveModelProfile(event: React.FormEvent) {
    event.preventDefault();
    const rawContextWindow = modelDraft.contextWindow.trim();
    const contextWindow = rawContextWindow ? parseContextWindow(rawContextWindow) : DEFAULT_CONTEXT_WINDOW_TOKENS;
    if (contextWindow === undefined) { setModelMessage({ kind: 'status', key: 'contextWindowInvalid' }); return; }
    setModelBusy(true); setModelMessage({ kind: 'status', key: 'saving' });
    try {
      const body = JSON.stringify({ ...modelDraft, contextWindow, ...(modelApiKey ? { apiKey: modelApiKey } : {}) });
      const saved = editingProfileId
        ? await request<PublicModelSettings>(`/api/v1/model-config/profiles/${editingProfileId}`, { method: 'PUT', body })
        : await request<PublicModelSettings>('/api/v1/model-config/profiles', { method: 'POST', body });
      setModelSettings(saved); resetDraft(); setModelFormOpen(false); setModelMessage({ kind: 'status', key: 'saved' });
      notify(i18next.t('ops.toast.modelSaved'));
    } catch (reason) { setModelMessage({ kind: 'error', message: errorMessage(reason) }); }
    finally { setModelBusy(false); }
  }
  async function testModelConfig(profileId?: string) {
    setModelBusy(true); setModelMessage({ kind: 'status', key: 'testing' });
    try {
      const draftHasInput = !!modelDraft.provider.trim() || !!modelDraft.model.trim();
      const payload = profileId
        ? { id: profileId }
        : editingProfileId || draftHasInput
          ? {
              ...(editingProfileId ? { id: editingProfileId } : {}),
              protocol: modelDraft.protocol, provider: modelDraft.provider,
              baseUrl: modelDraft.baseUrl, model: modelDraft.model,
              ...(modelApiKey ? { apiKey: modelApiKey } : {}),
            }
          : modelSettings.activeId ? { id: modelSettings.activeId } : {};
      const result = await request<{ connected: boolean; detail: string }>('/api/v1/model-config/test', { method: 'POST', body: JSON.stringify(payload) });
      setModelMessage({ kind: 'detail', text: result.detail });
    } catch (reason) { setModelMessage({ kind: 'error', message: errorMessage(reason) }); }
    finally { setModelBusy(false); }
  }
  async function activateModelProfile(id: string) {
    setModelBusy(true);
    try {
      const updated = await request<PublicModelSettings>(`/api/v1/model-config/profiles/${id}/activate`, { method: 'POST' });
      setModelSettings(updated);
      const activeProfile = updated.profiles.find(profile => profile.id === updated.activeId);
      if (activeProfile) notify(i18next.t('ops.toast.modelActivated', { name: activeProfile.name }));
    }
    catch (reason) { setModelMessage({ kind: 'error', message: errorMessage(reason) }); }
    finally { setModelBusy(false); }
  }
  /** 切换引擎时自动激活该引擎偏好协议的模型配置（有则切，无则保持现状）。 */
  function selectEngine(next: AgentEngineId) {
    setEngine(next);
    const targetId = preferredProfileIdForEngine(modelSettings.profiles, modelSettings.activeId, next);
    if (targetId) void activateModelProfile(targetId);
  }
  async function deleteModelProfile(id: string) {
    setModelBusy(true);
    try {
      setModelSettings(await request<PublicModelSettings>(`/api/v1/model-config/profiles/${id}`, { method: 'DELETE' }));
      if (editingProfileId === id) { resetDraft(); setModelFormOpen(false); }
      setModelMessage({ kind: 'status', key: 'removed' });
      notify(i18next.t('ops.toast.modelRemoved'));
    } catch (reason) { setModelMessage({ kind: 'error', message: errorMessage(reason) }); }
    finally { setModelBusy(false); }
  }

  return {
    modelConfig: modelSettings.active, modelProfiles: modelSettings.profiles, activeModelProfileId: modelSettings.activeId,
    modelDraft, setModelDraft, editingProfileId, modelFormOpen,
    engineDefault, engine, setEngine: selectEngine, syncEngine: setEngine, mode, setMode,
    modelApiKey, setModelApiKey, modelBusy, modelMessage, setModelMessage,
    startNewModelProfile, editModelProfile, cancelModelEdit, saveModelProfile, testModelConfig, activateModelProfile, deleteModelProfile, refreshModelSettings,
  };
}
