import { useRef, useState } from 'react';
import { CopyPlus, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SKILL_CONTENT_MAX, SKILL_DESCRIPTION_MAX, SKILL_NAME_MAX, SKILLS_MAX } from '../../shared/contracts.js';
import { BUILTIN_SKILLS } from '../../shared/builtinSkills.js';
import type { OpsState } from '../useOpsApp.js';
import { btnDanger, btnPrimary, btnSecondary, input, label, textarea } from '../styles.js';

type SkillDraft = { id?: string; name: string; description: string; content: string };

/** 项目排查手册编辑面板：与项目知识同位置展开，内置手册只读、项目手册可增删改。 */
export function ProjectSkillsEditor({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<SkillDraft>();
  const formRef = useRef<HTMLFormElement>(null);
  const editor = ops.skillsEditor;
  if (!editor) return null;

  function openDraft(next: SkillDraft) {
    setDraft(next);
    requestAnimationFrame(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || !editor) return;
    const saved = await ops.saveProjectSkill(editor.projectId, draft);
    if (saved) setDraft(undefined);
  }

  return (
    <div className="mt-3 rounded-lg border border-slate-100 p-3 dark:border-slate-700/40">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400">{t('ops.repositories.skills')}</span>
        <button
          type="button"
          className={btnSecondary}
          disabled={ops.busy || !!draft || editor.skills.length >= SKILLS_MAX}
          onClick={() => setDraft({ name: '', description: '', content: '' })}
        >
          <Plus size={12} />
          {t('ops.repositories.skillAdd')}
        </button>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">{t('ops.repositories.skillsBuiltinHint')}</p>
      {!editor.skills.length && !draft && (
        <p className="mt-2 text-[11px] text-slate-400 dark:text-slate-500">{t('ops.repositories.skillsEmpty')}</p>
      )}
      <div className="mt-2 space-y-2">
        {editor.skills.map(skill => (
          <div key={skill.id} className="rounded-lg border border-slate-100 p-2 dark:border-slate-700/40">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <b className="block truncate text-xs font-semibold text-slate-700 dark:text-slate-200">{skill.name}</b>
                <p className="mt-0.5 break-words text-[11px] text-slate-500 dark:text-slate-400">{skill.description}</p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  className={btnSecondary}
                  disabled={ops.busy || !!draft}
                  onClick={() => setDraft({ id: skill.id, name: skill.name, description: skill.description, content: skill.content })}
                >
                  <Pencil size={12} />
                  {t('ops.common.edit')}
                </button>
                <button
                  type="button"
                  className={btnDanger}
                  disabled={ops.busy}
                  onClick={() => { if (window.confirm(t('ops.repositories.skillConfirmDelete', { name: skill.name }))) void ops.deleteProjectSkill(editor.projectId, skill.id); }}
                >
                  <Trash2 size={12} />
                  {t('ops.common.remove')}
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
      {draft && (
        <form ref={formRef} className="mt-3 space-y-2" onSubmit={submit}>
          <label className="space-y-1">
            <span className={label}>{t('ops.repositories.skillName')}</span>
            <input
              autoFocus
              className={input}
              maxLength={SKILL_NAME_MAX}
              placeholder={t('ops.repositories.skillNamePlaceholder')}
              value={draft.name}
              onChange={event => setDraft({ ...draft, name: event.target.value })}
              required
            />
          </label>
          <label className="space-y-1">
            <span className={label}>{t('ops.repositories.skillDescription')}</span>
            <input
              className={input}
              maxLength={SKILL_DESCRIPTION_MAX}
              placeholder={t('ops.repositories.skillDescriptionPlaceholder')}
              value={draft.description}
              onChange={event => setDraft({ ...draft, description: event.target.value })}
              required
            />
          </label>
          <label className="space-y-1">
            <span className={label}>{t('ops.repositories.skillContent')}</span>
            <textarea
              className={`${textarea} min-h-40`}
              maxLength={SKILL_CONTENT_MAX}
              placeholder={t('ops.repositories.skillContentPlaceholder')}
              value={draft.content}
              onChange={event => setDraft({ ...draft, content: event.target.value })}
              required
            />
          </label>
          <div className="flex gap-2">
            <button className={btnPrimary} disabled={ops.busy}>{t('ops.common.save')}</button>
            <button type="button" className={btnSecondary} disabled={ops.busy} onClick={() => setDraft(undefined)}>{t('ops.common.cancel')}</button>
          </div>
        </form>
      )}
      <div className="mt-3 rounded-lg border border-slate-100 p-3 dark:border-slate-700/40">
        <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400">{t('ops.repositories.skillsBuiltin')}</span>
        <div className="mt-2 space-y-2">
          {BUILTIN_SKILLS.map(skill => {
            const override = editor.skills.find(item => item.name.trim().toLowerCase() === skill.name.toLowerCase());
            return (
              <details key={skill.id} className="rounded-lg border border-slate-100 p-2 dark:border-slate-700/40">
                <summary className="flex cursor-pointer items-start justify-between gap-2">
                  <div className="min-w-0">
                    <b className="block truncate font-mono text-xs font-semibold text-slate-700 dark:text-slate-200">{skill.name}</b>
                    <p className="mt-0.5 break-words text-[11px] text-slate-500 dark:text-slate-400">{skill.description}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {override ? (
                      <>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[9px] font-medium text-slate-500 dark:bg-obsidian-700 dark:text-slate-400">
                          {t('ops.repositories.skillOverridden')}
                        </span>
                        <button
                          type="button"
                          className={`${btnSecondary} px-2 py-0.5 text-[10px]`}
                          disabled={ops.busy || !!draft}
                          onClick={event => {
                            event.preventDefault();
                            openDraft({ id: override.id, name: override.name, description: override.description, content: override.content });
                          }}
                        >
                          <Pencil size={10} />
                          {t('ops.repositories.skillEditOverride')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`${btnSecondary} px-2 py-0.5 text-[10px]`}
                        disabled={ops.busy || !!draft || editor.skills.length >= SKILLS_MAX}
                        onClick={event => {
                          event.preventDefault();
                          openDraft({ name: skill.name, description: skill.description, content: skill.content });
                        }}
                      >
                        <CopyPlus size={10} />
                        {t('ops.repositories.skillCustomize')}
                      </button>
                    )}
                  </div>
                </summary>
                <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">{skill.content}</pre>
              </details>
            );
          })}
        </div>
      </div>
    </div>
  );
}
