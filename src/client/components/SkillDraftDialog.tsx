import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SKILL_CONTENT_MAX, SKILL_DESCRIPTION_MAX, SKILL_NAME_MAX, type ProjectSkill, type SkillDraft } from '../../shared/contracts.js';
import { request } from '../api.js';
import { btnPrimary, btnSecondary, card, hint, input, label, textarea } from '../styles.js';

/** 从已完成诊断生成排查手册草稿：可编辑后保存到项目排查手册；生成只读计算，保存走项目手册 POST。 */
export function SkillDraftDialog({ projectId, runId, onClose, onSaved }: {
  projectId: string;
  runId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<SkillDraft>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    request<SkillDraft>(`/api/v1/runs/${runId}/skill-draft`, { method: 'POST' })
      .then(value => { if (!cancelled) setDraft(value); })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [runId]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    setError('');
    try {
      await request<ProjectSkill>(`/api/v1/projects/${projectId}/skills`, {
        method: 'POST',
        body: JSON.stringify({ name: draft.name.trim(), description: draft.description.trim(), content: draft.content.trim() }),
      });
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
      <div className={`${card} flex max-h-[90vh] w-full max-w-2xl flex-col gap-3 overflow-y-auto p-4 shadow-lg dark:shadow-none`} role="dialog" aria-modal="true" aria-label={t('ops.diagnosis.skillDraftTitle')}>
        <b className="text-sm font-semibold text-slate-800 dark:text-slate-200">{t('ops.diagnosis.skillDraftTitle')}</b>
        {loading && (
          <div className="flex items-center gap-2 py-6 text-xs text-slate-500 dark:text-slate-400">
            <Loader2 size={13} className="animate-spin" />
            {t('ops.diagnosis.skillDraftLoading')}
          </div>
        )}
        {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}
        {draft && (
          <form className="space-y-2" onSubmit={save}>
            <label className="space-y-1">
              <span className={label}>{t('ops.repositories.skillName')}</span>
              <input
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
                className={`${textarea} min-h-56`}
                maxLength={SKILL_CONTENT_MAX}
                placeholder={t('ops.repositories.skillContentPlaceholder')}
                value={draft.content}
                onChange={event => setDraft({ ...draft, content: event.target.value })}
                required
              />
            </label>
            <p className={hint}>{t('ops.diagnosis.skillDraftHint')}</p>
            <div className="flex gap-2 pt-1">
              <button type="submit" className={btnPrimary} disabled={saving || loading}>{t('ops.diagnosis.skillDraftSave')}</button>
              <button type="button" className={btnSecondary} disabled={saving} onClick={onClose}>{t('ops.common.cancel')}</button>
            </div>
          </form>
        )}
        {!draft && !loading && (
          <div className="flex gap-2 pt-1">
            <button type="button" className={btnSecondary} onClick={onClose}>{t('ops.common.cancel')}</button>
          </div>
        )}
      </div>
    </div>
  );
}
