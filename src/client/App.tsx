import { useEffect, useState } from 'react';
import { ArrowUpRight, CheckCircle2, Loader2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { AUTH_REQUIRED_EVENT, clearToken, readToken, verifyToken } from './auth.js';
import { ActivityRail } from './components/ActivityRail.js';
import { AuthGate } from './components/AuthGate.js';
import { DiagnosisWorkspace } from './components/DiagnosisWorkspace.js';
import { EnvironmentsPage } from './components/EnvironmentsPage.js';
import { ModelSettingsPage } from './components/ModelSettingsPage.js';
import { RepositoriesPage } from './components/RepositoriesPage.js';
import { SharedRunPage } from './components/SharedRunPage.js';
import { StoragePage } from './components/StoragePage.js';
import { TopologyPage } from './components/TopologyPage.js';
import { TransferPage } from './components/TransferPage.js';
import { WorkspaceHeader } from './components/WorkspaceHeader.js';
import { readLanguage, setLanguage, type Language } from './i18n.js';
import { useOpsApp } from './useOpsApp.js';
import { useTheme } from './useTheme.js';

function matchPublicShareToken(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const match = /^\/share\/([A-Za-z0-9_-]{16,128})\/?$/.exec(window.location.pathname);
  return match?.[1];
}

export function App() {
  const shareToken = matchPublicShareToken();
  if (shareToken) return <SharedRunPage token={shareToken} />;
  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const [auth, setAuth] = useState<'checking' | 'required' | 'ok' | 'reauth'>(() => readToken() ? 'checking' : 'required');

  useEffect(() => {
    if (auth !== 'checking') return;
    let cancelled = false;
    void verifyToken(readToken())
      .then(ok => {
        if (cancelled) return;
        if (ok) setAuth('ok');
        else { clearToken(); setAuth('required'); }
      })
      .catch(() => { if (!cancelled) setAuth('required'); });
    return () => { cancelled = true; };
  }, [auth]);

  useEffect(() => {
    const handler = () => setAuth(current => current === 'ok' || current === 'reauth' ? 'reauth' : 'required');
    window.addEventListener(AUTH_REQUIRED_EVENT, handler);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, handler);
  }, []);

  if (auth === 'checking' || auth === 'required') {
    return <AuthGate verifying={auth === 'checking'} onAuthenticated={() => setAuth('ok')} />;
  }
  return (
    <>
      <Workspace />
      {auth === 'reauth' && <AuthGate verifying={false} overlay onAuthenticated={() => setAuth('ok')} />}
    </>
  );
}

function Workspace() {
  const ops = useOpsApp();
  const { theme, toggle: toggleTheme } = useTheme();
  const { t } = useTranslation();
  const [language, setLanguageState] = useState<Language>(readLanguage);

  const toggleLanguage = () => {
    const next: Language = language === 'zh' ? 'en' : 'zh';
    setLanguage(next);
    setLanguageState(next);
  };

  const eyebrow = ops.showModelSettings || ops.section !== 'diagnosis'
    ? t('ops.header.opsEyebrow')
    : ops.activeMode === 'incident' ? t('ops.header.incidentEyebrow') : ops.activeMode === 'data' ? t('ops.header.dataEyebrow') : t('ops.header.generalEyebrow');
  const title = ops.showModelSettings
    ? t('ops.header.modelSettingsTitle')
    : ops.section === 'topology'
      ? t('ops.header.topologyTitle')
      : ops.section === 'repositories'
        ? t('ops.header.repositoriesTitle')
        : ops.section === 'environments'
          ? t('ops.header.environmentsTitle')
          : ops.section === 'transfer'
            ? t('ops.header.transferTitle')
            : ops.section === 'storage'
              ? t('ops.header.storageTitle')
              : ops.activeMode === 'incident' ? t('ops.header.incidentTitle') : ops.activeMode === 'data' ? t('ops.header.dataTitle') : t('ops.header.generalTitle');

  const diagnoseFromTopology = (symptom: string, environment: string) => {
    ops.newConversation();
    ops.setMode('incident');
    ops.setEnvironment(environment);
    ops.setSymptom(symptom);
    ops.setShowModelSettings(false);
    ops.setSection('diagnosis');
  };

  return (
    <div className="flex h-screen overflow-hidden bg-slate-50 text-slate-800 selection:bg-blue-100 selection:text-blue-900 dark:bg-obsidian-950 dark:text-slate-200 dark:selection:bg-blue-500/30 dark:selection:text-slate-100">
      <ActivityRail
        section={ops.section}
        showModelSettings={ops.showModelSettings}
        modelSettingsOpen={ops.setShowModelSettings}
        theme={theme}
        onSection={ops.setSection}
        onToggleTheme={toggleTheme}
        language={language}
        onToggleLanguage={toggleLanguage}
      />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden p-2 pl-0">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-100 bg-white dark:border-slate-700/40 dark:bg-obsidian-800">
          <WorkspaceHeader
            eyebrow={eyebrow}
            title={title}
            modelConfig={ops.modelConfig}
            onOpenModelSettings={() => ops.setShowModelSettings(true)}
          />
          {ops.runningSessions.length > 0 && (ops.showModelSettings || ops.section !== 'diagnosis' || ops.run?.status !== 'running') && (
            <div className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/90 px-3 py-2 text-xs text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300">
              <Loader2 size={13} className="shrink-0 animate-spin" />
              <span className="min-w-0 flex-1">
                {t('ops.banner.backgroundRunning', { count: ops.runningSessions.length })}
              </span>
              <button
                type="button"
                onClick={() => ops.jumpToRunningSession(ops.runningSessions[0].id)}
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
            {ops.showModelSettings
              ? <ModelSettingsPage ops={ops} />
              : ops.section === 'topology'
                ? <TopologyPage ops={ops} onOpenEnvironments={() => ops.setSection('environments')} onDiagnose={diagnoseFromTopology} />
                : ops.section === 'repositories'
                  ? <RepositoriesPage ops={ops} />
                  : ops.section === 'environments'
                    ? <EnvironmentsPage ops={ops} />
                    : ops.section === 'transfer'
                      ? <TransferPage ops={ops} />
                      : ops.section === 'storage'
                        ? <StoragePage />
                        : <DiagnosisWorkspace ops={ops} />}
          </div>
        </div>
      </div>
      {ops.notice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-40 flex max-w-sm items-center gap-2 rounded-xl border border-emerald-200 bg-white px-3.5 py-2.5 text-xs text-emerald-700 shadow-lg dark:border-emerald-500/30 dark:bg-obsidian-800 dark:text-emerald-300 dark:shadow-none"
        >
          <CheckCircle2 size={14} className="shrink-0 text-emerald-500 dark:text-emerald-400" />
          <span className="min-w-0 flex-1 break-words">{ops.notice.message}</span>
          <button
            type="button"
            aria-label={t('ops.common.dismiss')}
            onClick={ops.clearNotice}
            className="shrink-0 rounded-md p-0.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700/50 dark:hover:text-slate-200"
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
