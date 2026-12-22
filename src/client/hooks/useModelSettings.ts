import { useEffect, useState } from 'react';
import type { AgentEngineId, RunMode } from '../../shared/contracts.js';
import type { PublicModelConfig } from '../../shared/modelConfig.js';
import { request } from '../api.js';

/** 模型设置与诊断默认引擎/模式（新建会话时使用）。 */
export function useModelSettings(setError: (error: string) => void) {
  const [modelConfig, setModelConfig] = useState<PublicModelConfig>({ provider: '', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: '', keyConfigured: false, source: 'missing' });
  const [engineDefault, setEngineDefault] = useState<AgentEngineId>('codeai');
  const [engine, setEngine] = useState<AgentEngineId>('codeai');
  const [mode, setMode] = useState<RunMode>('general');
  const [modelApiKey, setModelApiKey] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelMessage, setModelMessage] = useState('');

  useEffect(() => { void request<PublicModelConfig>('/api/v1/model-config').then(setModelConfig).catch(reason => setError(reason.message)); }, []);
  useEffect(() => { void request<{ default: AgentEngineId }>('/api/v1/agent-engine').then(result => { setEngineDefault(result.default); setEngine(result.default); }).catch(reason => setError(reason.message)); }, []);

  async function saveModelConfig(event: React.FormEvent) {
    event.preventDefault(); setModelBusy(true); setModelMessage('saving');
    try {
      const saved = await request<PublicModelConfig>('/api/v1/model-config', { method: 'PUT', body: JSON.stringify({ provider: modelConfig.provider, protocol: modelConfig.protocol, baseUrl: modelConfig.baseUrl, model: modelConfig.model, ...(modelApiKey ? { apiKey: modelApiKey } : {}) }) });
      setModelConfig(saved); setModelApiKey(''); setModelMessage('saved');
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }
  async function testModelConfig() {
    setModelBusy(true); setModelMessage('testing');
    try {
      const result = await request<{ connected: boolean; detail: string }>('/api/v1/model-config/test', { method: 'POST', body: JSON.stringify({ provider: modelConfig.provider, protocol: modelConfig.protocol, baseUrl: modelConfig.baseUrl, model: modelConfig.model, ...(modelApiKey ? { apiKey: modelApiKey } : {}) }) });
      setModelMessage(result.detail);
    } catch (reason) { setModelMessage(String(reason)); }
    finally { setModelBusy(false); }
  }

  return {
    modelConfig, setModelConfig, engineDefault, engine, setEngine, mode, setMode,
    modelApiKey, setModelApiKey, modelBusy, modelMessage, setModelMessage,
    saveModelConfig, testModelConfig,
  };
}
