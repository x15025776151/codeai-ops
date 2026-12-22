import { useTranslation } from 'react-i18next';
import type { OpsState } from '../useOpsApp.js';
import { hint, input, label, textarea } from '../styles.js';

const AUTH_OPTIONS = ['none', 'bearer', 'cookie', 'basic'] as const;

/** HTTP 接口资源的专属表单字段：接口地址、鉴权、固定请求头、方法/路径白名单与接口文档。 */
export function HttpResourceFields({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const toggleMethod = (method: 'GET' | 'POST') => {
    const next = ops.httpAllowedMethods.includes(method)
      ? ops.httpAllowedMethods.filter(item => item !== method)
      : [...ops.httpAllowedMethods, method];
    ops.setHttpAllowedMethods(next);
  };
  return (
    <>
      <input
        aria-label={t('ops.environments.httpBaseUrl')}
        className={`${input} font-mono md:col-span-2`}
        placeholder={t('ops.environments.httpBaseUrlPlaceholder')}
        value={ops.httpBaseUrl}
        onChange={event => ops.setHttpBaseUrl(event.target.value)}
        required
      />
      <label className={`${label} space-y-1.5`}>
        <span>{t('ops.environments.httpAuth')}</span>
        <select aria-label={t('ops.environments.httpAuth')} className={input} value={ops.httpAuth} onChange={event => ops.setHttpAuth(event.target.value as typeof ops.httpAuth)}>
          {AUTH_OPTIONS.map(option => <option key={option} value={option}>{t(`ops.environments.httpAuth_${option}`)}</option>)}
        </select>
      </label>
      {ops.httpAuth !== 'none' && (
        <input
          aria-label={t('ops.environments.httpSecret')}
          autoComplete="new-password"
          className={input}
          type="password"
          placeholder={ops.editingResource ? t('ops.environments.secretKeep') : ops.httpAuth === 'basic' ? t('ops.environments.httpSecretBasic') : t('ops.environments.httpSecret')}
          value={ops.resourceSecret}
          onChange={event => ops.setResourceSecret(event.target.value)}
          required={!ops.editingResource}
        />
      )}
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.httpHeaders')}</span>
        <textarea
          aria-label={t('ops.environments.httpHeaders')}
          className={`${textarea} min-h-16 font-mono`}
          placeholder='{"X-Api-Key": "..."}'
          value={ops.httpHeaders}
          onChange={event => ops.setHttpHeaders(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.httpHeadersHelp')}</small>
      </label>
      <div className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.httpAllowedMethods')}</span>
        <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-600 dark:text-slate-300">
          {(['GET', 'POST'] as const).map(method => (
            <label key={method} className="flex items-center gap-1.5">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-blue-600"
                checked={ops.httpAllowedMethods.includes(method)}
                onChange={() => toggleMethod(method)}
              />
              {method}
            </label>
          ))}
        </div>
        <small className={hint}>{t('ops.environments.httpAllowedMethodsHelp')}</small>
      </div>
      <label className={`${label} space-y-1.5 md:col-span-2`}>
        <span>{t('ops.environments.httpAllowedPaths')}</span>
        <textarea
          aria-label={t('ops.environments.httpAllowedPaths')}
          className={`${textarea} min-h-20 font-mono`}
          placeholder={'/api/v1/query\n/api/v1/metrics/*'}
          value={ops.httpAllowedPaths}
          onChange={event => ops.setHttpAllowedPaths(event.target.value)}
        />
        <small className={hint}>{t('ops.environments.httpAllowedPathsHelp')}</small>
      </label>
      <details className="rounded-lg border border-slate-200 px-2.5 py-2 dark:border-slate-700/40 md:col-span-2">
        <summary className="cursor-pointer text-xs font-medium text-slate-600 dark:text-slate-300">{t('ops.environments.httpDocs')}</summary>
        <div className="mt-2 space-y-1.5">
          <textarea
            aria-label={t('ops.environments.httpDocs')}
            className={`${textarea} min-h-40 font-mono`}
            placeholder={t('ops.environments.httpDocsPlaceholder')}
            value={ops.httpDocs}
            onChange={event => ops.setHttpDocs(event.target.value)}
          />
          <small className={hint}>{t('ops.environments.httpDocsHelp')}</small>
        </div>
      </details>
      <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={ops.httpInsecureTls} onChange={event => ops.setHttpInsecureTls(event.target.checked)} />
        {t('ops.environments.httpInsecure')}
      </label>
      <textarea
        aria-label={t('ops.environments.httpCaCert')}
        className={`${textarea} min-h-16 font-mono md:col-span-2`}
        placeholder={t('ops.environments.httpCaCert')}
        value={ops.httpCaCert}
        onChange={event => ops.setHttpCaCert(event.target.value)}
      />
      <p className={`${hint} md:col-span-2`}>{t('ops.environments.httpHelp')}</p>
    </>
  );
}
