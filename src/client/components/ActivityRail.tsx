import { Activity, ArrowLeftRight, FolderGit2, GitFork, HardDrive, Languages, Moon, Server, Settings2, Stethoscope, Sun } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Section } from '../hooks/useNavigation.js';
import type { Theme } from '../useTheme.js';

function Tooltip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="group relative">
      {children}
      <span
        role="tooltip"
        className="pointer-events-none absolute left-full top-1/2 z-50 ml-2 -translate-y-1/2 whitespace-nowrap rounded-md bg-slate-800 px-2 py-1 text-xs text-white shadow-sm opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 dark:bg-slate-700 dark:text-slate-100 dark:shadow-none"
      >
        {label}
      </span>
    </div>
  );
}

export function ActivityRail({ section, showModelSettings, modelSettingsOpen, theme, onSection, onToggleTheme, language, onToggleLanguage }: {
  section: Section;
  showModelSettings: boolean;
  modelSettingsOpen: (open: boolean) => void;
  theme: Theme;
  onSection: (section: Section) => void;
  onToggleTheme: () => void;
  language: 'zh' | 'en';
  onToggleLanguage: () => void;
}) {
  const { t } = useTranslation();
  const item = (active: boolean, icon: ReactNode, label: string, onClick: () => void) => (
    <Tooltip label={label}>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        aria-label={label}
        onClick={onClick}
        className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${
          active
            ? 'bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400'
            : 'text-slate-400 dark:text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700/50 hover:text-slate-600 dark:hover:text-slate-300'
        }`}
      >
        {icon}
      </button>
    </Tooltip>
  );

  return (
    <div className="flex w-12 shrink-0 flex-col items-center gap-1 bg-slate-50 py-2 dark:bg-obsidian-950" role="tablist" aria-label={t('ops.app.name')}>
      <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-sky-400 via-blue-400 to-indigo-400 text-white shadow-sm dark:shadow-none">
        <Activity size={18} />
      </div>
      {item(!showModelSettings && section === 'diagnosis', <Stethoscope size={18} />, t('ops.nav.diagnosis'), () => { modelSettingsOpen(false); onSection('diagnosis'); })}
      {item(!showModelSettings && section === 'topology', <GitFork size={18} />, t('ops.nav.topology'), () => { modelSettingsOpen(false); onSection('topology'); })}
      {item(!showModelSettings && section === 'repositories', <FolderGit2 size={18} />, t('ops.nav.repositories'), () => { modelSettingsOpen(false); onSection('repositories'); })}
      {item(!showModelSettings && section === 'environments', <Server size={18} />, t('ops.nav.environments'), () => { modelSettingsOpen(false); onSection('environments'); })}
      {item(!showModelSettings && section === 'transfer', <ArrowLeftRight size={18} />, t('ops.nav.transfer'), () => { modelSettingsOpen(false); onSection('transfer'); })}
      {item(!showModelSettings && section === 'storage', <HardDrive size={18} />, t('ops.nav.storage'), () => { modelSettingsOpen(false); onSection('storage'); })}
      {item(showModelSettings, <Settings2 size={18} />, t('ops.nav.modelSettings'), () => modelSettingsOpen(true))}
      <div className="flex-1" />
      <Tooltip label={theme === 'dark' ? t('ops.nav.switchToLight') : t('ops.nav.switchToDark')}>
        <button
          type="button"
          aria-label={theme === 'dark' ? t('ops.nav.switchToLight') : t('ops.nav.switchToDark')}
          onClick={onToggleTheme}
          className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:text-slate-500 dark:hover:bg-slate-700/50 dark:hover:text-slate-300"
        >
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </Tooltip>
      <Tooltip label={language === 'zh' ? t('ops.nav.switchToEnglish') : t('ops.nav.switchToChinese')}>
        <button
          type="button"
          aria-label={language === 'zh' ? t('ops.nav.switchToEnglish') : t('ops.nav.switchToChinese')}
          onClick={onToggleLanguage}
          className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:text-slate-500 dark:hover:bg-slate-700/50 dark:hover:text-slate-300"
        >
          <Languages size={15} />
        </button>
      </Tooltip>
    </div>
  );
}
