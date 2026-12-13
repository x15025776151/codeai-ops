import { useTranslation } from 'react-i18next';
import { btnSecondary } from '../styles.js';

export function Pager({ page, pageCount, total, onChange }: {
  page: number;
  pageCount: number;
  total: number;
  onChange: (page: number) => void;
}) {
  const { t } = useTranslation();
  if (pageCount <= 1) return null;
  return (
    <div className="mt-2 flex items-center justify-between gap-2 font-mono text-[10px] text-slate-400 dark:text-slate-500">
      <button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)} className={`${btnSecondary} px-2 py-1`}>
        {t('ops.common.previous')}
      </button>
      <span>{t('ops.common.pageInfo', { page, pageCount, total })}</span>
      <button type="button" disabled={page >= pageCount} onClick={() => onChange(page + 1)} className={`${btnSecondary} px-2 py-1`}>
        {t('ops.common.next')}
      </button>
    </div>
  );
}
