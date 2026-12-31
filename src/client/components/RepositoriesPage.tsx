import { useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useOpsHost } from '../host.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, btnSecondary, card, eyebrow, input, label } from '../styles.js';
import { DirectoryPickerModal } from './DirectoryPickerModal.js';
import { ProjectCard } from './ProjectCard.js';

export function RepositoriesPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const host = useOpsHost();
  const [showPicker, setShowPicker] = useState(false);
  const [addFormOpen, setAddFormOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const hasProjects = ops.projects.length > 0;
  const showAddForm = !hasProjects || addFormOpen;

  function openAddForm(projectId = '') {
    ops.setTargetProject(projectId);
    setAddFormOpen(true);
    requestAnimationFrame(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  }

  async function submitAddRepository(event: React.FormEvent) {
    const ok = await ops.addRepository(event);
    if (ok) setAddFormOpen(false);
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <span className={eyebrow}>{t('ops.repositories.eyebrow')}</span>
          <h2 className="mt-0.5 text-lg font-semibold text-slate-800 dark:text-slate-200">{t('ops.repositories.title')}</h2>
          <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">{t('ops.repositories.intro')}</p>
        </div>
        {hasProjects && (
          <button
            type="button"
            disabled={ops.busy}
            aria-expanded={addFormOpen}
            className={addFormOpen ? btnSecondary : btnPrimary}
            onClick={() => addFormOpen ? setAddFormOpen(false) : openAddForm('')}
          >
            {addFormOpen ? <X size={13} /> : <Plus size={13} />}
            {addFormOpen ? t('ops.repositories.collapseAddForm') : t('ops.repositories.add')}
          </button>
        )}
      </div>

      {showAddForm && (
        <form
          ref={formRef}
          onSubmit={event => { void submitAddRepository(event); }}
          className={`${card} grid grid-cols-1 items-end gap-3 p-4 md:grid-cols-2 xl:grid-cols-3`}
        >
          <label className="space-y-1.5">
            <span className={label}>{t('ops.repositories.targetProject')}</span>
            <select className={input} value={ops.targetProject} onChange={event => ops.setTargetProject(event.target.value)}>
              <option value="">{t('ops.repositories.newProject')}</option>
              {ops.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          {!ops.targetProject && (
            <label className="space-y-1.5">
              <span className={label}>{t('ops.repositories.projectName')}</span>
              <input className={input} placeholder={t('ops.repositories.projectNamePlaceholder')} value={ops.projectName} onChange={event => ops.setProjectName(event.target.value)} maxLength={120} />
            </label>
          )}
          <label className="space-y-1.5">
            <span className={label}>{t('ops.repositories.name')}</span>
            <input className={input} placeholder={t('ops.repositories.namePlaceholder')} value={ops.name} onChange={event => ops.setName(event.target.value)} required />
          </label>
          <label className="space-y-1.5 md:col-span-2">
            <span className={label}>{t('ops.repositories.path')}</span>
            <div className="flex gap-2">
              <input className={input} placeholder={t('ops.repositories.pathPlaceholder')} value={ops.path} onChange={event => ops.setPath(event.target.value)} required />
              {host.activeProjectPath && (
                <button
                  type="button"
                  className={`${btnSecondary} shrink-0`}
                  title={host.activeProjectPath}
                  onClick={() => ops.applyRepositoryDirectorySelected(host.activeProjectPath!)}
                >
                  {t('ops.common.useCurrentWorkspace', { defaultValue: '当前工作区' })}
                </button>
              )}
              <button type="button" className={`${btnSecondary} shrink-0`} onClick={() => setShowPicker(true)}>{t('ops.common.browse')}</button>
            </div>
          </label>
          {showPicker && (
            <DirectoryPickerModal
              title={t('ops.common.browse')}
              initialPath={ops.path.trim() || undefined}
              onSelect={dir => { ops.applyRepositoryDirectorySelected(dir); setShowPicker(false); }}
              onClose={() => setShowPicker(false)}
            />
          )}
          <label className="space-y-1.5 md:col-span-2">
            <span className={label}>{t('ops.repositories.description')}</span>
            <input className={input} placeholder={t('ops.repositories.descriptionPlaceholder')} value={ops.description} maxLength={500} onChange={event => ops.setDescription(event.target.value)} />
          </label>
          <div className="flex gap-2">
            <button disabled={ops.busy} className={`${btnPrimary} h-9 flex-1`}>
              {ops.busy ? t('ops.repositories.adding') : t('ops.repositories.add')}
            </button>
            {hasProjects && (
              <button type="button" className={`${btnSecondary} h-9`} disabled={ops.busy} onClick={() => setAddFormOpen(false)}>
                {t('ops.common.cancel')}
              </button>
            )}
          </div>
        </form>
      )}

      <div className="space-y-3">
        {ops.projects.map(item => (
          <ProjectCard key={item.id} project={item} ops={ops} onAddRepository={openAddForm} />
        ))}
      </div>

      {!hasProjects && (
        <div className="rounded-xl border border-dashed border-slate-200 p-8 text-center text-xs text-slate-400 dark:border-slate-700/50 dark:text-slate-500">
          {t('ops.repositories.empty')}
        </div>
      )}
    </div>
  );
}
