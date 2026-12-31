import { createContext, useContext, type ReactNode } from 'react';
import type { Project } from '../shared/contracts.js';
import { authHeaders, requireReauth } from './auth.js';

export interface OpsDirectoryPickerProps {
  title: string;
  initialPath?: string;
  onSelect: (dir: string) => void;
  onClose: () => void;
}

export interface OpsEnvironmentActionsProps {
  project: Project;
  busy: boolean;
  refresh: () => Promise<void>;
}

export interface OpsClientHost {
  mode: 'standalone' | 'embedded';
  /** API 根路径：独立模式为 `/api`，嵌入模式为 `/api/ops`。 */
  apiBase?: string;
  /** 附加鉴权请求头：独立模式走 Bearer Token，嵌入模式由宿主注入 X-Access-Key。 */
  getHeaders?: () => Record<string, string>;
  /** 401 未授权回调：独立模式触发 AuthGate，嵌入模式交给宿主处理。 */
  onUnauthorized?: () => void;
  /** 通知转发：宿主可接入统一 Toast 系统。 */
  onNotify?: (message: string) => void;
  /** 自定义目录选择器（如复用宿主 FolderBrowserModal）。 */
  renderDirectoryPicker?: (props: OpsDirectoryPickerProps) => ReactNode;
  /** 宿主当前活跃项目路径（供仓库表单一键填入）。 */
  activeProjectPath?: string | null;
  /** 环境资源页每个项目卡片的宿主扩展操作区（如「从 CodeAI 导入」）。 */
  renderEnvironmentActions?: (props: OpsEnvironmentActionsProps) => ReactNode;
  /** 点击模型状态入口时的回调（嵌入态打开宿主模型设置/切换器）。 */
  onOpenModelSettings?: () => void;
  /** 可选自定义只读分享链接 URL 构造（嵌入宿主按需提供公开分享地址）。 */
  buildShareUrl?: (token: string) => string;
  /** 可选禁用分享按钮（例如宿主未挂载 publicRouter 时）。 */
  disableShare?: boolean;
}

interface OpsApiRuntimeConfig {
  apiBase: string;
  getHeaders: () => Record<string, string>;
  onUnauthorized: () => void;
}

let apiConfig: OpsApiRuntimeConfig = {
  apiBase: '/api',
  getHeaders: authHeaders,
  onUnauthorized: requireReauth,
};

export function configureOpsApi(host?: Pick<OpsClientHost, 'apiBase' | 'getHeaders' | 'onUnauthorized'>) {
  const rawBase = (host?.apiBase ?? '/api').replace(/\/+$/, '');
  apiConfig = {
    apiBase: rawBase || '/api',
    getHeaders: host?.getHeaders ?? authHeaders,
    onUnauthorized: host?.onUnauthorized ?? requireReauth,
  };
}

/** 将 `/api/v1/...` 或 `/v1/...` 规范化为当前宿主配置的前缀 URL。 */
export function opsApiUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/api/')) return `${apiConfig.apiBase}${url.slice(4)}`;
  if (url.startsWith('/v1/')) return `${apiConfig.apiBase}${url}`;
  return url;
}

export function opsRequestHeaders(): Record<string, string> {
  return apiConfig.getHeaders();
}

export function triggerOpsUnauthorized() {
  apiConfig.onUnauthorized();
}

const DEFAULT_HOST: OpsClientHost = { mode: 'standalone' };
const OpsHostContext = createContext<OpsClientHost>(DEFAULT_HOST);

export function OpsHostProvider({ host, children }: { host: OpsClientHost; children: ReactNode }) {
  return <OpsHostContext.Provider value={host}>{children}</OpsHostContext.Provider>;
}

export function useOpsHost(): OpsClientHost {
  return useContext(OpsHostContext);
}
