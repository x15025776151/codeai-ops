import { ArrowUpRight, CheckCircle2, Circle, FolderGit2, Server, Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useOpsHost } from '../host.js';
import type { OpsState } from '../useOpsApp.js';
import { card, eyebrow } from '../styles.js';

/** 诊断工作台三步就绪检查条：模型配置 → 添加代码仓 → 验证环境资源（推荐项），全部就绪后自动隐藏。 */
export function OnboardingChecklist({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const host = useOpsHost();
  const modelReady = ops.modelConfig.keyConfigured && Boolean(ops.modelConfig.model.trim());
  const repoReady = ops.projects.length > 0;
  const envReady = ops.environmentResources.length > 0;

  if (modelReady && repoReady && envReady) return null;

  const doneCount = [modelReady, repoReady, envReady].filter(Boolean).length;
  const steps = [
    {
      key: 'model',
      done: modelReady,
      optional: false,
      icon: <Settings2 size={13} />,
      title: t('ops.onboarding.stepModelTitle'),
      body: modelReady ? t('ops.onboarding.stepModelDone', { model: ops.modelConfig.model }) : t('ops.onboarding.stepModelBody'),
      cta: t('ops.onboarding.stepModelCta'),
      onClick: () => {
        if (host.onOpenModelSettings) host.onOpenModelSettings();
        else ops.setShowModelSettings(true);
      },
    },
    {
      key: 'repo',
      done: repoReady,
      optional: false,
      icon: <FolderGit2 size={13} />,
      title: t('ops.onboarding.stepRepoTitle'),
      body: repoReady ? t('ops.onboarding.stepRepoDone', { count: ops.project?.repositories.length ?? 0 }) : t('ops.onboarding.stepRepoBody'),
      cta: t('ops.onboarding.stepRepoCta'),
      onClick: ops.openRepositoryManagement,
    },
    {
      key: 'env',
      done: envReady,
      optional: true,
      icon: <Server size={13} />,
      title: t('ops.onboarding.stepEnvTitle'),
      body: envReady ? t('ops.onboarding.stepEnvDone', { count: ops.environmentResources.length }) : t('ops.onboarding.stepEnvBody'),
      cta: t('ops.onboarding.stepEnvCta'),
      onClick: () => { ops.setShowModelSettings(false); ops.setSection('environments'); },
    },
  ];

  return (
    <section className={`${card} p-4`}>
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className={eyebrow}>{t('ops.onboarding.eyebrow')}</span>
          <h3 className="mt-0.5 text-xs font-semibold text-slate-800 dark:text-slate-200">{t('ops.onboarding.title')}</h3>
        </div>
        <span className="rounded-md border border-slate-200 px-2 py-0.5 font-mono text-[10px] text-slate-500 dark:border-slate-700/50 dark:text-slate-400">
          {t('ops.onboarding.progress', { done: doneCount, total: steps.length })}
        </span>
      </div>
      <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-3">
        {steps.map(step => (
          <div
            key={step.key}
            className={`flex flex-col justify-between gap-2.5 rounded-xl border p-3 transition-colors ${
              step.done
                ? 'border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-500/25 dark:bg-emerald-500/5'
                : 'border-slate-200 bg-slate-50/70 dark:border-slate-700/50 dark:bg-obsidian-900'
            }`}
          >
            <div className="flex items-start gap-2">
              {step.done
                ? <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-500 dark:text-emerald-400" />
                : <Circle size={14} className="mt-0.5 shrink-0 text-slate-300 dark:text-slate-600" />}
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{step.title}</b>
                  {step.optional && !step.done && (
                    <span className="rounded bg-slate-200/70 px-1 py-0.5 text-[9px] text-slate-500 dark:bg-obsidian-700 dark:text-slate-400">
                      {t('ops.onboarding.optional')}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[10.5px] leading-relaxed text-slate-500 dark:text-slate-400">{step.body}</p>
              </div>
            </div>
            {!step.done && (
              <button
                type="button"
                onClick={step.onClick}
                className="inline-flex items-center justify-between gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-blue-600 transition-colors hover:border-blue-300 hover:bg-blue-50/60 dark:border-slate-700/50 dark:bg-obsidian-800 dark:text-blue-400 dark:hover:border-blue-500/40 dark:hover:bg-blue-500/10"
              >
                <span className="inline-flex items-center gap-1.5">{step.icon}{step.cta}</span>
                <ArrowUpRight size={12} />
              </button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
