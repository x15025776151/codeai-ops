import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EnvBundle, EnvImportResult, EnvImportSummary } from '../../shared/envTransfer.js';
import { request } from '../api.js';
import type { OpsState } from '../useOpsApp.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input, label, sectionTitle } from '../styles.js';
import { DirectoryPickerModal } from './DirectoryPickerModal.js';

const checkbox = 'h-4 w-4 rounded border-slate-300 accent-blue-600 dark:border-slate-600';

type MissingRepository = { project: string; id: string; name: string; path: string };
type PickerState = { repositoryId: string; label: string; index: number; total: number };

function missingFrom(summaryData: EnvImportSummary | undefined): MissingRepository[] {
  return (summaryData?.projects ?? []).flatMap(project =>
    project.repositories
      .filter(repository => !repository.exists)
      .map(repository => ({ project: project.name, id: repository.id, name: repository.name, path: repository.path })));
}

export function TransferPage({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();

  const [includeModel, setIncludeModel] = useState(true);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportStatus, setExportStatus] = useState('');
  const [projectSelection, setProjectSelection] = useState<string[] | null>(null);
  const allProjectIds = ops.projects.map(project => project.id);
  const selectedProjectIds = projectSelection ?? allProjectIds;
  const allSelected = allProjectIds.length > 0 && allProjectIds.every(id => selectedProjectIds.includes(id));

  const fileInput = useRef<HTMLInputElement>(null);
  const [fileLabel, setFileLabel] = useState('');
  const [bundle, setBundle] = useState<unknown>();
  const [importPassphrase, setImportPassphrase] = useState('');
  const [validating, setValidating] = useState(false);
  const [summary, setSummary] = useState<EnvImportSummary>();
  const [repoPaths, setRepoPaths] = useState<Record<string, string>>({});
  const [picker, setPicker] = useState<PickerState>();
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [result, setResult] = useState<EnvImportResult>();

  const exportDisabled = exportBusy || selectedProjectIds.length === 0 || (includeSecrets && exportPassphrase.length < 6);
  const importDisabled = importing || !summary || (mode === 'replace' && !confirmReplace);
  const missingRepositories = missingFrom(summary);
  const mappedCount = missingRepositories.filter(repository => repoPaths[repository.id]?.trim()).length;
  const skippedProjects = (summary?.projects ?? []).filter(project =>
    project.repositories.length > 0
    && project.repositories.every(repository => !repository.exists)
    && !project.repositories.some(repository => repoPaths[repository.id]?.trim()));

  function openPicker(repository: MissingRepository, list: MissingRepository[]) {
    const index = list.findIndex(item => item.id === repository.id) + 1;
    setPicker({
      repositoryId: repository.id,
      label: `${repository.project} / ${repository.name}`,
      index: index > 0 ? index : 1,
      total: list.length,
    });
  }

  function handlePickDirectory(dir: string) {
    if (!picker || !summary) return;
    const updated = { ...repoPaths, [picker.repositoryId]: dir };
    setRepoPaths(updated);
    const missing = missingFrom(summary);
    const next = missing.find(repository => repository.id !== picker.repositoryId && !updated[repository.id]?.trim());
    if (next) openPicker(next, missing);
    else setPicker(undefined);
  }

  async function handleExport() {
    setExportBusy(true);
    setExportStatus('');
    try {
      const projectIds = selectedProjectIds.filter(id => allProjectIds.includes(id));
      const payload = { projectIds, includeModelConfig: includeModel, includeSecrets, ...(includeSecrets ? { passphrase: exportPassphrase } : {}) };
      const data = await request<EnvBundle>('/api/v1/env/export', { method: 'POST', body: JSON.stringify(payload) });
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const onlyProject = projectIds.length === 1 ? ops.projects.find(project => project.id === projectIds[0]) : undefined;
      const safeName = onlyProject?.name.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40);
      link.download = safeName ? `ops-env-${safeName}-${date}.json` : `ops-env-${date}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setExportStatus(t('ops.transfer.exportDone'));
    } catch (reason) {
      setExportStatus(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setExportBusy(false);
    }
  }

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setSummary(undefined);
    setResult(undefined);
    setImportError('');
    setBundle(undefined);
    if (!file) { setFileLabel(''); return; }
    setFileLabel(file.name);
    try {
      setBundle(JSON.parse(await file.text()) as unknown);
    } catch {
      setImportError(t('ops.transfer.invalidJson'));
    }
  }

  async function handleValidate() {
    if (bundle === undefined) return;
    setValidating(true);
    setImportError('');
    setSummary(undefined);
    setResult(undefined);
    setPicker(undefined);
    try {
      const validated = await request<EnvImportSummary>('/api/v1/env/import/validate', {
        method: 'POST',
        body: JSON.stringify({ bundle, ...(importPassphrase ? { passphrase: importPassphrase } : {}) }),
      });
      setSummary(validated);
      setRepoPaths({});
      setConfirmReplace(false);
      const missing = missingFrom(validated);
      const first = missing[0];
      if (first) {
        setPicker({
          repositoryId: first.id,
          label: `${first.project} / ${first.name}`,
          index: 1,
          total: missing.length,
        });
      }
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setValidating(false);
    }
  }

  async function handleImport() {
    if (!summary) return;
    setImporting(true);
    setImportError('');
    setResult(undefined);
    try {
      const paths = Object.fromEntries(Object.entries(repoPaths).filter(([, value]) => value.trim()).map(([key, value]) => [key, value.trim()]));
      const imported = await request<EnvImportResult>('/api/v1/env/import', {
        method: 'POST',
        body: JSON.stringify({ bundle, ...(importPassphrase ? { passphrase: importPassphrase } : {}), mode, repoPaths: paths }),
      });
      setResult(imported);
      await ops.onImportApplied(mode);
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <section className={`${card} p-5`}>
        <span className={eyebrow}>{t('ops.transfer.exportTitle')}</span>
        <h2 className={`${sectionTitle} mt-1`}>{t('ops.transfer.exportTitle')}</h2>
        <p className={`${hint} mt-1`}>{t('ops.transfer.exportDescription')}</p>
        <div className="mt-4 space-y-3">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className={eyebrow}>{t('ops.transfer.selectProjects')}</span>
                <p className={`${hint} mt-0.5`}>
                  {t('ops.transfer.projectsSelected', { count: selectedProjectIds.length, total: allProjectIds.length })}
                </p>
              </div>
              {allProjectIds.length > 0 && (
                <button
                  type="button"
                  className={`${btnSecondary} shrink-0`}
                  onClick={() => setProjectSelection(allSelected ? [] : null)}
                >
                  {allSelected ? t('ops.transfer.clearAll') : t('ops.transfer.selectAll')}
                </button>
              )}
            </div>
            {allProjectIds.length === 0 ? (
              <p className={`${hint} mt-2`}>{t('ops.transfer.noExportableProjects')}</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {ops.projects.map(project => {
                  const checked = selectedProjectIds.includes(project.id);
                  return (
                    <li key={project.id}>
                      <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                        <input
                          type="checkbox"
                          className={checkbox}
                          checked={checked}
                          onChange={event => setProjectSelection(
                            event.target.checked
                              ? [...selectedProjectIds, project.id]
                              : selectedProjectIds.filter(id => id !== project.id),
                          )}
                        />
                        <span className="truncate font-medium">{project.name}</span>
                        <span className={`${hint} shrink-0`}>
                          {t('ops.transfer.projectMeta', { repositories: project.repositories.length, resources: project.resources.length })}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
            <input type="checkbox" className={checkbox} checked={includeModel} onChange={event => setIncludeModel(event.target.checked)} />
            {t('ops.transfer.includeModelConfig')}
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
            <input type="checkbox" className={checkbox} checked={includeSecrets} onChange={event => setIncludeSecrets(event.target.checked)} />
            {t('ops.transfer.includeSecrets')}
          </label>
          {includeSecrets && (
            <div className="space-y-1.5">
              <label className={label} htmlFor="export-passphrase">{t('ops.transfer.passphraseLabel')}</label>
              <input
                id="export-passphrase"
                type="password"
                className={input}
                value={exportPassphrase}
                placeholder={t('ops.transfer.passphrasePlaceholder')}
                onChange={event => setExportPassphrase(event.target.value)}
                autoComplete="new-password"
              />
              <p className={hint}>{t('ops.transfer.passphraseHint')}</p>
            </div>
          )}
          <div className="flex items-center gap-3">
            <button type="button" className={btnPrimary} disabled={exportDisabled} onClick={() => void handleExport()}>
              {exportBusy ? t('ops.transfer.exportBusy') : t('ops.transfer.exportButton')}
            </button>
            {exportStatus && <span className={`${hint} text-slate-600 dark:text-slate-300`}>{exportStatus}</span>}
          </div>
        </div>
      </section>

      <section className={`${card} p-5`}>
        <span className={eyebrow}>{t('ops.transfer.importTitle')}</span>
        <h2 className={`${sectionTitle} mt-1`}>{t('ops.transfer.importTitle')}</h2>
        <p className={`${hint} mt-1`}>{t('ops.transfer.importDescription')}</p>
        <div className="mt-4 space-y-3">
          <div className="space-y-1.5">
            <label className={label}>{t('ops.transfer.fileLabel')}</label>
            <div className="flex items-center gap-3">
              <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" onChange={event => void handleFile(event)} />
              <button type="button" className={btnSecondary} onClick={() => fileInput.current?.click()}>{t('ops.transfer.chooseFile')}</button>
              <span className={hint}>{fileLabel || t('ops.transfer.noFile')}</span>
            </div>
          </div>
          <div className="space-y-1.5">
            <label className={label} htmlFor="import-passphrase">{t('ops.transfer.importPassphraseLabel')}</label>
            <input
              id="import-passphrase"
              type="password"
              className={input}
              value={importPassphrase}
              placeholder={t('ops.transfer.importPassphrasePlaceholder')}
              onChange={event => setImportPassphrase(event.target.value)}
              autoComplete="off"
            />
          </div>
          <button type="button" className={btnSecondary} disabled={bundle === undefined || validating} onClick={() => void handleValidate()}>
            {validating ? t('ops.transfer.validating') : t('ops.transfer.validateButton')}
          </button>

          {summary && (
            <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900">
              <div>
                <span className={eyebrow}>{t('ops.transfer.summaryTitle')}</span>
                <p className="mt-1 text-xs text-slate-700 dark:text-slate-200">
                  {t('ops.transfer.summaryProjects', { count: summary.projects.length })}
                  {summary.modelConfig ? ` · ${t('ops.transfer.summaryModel')}` : ''}
                  {` · ${summary.secrets.included ? t('ops.transfer.summarySecretsIncluded') : t('ops.transfer.summarySecretsNone')}`}
                </p>
              </div>
              {summary.projects.length === 0 ? (
                <p className={hint}>{t('ops.transfer.noProjects')}</p>
              ) : (
                <ul className="space-y-2">
                  {summary.projects.map(project => (
                    <li key={project.id} className="rounded-lg border border-slate-200 bg-white p-2.5 text-xs dark:border-slate-700/40 dark:bg-obsidian-800">
                      <div className="flex items-center justify-between gap-2">
                        <b className="truncate font-medium text-slate-700 dark:text-slate-200">{project.name}</b>
                        <span className={hint}>{t('ops.transfer.summaryResources', { count: project.resourceCount })}</span>
                      </div>
                      <ul className="mt-1.5 space-y-1">
                        {project.repositories.map(repository => (
                          <li key={repository.id} className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                            <span className="text-slate-600 dark:text-slate-300">{repository.name}</span>
                            <span className="ml-1 break-all font-mono text-[10px]">{repository.path}</span>
                            {!repository.exists && <span className="ml-1 text-rose-600 dark:text-rose-400">· {t('ops.transfer.repositoryMissing')}</span>}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
              {skippedProjects.length > 0 && (
                <div className="space-y-1">
                  {skippedProjects.map(project => (
                    <p key={project.id} className="text-xs leading-relaxed text-amber-600 dark:text-amber-400">
                      {t('ops.transfer.projectWillSkip', { name: project.name })}
                    </p>
                  ))}
                </div>
              )}
              {missingRepositories.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className={eyebrow}>{t('ops.transfer.repositoryRemap')}</span>
                    <span className={hint}>{t('ops.transfer.repositoryMappedCount', { done: mappedCount, total: missingRepositories.length })}</span>
                  </div>
                  <p className={hint}>{t('ops.transfer.repositoryMultiHint')}</p>
                  {missingRepositories.map(repository => (
                    <div key={repository.id} className="space-y-1">
                      <label className={hint} htmlFor={`repo-path-${repository.id}`}>
                        {repository.project} / {repository.name}
                        <span className="ml-1 break-all font-mono text-[10px]">{repository.path}</span>
                        {repoPaths[repository.id]?.trim()
                          ? <span className="ml-1 text-emerald-600 dark:text-emerald-400">· {t('ops.transfer.repositoryMapped')}</span>
                          : <span className="ml-1 text-rose-600 dark:text-rose-400">· {t('ops.transfer.repositoryMissing')}</span>}
                      </label>
                      <div className="flex gap-2">
                        <input
                          id={`repo-path-${repository.id}`}
                          className={input}
                          value={repoPaths[repository.id] ?? ''}
                          placeholder={t('ops.transfer.repositoryPathPlaceholder')}
                          onChange={event => setRepoPaths(previous => ({ ...previous, [repository.id]: event.target.value }))}
                        />
                        <button
                          type="button"
                          className={`${btnSecondary} shrink-0`}
                          onClick={() => openPicker(repository, missingRepositories)}
                        >
                          {t('ops.common.browse')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="space-y-2">
                <span className={eyebrow}>{t('ops.transfer.modeLabel')}</span>
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                  <input type="radio" name="import-mode" className={checkbox} checked={mode === 'merge'} onChange={() => setMode('merge')} />
                  {t('ops.transfer.modeMerge')}
                </label>
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                  <input type="radio" name="import-mode" className={checkbox} checked={mode === 'replace'} onChange={() => setMode('replace')} />
                  {t('ops.transfer.modeReplace')}
                </label>
                {mode === 'replace' && (
                  <label className="flex items-center gap-2 text-xs text-rose-600 dark:text-rose-400">
                    <input type="checkbox" className={checkbox} checked={confirmReplace} onChange={event => setConfirmReplace(event.target.checked)} />
                    {t('ops.transfer.confirmReplace')}
                  </label>
                )}
              </div>
              <button type="button" className={btnPrimary} disabled={importDisabled} onClick={() => void handleImport()}>
                {importing ? t('ops.transfer.importing') : t('ops.transfer.importButton')}
              </button>
            </div>
          )}

          {importError && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-600 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
              {importError}
            </div>
          )}
          {result && (
            <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400">
              <p>{t('ops.transfer.importDone', { projects: result.applied.projects, repositories: result.applied.repositories, resources: result.applied.resources })}</p>
              {result.warnings.length > 0 && (
                <div>
                  <b className="block">{t('ops.transfer.warningsTitle', { count: result.warnings.length })}</b>
                  <ul className="mt-1 list-disc space-y-1 pl-4">
                    {result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </section>
      {picker && (
        <DirectoryPickerModal
          title={t('ops.transfer.repositoryPickerTitle', { name: picker.label, index: picker.index, total: picker.total })}
          onSelect={handlePickDirectory}
          onClose={() => setPicker(undefined)}
        />
      )}
    </div>
  );
}
