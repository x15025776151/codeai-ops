import { useTranslation } from 'react-i18next';
import type { Resource } from '../../shared/contracts.js';
import { btnPrimary, btnSecondary, hint, input } from '../styles.js';

export type DuplicatingResource = { projectId: string; resource: Resource; environment: string };

/** 资源复制的内联选组面板：确认后由父组件调复制接口并进入编辑态。 */
export function DuplicateResourcePanel({ duplicating, onChange, onConfirm, onCancel, datalistId, busy }: {
  duplicating: DuplicatingResource;
  onChange: (next: DuplicatingResource) => void;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
  datalistId: string;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="ml-[72px] rounded-lg border border-blue-200 bg-blue-50 p-2.5 dark:border-blue-500/30 dark:bg-blue-500/10">
      <p className="text-[11px] font-medium text-slate-700 dark:text-slate-200">{t('ops.environments.duplicateTitle', { name: duplicating.resource.name })}</p>
      <input
        aria-label={t('ops.environments.duplicateTargetGroup')}
        className={`${input} mt-2`}
        list={datalistId}
        placeholder={t('ops.environments.environmentPlaceholder')}
        value={duplicating.environment}
        onChange={event => onChange({ ...duplicating, environment: event.target.value })}
      />
      {'via' in duplicating.resource && duplicating.resource.via && (
        <p className={`${hint} mt-1.5`}>{t('ops.environments.duplicateViaHint')}</p>
      )}
      <div className="mt-2 flex gap-2">
        <button type="button" className={`${btnPrimary} h-8`} disabled={busy || !duplicating.environment.trim()} onClick={() => { void onConfirm(); }}>
          {t('ops.environments.duplicateConfirm')}
        </button>
        <button type="button" className={`${btnSecondary} h-8`} disabled={busy} onClick={onCancel}>
          {t('ops.common.cancel')}
        </button>
      </div>
    </div>
  );
}
