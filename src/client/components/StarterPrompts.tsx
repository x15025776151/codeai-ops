import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { RunMode } from '../../shared/contracts.js';

const STARTER_KEYS: Record<RunMode, readonly [string, string, string]> = {
  incident: [
    'ops.diagnosis.starterIncident1',
    'ops.diagnosis.starterIncident2',
    'ops.diagnosis.starterIncident3',
  ],
  general: [
    'ops.diagnosis.starterGeneral1',
    'ops.diagnosis.starterGeneral2',
    'ops.diagnosis.starterGeneral3',
  ],
  data: [
    'ops.diagnosis.starterData1',
    'ops.diagnosis.starterData2',
    'ops.diagnosis.starterData3',
  ],
};

/** 新建会话空白态的按模式示例提问胶囊，降低首次提问阻力。 */
export function StarterPrompts({ mode, onSelect }: { mode: RunMode; onSelect: (prompt: string) => void }) {
  const { t } = useTranslation();
  const keys = STARTER_KEYS[mode];
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-[10px] text-slate-400 dark:text-slate-500">
        <Sparkles size={10} />
        {t('ops.diagnosis.starterTitle')}
      </span>
      {keys.map(key => {
        const text = t(key);
        return (
          <button
            key={key}
            type="button"
            onClick={() => onSelect(text)}
            className="max-w-full truncate rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50/70 hover:text-blue-600 dark:border-slate-700/50 dark:bg-obsidian-900 dark:text-slate-300 dark:hover:border-blue-500/40 dark:hover:bg-blue-500/10 dark:hover:text-blue-400"
            title={text}
          >
            {text}
          </button>
        );
      })}
    </div>
  );
}
