import { useEffect, type ReactNode } from 'react';
import { ArrowLeftRight, ArrowUpRight, FolderGit2, GitFork, Loader2, Server, Stethoscope, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DiagnosisWorkspace } from './components/DiagnosisWorkspace.js';
import { EnvironmentsPage } from './components/EnvironmentsPage.js';
import { RepositoriesPage } from './components/RepositoriesPage.js';
import { TopologyPage } from './components/TopologyPage.js';
import { TransferPage } from './components/TransferPage.js';
import { configureOpsApi, OpsHostProvider, type OpsClientHost } from './host.js';
import type { Section } from './hooks/useNavigation.js';
import { useOpsApp } from './useOpsApp.js';

export type OpsEmbeddedSection = Exclude<Section, 'storage'>;

export interface OpsEmbeddedWorkspaceProps {
  host: OpsClientHost;
  /** 可选受控子视图；省略时由内部管理。 */
  section?: OpsEmbeddedSection;
  onSectionChange?: (section: OpsEmbeddedSection) => void;
  /** 后台运行中诊断数变化回调（供宿主导航栏徽章展示）。 */
  onRunningCountChange?: (count: number) => void;
  /** 宿主模型配置变更时递增此版本号，触发重新拉取模型摘要。 */
  modelRefreshKey?: number;
  /** 宿主数据变更（如旧数据迁移完成）时递增此版本号，触发刷新项目与会话列表。 */
  dataRefreshKey?: number;
  /** 顶部右侧插槽（如宿主模型快速切换胶囊）。 */
  headerRightSlot?: ReactNode;
  /** 内容区顶部提示条插槽（如旧 ~/.codeai-ops 数据导入引导）。 */
  topBanner?: ReactNode;
}

const NAV_TABS: Array<{ id: OpsEmbeddedSection; icon: typeof Stethoscope; labelKey: string }> = [
  { id: 'diagnosis', icon: Stethoscope, labelKey: 'ops.nav.diagnosis' },
  { id: 'topology', icon: GitFork, labelKey: 'ops.nav.topology' },
  { id: 'repositories', icon: FolderGit2, labelKey: 'ops.nav.repositories' },
  { id: 'environments', icon: Server, labelKey: 'ops.nav.environments' },
  { id: 'transfer', icon: ArrowLeftRight, labelKey: 'ops.nav.transfer' },
];

/**
 * 嵌入式 Ops Desk 主工作区：无独立 AuthGate / ActivityRail / h-screen，
 * 复用宿主认证、主题、语言、Toast 与目录选择器。
 */
export function OpsEmbeddedWorkspace(props: OpsEmbeddedWorkspaceProps) {
  // 在首轮子 Hook effect 执行前同步配置 API 前缀与鉴权头，避免首请求误打 /api/v1/*。
  configureOpsApi(props.host);
  return (
    <OpsHostProvider host={props.host}>
      <EmbeddedBody {...props} />
    </OpsHostProvider>
  );
}

function EmbeddedBody({
  host,
  section: controlledSection,
  onSectionChange,
  onRunningCountChange,
  modelRefreshKey,
  dataRefreshKey,
  headerRightSlot,
  topBanner,
}: OpsEmbeddedWorkspaceProps) {
  const { t } = useTranslation();
  const ops = useOpsApp({ onNotify: host.onNotify });

  const activeSection: OpsEmbeddedSection = controlledSection ?? (ops.section === 'storage' ? 'diagnosis' : ops.section);
  const selectSection = (next: OpsEmbeddedSection) => {
    ops.setShowModelSettings(false);
    ops.setSection(next);
    onSectionChange?.(next);
  };

  useEffect(() => {
    if (controlledSection && controlledSection !== ops.section) {
      ops.setSection(controlledSection);
    }
  }, [controlledSection]);

  useEffect(() => {
    onRunningCountChange?.(ops.runningSessions.length);
  }, [ops.runningSessions.length, onRunningCountChange]);

  useEffect(() => {
    if (modelRefreshKey === undefined || modelRefreshKey === 0) return;
    void ops.refreshModelSettings();
  }, [modelRefreshKey]);

  useEffect(() => {
    if (dataRefreshKey === undefined || dataRefreshKey === 0) return;
    void ops.refresh();
  }, [dataRefreshKey]);

  const jumpToRunning = (id: string) => {
    selectSection('diagnosis');
    ops.jumpToRunningSession(id);
  };

  const diagnoseFromTopology = (symptom: string, environment: string) => {
    ops.newConversation();
    ops.setMode('incident');
    ops.setEnvironment(environment);
    ops.setSymptom(symptom);
    selectSection('diagnosis');
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-white text-slate-800 dark:bg-obsidian-800 dark:text-slate-200">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-slate-100 px-4 dark:border-slate-700/40">
        <nav className="flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label={t('ops.app.name')}>
          {NAV_TABS.map(tab => {
            const Icon = tab.icon;
            const active = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectSection(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400'
                    : 'text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700/50 dark:hover:text-slate-200'
                }`}
              >
                <Icon size={14} />
                <span>{t(tab.labelKey)}</span>
              </button>
            );
          })}
        </nav>
        <div className="flex shrink-0 items-center gap-2">
          {headerRightSlot}
        </div>
      </header>

      {topBanner}

      {ops.runningSessions.length > 0 && (activeSection !== 'diagnosis' || ops.run?.status !== 'running') && (
        <div className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/90 px-3 py-2 text-xs text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300">
          <Loader2 size={13} className="shrink-0 animate-spin" />
          <span className="min-w-0 flex-1">
            {t('ops.banner.backgroundRunning', { count: ops.runningSessions.length })}
          </span>
          <button
            type="button"
            onClick={() => jumpToRunning(ops.runningSessions[0].id)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-blue-300 bg-white px-2 py-0.5 text-[11px] font-medium text-blue-700 transition-colors hover:bg-blue-100 dark:border-blue-500/40 dark:bg-obsidian-800 dark:text-blue-300 dark:hover:bg-blue-500/20"
          >
            {t('ops.banner.returnToSession')}
            <ArrowUpRight size={11} />
          </button>
        </div>
      )}

      {ops.error && (
        <div role="alert" className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
          <span className="min-w-0 flex-1 break-words">{ops.error}</span>
          <button
            type="button"
            aria-label={t('ops.common.dismiss')}
            title={t('ops.common.dismiss')}
            onClick={ops.clearError}
            className="shrink-0 rounded-md p-0.5 transition-colors hover:bg-rose-100 dark:hover:bg-rose-500/20"
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {activeSection === 'topology'
          ? <TopologyPage ops={ops} onOpenEnvironments={() => selectSection('environments')} onDiagnose={diagnoseFromTopology} />
          : activeSection === 'repositories'
            ? <RepositoriesPage ops={ops} />
            : activeSection === 'environments'
              ? <EnvironmentsPage ops={ops} />
              : activeSection === 'transfer'
                ? <TransferPage ops={ops} />
                : <DiagnosisWorkspace ops={ops} />}
      </div>
    </div>
  );
}
