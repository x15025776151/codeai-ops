import type { RunMode } from '../shared/contracts.js';

/** 诊断台文案的模式变体后缀：incident 无后缀，general/data 用 General/Data。 */
export const modeVariant = (mode: RunMode) => (mode === 'general' ? 'General' : mode === 'data' ? 'Data' : '');

/** 三态命名（同意文案、会话模式标签）使用 Incident/General/Data。 */
export const modeName = (mode: RunMode) => (mode === 'general' ? 'General' : mode === 'data' ? 'Data' : 'Incident');
