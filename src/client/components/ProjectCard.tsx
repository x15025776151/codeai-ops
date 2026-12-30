import { useState } from 'react';
import { ArrowUpRight, BookOpen, Brain, Database, FileText, FolderGit2, GitCommitHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PROJECT_KNOWLEDGE_MAX, assessMemoryFreshness, projectEnvironmentNames, type Project } from '../../shared/contracts.js';
import type { OpsState } from '../useOpsApp.js';
import { btnDanger, btnPrimary, btnSecondary, card, input, label, textarea } from '../styles.js';
import { DataCatalogEditor } from './DataCatalogEditor.js';
import { ProjectMemoriesEditor } from './ProjectMemoriesEditor.js';
import { ProjectSkillsEditor } from './ProjectSkillsEditor.js';

type ProjectTab = 'repos' | 'knowledge' | 'memories' | 'skills' | 'dataCatalog';

export function ProjectCard({ project, ops, onAddRepository }: {
  project: Project;
  ops: OpsState;
  onAddRepository: (projectId: string) => void;
}) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<ProjectTab>('repos');
  const [knowledgeDraft, setKnowledgeDraft] = useState<string>();

  const isActive = project.id === ops.selected;
  const runActive = ops.run?.status === 'running';
  const hasKnowledge = Boolean(project.knowledge?.trim());
  const activeMemories = (project.memories ?? []).filter(item => item.status === 'active');
  const activeMemoriesCount = activeMemories.length;
  const pendingMemoriesCount = (project.memories ?? []).filter(item => item.status === 'pending').length;
  const staleMemoriesCount = activeMemories.filter(item => assessMemoryFreshness(item, project).level === 'stale').length;
  const skillsCount = project.skills?.length ?? 0;
  const catalogCount = (project.dataCatalog?.tables.length ?? 0)
    + (project.dataCatalog?.metrics.length ?? 0)
    + (project.dataCatalog?.templates.length ?? 0);

  async function submitKnowledge(event: React.FormEvent) {
    event.preventDefault();
    if (knowledgeDraft === undefined) return;
    const ok = await ops.updateProjectKnowledge(project.id, knowledgeDraft);
    if (ok) setKnowledgeDraft(undefined);
  }

  function handleSwitchAndDiagnose() {
    ops.setSelected(project.id);
    ops.newConversation();
    ops.setSection('diagnosis');
    ops.notify(t('ops.toast.projectActivated', { name: project.name }));
  }

  const tabs: Array<{ id: ProjectTab; label: string; icon: typeof FolderGit2; count?: number; dot?: boolean; alertCount?: number }> = [
    { id: 'repos', label: t('ops.repositories.tabRepos'), icon: FolderGit2, count: project.repositories.length },
    { id: 'knowledge', label: t('ops.repositories.tabKnowledge'), icon: FileText, dot: hasKnowledge },
    { id: 'memories', label: t('ops.repositories.tabMemories'), icon: Brain, count: activeMemoriesCount, alertCount: pendingMemoriesCount, dot: staleMemoriesCount > 0 },
    { id: 'skills', label: t('ops.repositories.tabSkills'), icon: BookOpen, count: skillsCount },
    { id: 'dataCatalog', label: t('ops.repositories.tabDataCatalog'), icon: Database, count: catalogCount },
  ];

  const tabId = (tab: ProjectTab) => `project-${project.id}-tab-${tab}`;
  const panelId = (tab: ProjectTab) => `project-${project.id}-panel-${tab}`;

  return (
    <article className={`${card} overflow-hidden ${isActive ? 'border-blue-300/80 ring-1 ring-blue-100 dark:border-blue-500/40 dark:ring-blue-500/20' : ''}`}>
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 pb-3 pt-4">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${isActive ? 'bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400' : 'bg-slate-100 text-slate-500 dark:bg-obsidian-700 dark:text-slate-300'}`}>
            <FolderGit2 size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <b className="truncate text-sm font-semibold text-slate-800 dark:text-slate-200">{project.name}</b>
              {isActive && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-blue-500 dark:bg-blue-400" />
                  {t('ops.repositories.activeProjectBadge')}
                </span>
              )}
            </div>
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              {t('ops.repositories.projectSummary', { repos: project.repositories.length, resources: project.resources.length })}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {isActive ? (
            <button type="button" className={btnSecondary} onClick={() => ops.setSection('diagnosis')}>
              {t('ops.repositories.goToDiagnosis')}
              <ArrowUpRight size={12} />
            </button>
          ) : (
            <button
              type="button"
              className={btnSecondary}
              disabled={runActive}
              title={runActive ? t('ops.repositories.setActiveRunningHint') : t('ops.repositories.switchAndDiagnoseHint')}
              onClick={handleSwitchAndDiagnose}
            >
              {t('ops.repositories.switchAndDiagnose')}
              <ArrowUpRight size={12} />
            </button>
          )}
          <button
            type="button"
            disabled={ops.busy}
            className={btnDanger}
            onClick={() => { if (window.confirm(t('ops.repositories.confirmRemoveProject', { name: project.name }))) void ops.removeProject(project.id); }}
          >
            <Trash2 size={12} />
            {t('ops.common.remove')}
          </button>
        </div>
      </div>

      <div
        role="tablist"
        aria-label={project.name}
        className="flex items-center gap-1 overflow-x-auto border-y border-slate-100 bg-slate-50/60 px-4 dark:border-slate-700/40 dark:bg-obsidian-900/40"
      >
        {tabs.map(tab => {
          const Icon = tab.icon;
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={tabId(tab.id)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId(tab.id)}
              onClick={() => setActiveTab(tab.id)}
              className={`relative -mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium transition-colors ${
                selected
                  ? 'border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                  : 'border-transparent text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Icon size={13} />
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span className={`rounded-full px-1.5 py-0.25 font-mono text-[10px] leading-tight ${
                  selected
                    ? 'bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400'
                    : 'bg-slate-200/70 text-slate-500 dark:bg-obsidian-700 dark:text-slate-400'
                }`}>
                  {tab.count}
                </span>
              )}
              {tab.alertCount ? (
                <span className="rounded-full bg-amber-100 px-1.5 py-0.25 font-mono text-[10px] font-medium leading-tight text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                  +{tab.alertCount}
                </span>
              ) : null}
              {tab.dot && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={panelId(activeTab)}
        aria-labelledby={tabId(activeTab)}
        className="p-4"
      >
        {activeTab === 'repos' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">{t('ops.repositories.reposTabHint')}</p>
              <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => onAddRepository(project.id)}>
                <Plus size={12} />
                {t('ops.repositories.addToProject')}
              </button>
            </div>
            <div className="space-y-2">
              {project.repositories.map(repository => {
                const enabled = repository.enabled !== false;
                return (
                  <div key={repository.id} className={`rounded-lg border border-slate-100 p-3 dark:border-slate-700/40 ${enabled ? '' : 'opacity-60'}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <b className="flex items-center gap-1.5 truncate text-xs font-semibold text-slate-700 dark:text-slate-200">
                          {repository.name}
                          {!enabled && (
                            <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[9px] font-medium text-slate-500 dark:bg-obsidian-700 dark:text-slate-400">
                              {t('ops.repositories.repositoryDisabled')}
                            </span>
                          )}
                        </b>
                        <p className={`mt-1 text-[11px] leading-relaxed ${repository.description ? 'text-slate-500 dark:text-slate-400' : 'text-slate-400 dark:text-slate-500'}`}>
                          {repository.description || t('ops.repositories.descriptionEmpty')}
                        </p>
                        <p className="mt-1 break-all font-mono text-[10px] text-slate-400 dark:text-slate-500">{repository.path}</p>
                        {Object.entries(repository.productionCommits ?? {}).map(([group, commit]) => (
                          <p key={group} className="mt-1 break-all text-[11px] text-slate-500 dark:text-slate-400">
                            {t('ops.repositories.productionCommitGroupValue', { group, commit })}
                          </p>
                        ))}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={enabled ? t('ops.repositories.toggleRepositoryOn', { name: repository.name }) : t('ops.repositories.toggleRepositoryOff', { name: repository.name })}
                        title={enabled ? t('ops.repositories.toggleRepositoryOn', { name: repository.name }) : t('ops.repositories.toggleRepositoryOff', { name: repository.name })}
                        disabled={ops.busy}
                        onClick={() => void ops.toggleRepository(project.id, repository.id, !enabled)}
                        className={`relative mt-0.5 h-4 w-7 shrink-0 rounded-full transition-colors disabled:opacity-50 ${enabled ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-600'}`}
                      >
                        <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-all ${enabled ? 'left-3.5' : 'left-0.5'}`} />
                      </button>
                    </div>

                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={ops.busy}
                        className={btnSecondary}
                        onClick={() => ops.setRepoEditor({ projectId: project.id, repoId: repository.id, description: repository.description ?? '', productionCommits: { ...(repository.productionCommits ?? {}) } })}
                      >
                        <GitCommitHorizontal size={12} />
                        {t('ops.repositories.edit')}
                      </button>
                      <button
                        type="button"
                        disabled={ops.busy || project.repositories.length <= 1}
                        title={project.repositories.length <= 1 ? t('ops.repositories.lastRepositoryHint') : undefined}
                        className={`${btnDanger} disabled:cursor-not-allowed disabled:opacity-50`}
                        onClick={() => { if (window.confirm(t('ops.repositories.confirmRemoveRepository', { name: repository.name }))) void ops.removeRepository(project.id, repository.id); }}
                      >
                        <Trash2 size={12} />
                        {t('ops.repositories.removeRepository')}
                      </button>
                    </div>

                    {ops.repoEditor?.repoId === repository.id && (
                      <form className="mt-3 space-y-2" onSubmit={event => { void ops.updateRepository(event); }}>
                        <input
                          autoFocus
                          className={input}
                          placeholder={t('ops.repositories.descriptionPlaceholder')}
                          aria-label={t('ops.repositories.description')}
                          value={ops.repoEditor.description}
                          maxLength={500}
                          onChange={event => ops.setRepoEditor({ ...ops.repoEditor!, description: event.target.value })}
                        />
                        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                          {Array.from(new Set([...projectEnvironmentNames(project), ...Object.keys(repository.productionCommits ?? {})])).map(group => (
                            <label key={group} className="space-y-1">
                              <span className={label}>{t('ops.repositories.productionCommitForGroup', { group })}</span>
                              <input
                                className={input}
                                placeholder={t('ops.repositories.commitPlaceholder')}
                                aria-label={t('ops.repositories.productionCommitForGroup', { group })}
                                value={ops.repoEditor!.productionCommits[group] ?? ''}
                                maxLength={40}
                                onChange={event => ops.setRepoEditor({ ...ops.repoEditor!, productionCommits: { ...ops.repoEditor!.productionCommits, [group]: event.target.value } })}
                              />
                            </label>
                          ))}
                        </div>
                        <div className="flex gap-2">
                          <button className={btnPrimary} disabled={ops.busy}>{t('ops.common.save')}</button>
                          <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => ops.setRepoEditor(undefined)}>{t('ops.common.cancel')}</button>
                        </div>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {activeTab === 'knowledge' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
                {t('ops.repositories.knowledgeHint')}
              </p>
              {knowledgeDraft === undefined && hasKnowledge && (
                <button
                  type="button"
                  className={`${btnSecondary} shrink-0`}
                  disabled={ops.busy}
                  onClick={() => setKnowledgeDraft(project.knowledge ?? '')}
                >
                  <Pencil size={12} />
                  {t('ops.repositories.editKnowledge')}
                </button>
              )}
            </div>

            {knowledgeDraft !== undefined ? (
              <form className="flex flex-col gap-2.5" onSubmit={event => { void submitKnowledge(event); }}>
                <textarea
                  autoFocus
                  className={`${textarea} min-h-36`}
                  maxLength={PROJECT_KNOWLEDGE_MAX}
                  placeholder={t('ops.repositories.knowledgePlaceholder')}
                  aria-label={t('ops.repositories.knowledge')}
                  value={knowledgeDraft}
                  onChange={event => setKnowledgeDraft(event.target.value)}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[10px] text-slate-400 dark:text-slate-500">
                    {t('ops.repositories.knowledgeChars', { count: knowledgeDraft.length, max: PROJECT_KNOWLEDGE_MAX })}
                  </span>
                  <div className="flex gap-2">
                    <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => setKnowledgeDraft(undefined)}>
                      {t('ops.common.cancel')}
                    </button>
                    <button className={btnPrimary} disabled={ops.busy}>{t('ops.common.save')}</button>
                  </div>
                </div>
              </form>
            ) : hasKnowledge ? (
              <div className="rounded-lg border border-slate-100 bg-slate-50/50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900/40">
                <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {project.knowledge}
                </p>
                <div className="mt-2 flex justify-end">
                  <span className="font-mono text-[10px] text-slate-400 dark:text-slate-500">
                    {t('ops.repositories.knowledgeChars', { count: project.knowledge!.length, max: PROJECT_KNOWLEDGE_MAX })}
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-slate-200 px-4 py-6 text-center dark:border-slate-700/50">
                <p className="text-xs text-slate-400 dark:text-slate-500">{t('ops.repositories.knowledgeEmpty')}</p>
                <button
                  type="button"
                  className={btnSecondary}
                  disabled={ops.busy}
                  onClick={() => setKnowledgeDraft('')}
                >
                  <Pencil size={12} />
                  {t('ops.repositories.addKnowledge')}
                </button>
              </div>
            )}
          </div>
        )}

        {activeTab === 'memories' && <ProjectMemoriesEditor project={project} ops={ops} />}
        {activeTab === 'skills' && <ProjectSkillsEditor project={project} ops={ops} />}
        {activeTab === 'dataCatalog' && <DataCatalogEditor project={project} ops={ops} />}
      </div>
    </article>
  );
}
