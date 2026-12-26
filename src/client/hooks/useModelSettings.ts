import { useEffect, useState } from 'react';
import type { AgentEngineId, RunMode } from '../../shared/contracts.js';
import type { ModelProtocol, PublicModelConfig, PublicModelSettings } from '../../shared/modelConfig.js';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, formatContextWindow, parseContextWindow, preferredProfileIdForEngine } from '../../shared/modelConfig.js';
import { request } from '../api.js';

export type ModelProfileDraft = { name: string; provider: string; protocol: ModelProtocol; baseUrl: string; model: string; contextWindow: string };

const EMPTY_CONFIG: PublicModelConfig = { provider: '', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: '', contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, keyConfigured: false, source: 'missing' };
const EMPTY_SETTINGS: PublicModelSettings = { profiles: [], activeId: '', active: EMPTY_CONFIG };
const EMPTY_DRAFT: ModelProfileDraft = { name: '', provider: '', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: '', contextWindow: '' };

/** 模型配置（多配置列表 + 当前激活）与诊断默认引擎/模式（新建会话时使用）。 */
export function useModelSettings(setError: (error: string) => void) {
  const [modelSettings, setModelSettings] = useState<PublicModelSettings>(EMPTY_SETTINGS);
  const [modelDraft, setModelDraft] = useState<ModelProfileDraft>(EMPTY_DRAFT);
  const [editingProfileId, setEditingProfileId] = useState<string>();
  const [modelFormOpen, setModelFormOpen] = useState(false);
  const [engineDefault, setEngineDefault] = useState<AgentEngineId>('codeai');
  const [engine, setEngine] = useState<AgentEngineId>('codeai');
  const [mode, setMode] = useState<RunMode>('general');
  const [modelApiKey, setModelApiKey] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelMessage, setModelMessage] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const [settings, engineInfo] = await Promise.all([
          request<PublicModelSettings>('/api/v1/model-config'),
          request<{ default: AgentEngineId }>('/api/v1/agent-engine'),
        ]);
        let resolved = settings;
        const targetId = preferredProfileIdForEngine(settings.profiles, settings.activeId, engineInfo.default);
        if (targetId) resolved = await request<PublicModelSettings>(`/api/v1/model-config/profiles/${targetId}/activate`, { method: 'POST' });
        setModelSettings(resolved);
        setEngineDefault(engineInfo.default);
        setEngine(engineInfo.default);
      } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    })();
  }, []);

  function resetDraft() {
    setModelDraft(EMPTY_DRAFT);
    setEditingProfileId(undefined);
    setModelApiKey('');
  }
  function startNewModelProfile() {
    if (modelFormOpen && !editingProfileId) { resetDraft(); setModelMessage(''); setModelFormOpen(false); return; }
    resetDraft();
    setModelMessage('');
    setModelFormOpen(true);
  }
  function editModelProfile(id: string) {
    const profile = modelSettings.profiles.find(item => item.id === id);
    if (!profile) return;
    setModelDraft({ name: profile.name, provider: profile.provider, protocol: profile.protocol, baseUrl: profile.baseUrl, model: profile.model, contextWindow: formatContextWindow(profile.contextWindow) });
    setEditingProfileId(id);
    setModelApiKey('');
    setModelMessage('');
    setModelFormOpen(true);
  }
  function cancelModelEdit() {
    resetDraft();
    setModelMessage('');
    setModelFormOpen(false);
  }

  async function saveModelProfile(event: React.FormEvent) {
    event.preventDefault();
    const rawContextWindow = modelDraft.contextWindow.trim();
    const contextWindow = rawContextWindow ? parseContextWindow(rawContextWindow) : DEFAULT_CONTEXT_WINDOW_TOKENS;
    if (contextWindow === undefined) { setModelMessage('contextWindowInvalid'); return; }
    setModelBusy(true); setModelMessage('saving');
    try {
      const body = JSON.stringify({ ...modelDraft, contextWindow, ...(modelApiKey ? { apiKey: modelApiKey } : {}) });
      const saved = editingProfileId
        ? await request<PublicModelSettings>(`/api/v1/model-config/profiles/${editingProfileId}`, { method: 'PUT', body })
        : await request<PublicModelSettings>('/api/v1/model-config/profiles', { method: 'POST', body });
      setModelSettings(saved); resetDraft(); setModelFormOpen(false); setModelMessage('saved');
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  async function testModelConfig(profileId?: string) {
    setModelBusy(true); setModelMessage('testing');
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
      setModelMessage(result.detail);
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  async function activateModelProfile(id: string) {
    setModelBusy(true);
    try { setModelSettings(await request<PublicModelSettings>(`/api/v1/model-config/profiles/${id}/activate`, { method: 'POST' })); }
    catch (reason) { setModelMessage(String(reason)); }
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
      setModelMessage('removed');
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }

  return {
    modelConfig: modelSettings.active, modelProfiles: modelSettings.profiles, activeModelProfileId: modelSettings.activeId,
    modelDraft, setModelDraft, editingProfileId, modelFormOpen,
    engineDefault, engine, setEngine: selectEngine, mode, setMode,
    modelApiKey, setModelApiKey, modelBusy, modelMessage, setModelMessage,
    startNewModelProfile, editModelProfile, cancelModelEdit, saveModelProfile, testModelConfig, activateModelProfile, deleteModelProfile,
  };
}
