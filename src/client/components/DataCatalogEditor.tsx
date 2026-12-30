import { useEffect, useState } from 'react';
import { Database, Download, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  ChunkMergeOp,
  ChunkMode,
  DataMetricSpec,
  DataQueryTemplate,
  DataTableSpec,
  DataTableTier,
  Project,
  ProjectDataCatalog,
  SchemaImportResult,
} from '../../shared/contracts.js';
import { isSqlResource } from '../../shared/resourceKinds.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';
import { btnDanger, btnPrimary, btnSecondary, input, label, textarea } from '../styles.js';
import type { OpsState } from '../useOpsApp.js';

type CatalogTab = 'tables' | 'metrics' | 'templates';
type TableDraft = {
  id?: string; table: string; tier: DataTableTier; estimatedRows: string; summary: string;
  requiredFilterColumns: string; preferredChunkColumn: string; preferredChunkMode: ChunkMode;
  preferredSummaryTable: string; notes: string;
};
type MetricDraft = {
  id?: string; name: string; aliases: string; sourceTables: string;
  additive: boolean; definition: string; sqlHint: string;
};
type TemplateDraft = {
  id?: string; name: string; description: string; sql: string;
  chunked: boolean; chunkMode: ChunkMode; initialStep: string; groupBy: string; aggregations: string;
};

const EMPTY_CATALOG: ProjectDataCatalog = { tables: [], metrics: [], templates: [] };
const splitCsv = (raw: string) => raw.split(/[,，]/).map(s => s.trim()).filter(Boolean);

function parseAggs(raw: string): Array<{ column: string; op: ChunkMergeOp }> {
  return splitCsv(raw).flatMap(token => {
    const [col, opRaw] = token.split(':').map(s => s.trim());
    const op = opRaw === 'min' || opRaw === 'max' ? opRaw : 'sum';
    return col ? [{ column: col, op }] : [];
  });
}

function formatAggs(aggs?: Array<{ column: string; op: ChunkMergeOp }>): string {
  return (aggs ?? []).map(a => `${a.column}:${a.op}`).join(', ');
}

/** 项目数据语义层编辑面板：大表索引约束（支持从 DB 自动导入）、业务指标口径与已验证 SQL 模板。 */
export function DataCatalogEditor({ project, ops }: { project: Project; ops: OpsState }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<CatalogTab>('tables');
  const [catalog, setCatalog] = useState<ProjectDataCatalog>(project.dataCatalog ?? EMPTY_CATALOG);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importMeta, setImportMeta] = useState<string>('');
  const sqlResources = project.resources.filter(isSqlResource);
  const [importResourceId, setImportResourceId] = useState(sqlResources[0]?.id ?? '');

  const [tableDraft, setTableDraft] = useState<TableDraft>();
  const [metricDraft, setMetricDraft] = useState<MetricDraft>();
  const [templateDraft, setTemplateDraft] = useState<TemplateDraft>();

  useEffect(() => {
    setCatalog(project.dataCatalog ?? EMPTY_CATALOG);
  }, [project.dataCatalog]);

  useEffect(() => {
    if (!sqlResources.some(r => r.id === importResourceId)) {
      setImportResourceId(sqlResources[0]?.id ?? '');
    }
  }, [project.resources, importResourceId, sqlResources]);

  const busy = ops.busy || saving || importing;

  async function persistCatalog(next: { tables: unknown[]; metrics: unknown[]; templates: unknown[] }, toastKey = 'ops.toast.dataCatalogSaved') {
    setSaving(true);
    ops.setError('');
    try {
      const saved = await request<ProjectDataCatalog>(`/api/v1/projects/${project.id}/data-catalog`, {
        method: 'PUT',
        body: JSON.stringify(next),
      });
      setCatalog(saved);
      await ops.refresh();
      ops.notify(t(toastKey));
      return true;
    } catch (reason) {
      ops.setError(errorMessage(reason));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function importSchema() {
    if (!importResourceId) return;
    setImporting(true);
    ops.setError('');
    try {
      const res = await request<SchemaImportResult>(`/api/v1/projects/${project.id}/data-catalog/import-schema`, {
        method: 'POST',
        body: JSON.stringify({ resourceId: importResourceId }),
      });
      const candidateByName = new Map(res.candidates.map(c => [c.table.toLowerCase(), c]));
      const existingByName = new Set(catalog.tables.map(item => item.table.toLowerCase()));
      let updatedCount = 0;
      const mergedExisting = catalog.tables.map(item => {
        const c = candidateByName.get(item.table.toLowerCase());
        if (!c) return item;
        const isDefaultSummary = item.summary === item.table || item.summary.startsWith(`${item.table} (~`);
        const nextSummary = isDefaultSummary && c.tableComment ? c.suggestedSummary : item.summary;
        const canEnrichNotes = Boolean(c.suggestedNotes) && (!item.notes || (item.notes.startsWith('Indexes:') && !item.notes.includes('Columns:') && Boolean(c.columnComments?.length)));
        const nextNotes = canEnrichNotes ? c.suggestedNotes : item.notes;
        if (nextSummary === item.summary && nextNotes === item.notes) return item;
        updatedCount += 1;
        return { ...item, summary: nextSummary, ...(nextNotes ? { notes: nextNotes } : {}) };
      });
      const additions = res.candidates
        .filter(c => !existingByName.has(c.table.toLowerCase()))
        .map(c => ({
          resourceId: importResourceId,
          table: c.table,
          tier: c.tier,
          ...(c.estimatedRows ? { estimatedRows: c.estimatedRows } : {}),
          summary: c.suggestedSummary,
          requiredFilterColumns: c.suggestedFilterColumns,
          ...(c.suggestedChunkColumn ? { preferredChunkColumn: c.suggestedChunkColumn, preferredChunkMode: c.suggestedChunkMode } : {}),
          ...(c.suggestedNotes ? { notes: c.suggestedNotes } : {}),
        }));
      setImportMeta(t('ops.repositories.dataImportMeta', {
        dialect: res.dialect,
        version: res.serverVersion ? ` ${res.serverVersion}` : '',
        count: res.candidates.length,
      }));
      const changedCount = additions.length + updatedCount;
      if (changedCount) {
        const saved = await request<ProjectDataCatalog>(`/api/v1/projects/${project.id}/data-catalog`, {
          method: 'PUT',
          body: JSON.stringify({ ...catalog, tables: [...mergedExisting, ...additions] }),
        });
        setCatalog(saved);
        await ops.refresh();
      }
      ops.notify(t('ops.toast.schemaImported', { count: changedCount }));
    } catch (reason) {
      ops.setError(errorMessage(reason));
    } finally {
      setImporting(false);
    }
  }

  async function saveTable(event: React.FormEvent) {
    event.preventDefault();
    if (!tableDraft) return;
    const item = {
      ...(tableDraft.id ? { id: tableDraft.id } : {}),
      table: tableDraft.table.trim(),
      tier: tableDraft.tier,
      ...(tableDraft.estimatedRows.trim() ? { estimatedRows: tableDraft.estimatedRows.trim() } : {}),
      summary: tableDraft.summary.trim(),
      requiredFilterColumns: splitCsv(tableDraft.requiredFilterColumns),
      ...(tableDraft.preferredChunkColumn.trim()
        ? { preferredChunkColumn: tableDraft.preferredChunkColumn.trim(), preferredChunkMode: tableDraft.preferredChunkMode }
        : {}),
      ...(tableDraft.preferredSummaryTable.trim() ? { preferredSummaryTable: tableDraft.preferredSummaryTable.trim() } : {}),
      ...(tableDraft.notes.trim() ? { notes: tableDraft.notes.trim() } : {}),
    };
    const nextTables = tableDraft.id
      ? catalog.tables.map(t0 => t0.id === tableDraft.id ? item : t0)
      : [...catalog.tables, item];
    if (await persistCatalog({ ...catalog, tables: nextTables })) setTableDraft(undefined);
  }

  async function saveMetric(event: React.FormEvent) {
    event.preventDefault();
    if (!metricDraft) return;
    const item = {
      ...(metricDraft.id ? { id: metricDraft.id } : {}),
      name: metricDraft.name.trim(),
      aliases: splitCsv(metricDraft.aliases),
      sourceTables: splitCsv(metricDraft.sourceTables),
      additive: metricDraft.additive,
      definition: metricDraft.definition.trim(),
      ...(metricDraft.sqlHint.trim() ? { sqlHint: metricDraft.sqlHint.trim() } : {}),
    };
    const nextMetrics = metricDraft.id
      ? catalog.metrics.map(m => m.id === metricDraft.id ? item : m)
      : [...catalog.metrics, item];
    if (await persistCatalog({ ...catalog, metrics: nextMetrics })) setMetricDraft(undefined);
  }

  async function saveTemplate(event: React.FormEvent) {
    event.preventDefault();
    if (!templateDraft) return;
    const stepRaw = templateDraft.initialStep.trim();
    const initialStep = templateDraft.chunkMode === 'integer' ? Number(stepRaw) || 500_000 : (stepRaw || '1d');
    const item = {
      ...(templateDraft.id ? { id: templateDraft.id } : {}),
      name: templateDraft.name.trim(),
      description: templateDraft.description.trim(),
      sql: templateDraft.sql.trim(),
      params: [],
      ...(templateDraft.chunked
        ? {
            chunked: {
              chunkMode: templateDraft.chunkMode,
              initialStep,
              groupBy: splitCsv(templateDraft.groupBy),
              aggregations: parseAggs(templateDraft.aggregations),
            },
          }
        : {}),
    };
    const nextTemplates = templateDraft.id
      ? catalog.templates.map(tpl => tpl.id === templateDraft.id ? item : tpl)
      : [...catalog.templates, item];
    if (await persistCatalog({ ...catalog, templates: nextTemplates })) setTemplateDraft(undefined);
  }

  const editTable = (t0: DataTableSpec) => setTableDraft({
    id: t0.id, table: t0.table, tier: t0.tier, estimatedRows: t0.estimatedRows ?? '', summary: t0.summary,
    requiredFilterColumns: t0.requiredFilterColumns.join(', '),
    preferredChunkColumn: t0.preferredChunkColumn ?? '', preferredChunkMode: t0.preferredChunkMode ?? 'time',
    preferredSummaryTable: t0.preferredSummaryTable ?? '', notes: t0.notes ?? '',
  });
  const editMetric = (m: DataMetricSpec) => setMetricDraft({
    id: m.id, name: m.name, aliases: m.aliases.join(', '), sourceTables: m.sourceTables.join(', '),
    additive: m.additive, definition: m.definition, sqlHint: m.sqlHint ?? '',
  });
  const editTemplate = (tpl: DataQueryTemplate) => setTemplateDraft({
    id: tpl.id, name: tpl.name, description: tpl.description, sql: tpl.sql,
    chunked: Boolean(tpl.chunked), chunkMode: tpl.chunked?.chunkMode ?? 'time',
    initialStep: tpl.chunked ? String(tpl.chunked.initialStep) : '1d',
    groupBy: (tpl.chunked?.groupBy ?? []).join(', '), aggregations: formatAggs(tpl.chunked?.aggregations),
  });

  return (
    <div className="mt-3 rounded-lg border border-slate-100 p-3 dark:border-slate-700/40">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[10px] font-medium text-slate-500 dark:text-slate-400">
          <Database size={12} />
          {t('ops.repositories.dataCatalog')}
        </span>
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700/50 dark:bg-obsidian-900">
          {([
            ['tables', t('ops.repositories.dataTabTables', { count: catalog.tables.length })],
            ['metrics', t('ops.repositories.dataTabMetrics', { count: catalog.metrics.length })],
            ['templates', t('ops.repositories.dataTabTemplates', { count: catalog.templates.length })],
          ] as const).map(([key, text]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`rounded-md px-2.5 py-1 text-[10px] font-medium transition-colors ${tab === key ? 'bg-white text-blue-600 shadow-sm dark:bg-obsidian-700 dark:text-blue-400' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400'}`}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">{t('ops.repositories.dataCatalogHint')}</p>

      {tab === 'tables' && (
        <div className="mt-2.5 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {sqlResources.length ? (
              <>
                <select className={`${input} w-auto max-w-xs`} value={importResourceId} onChange={e => setImportResourceId(e.target.value)} aria-label={t('ops.repositories.dataImportResource')}>
                  {sqlResources.map(r => <option key={r.id} value={r.id}>{r.name} ({r.environment})</option>)}
                </select>
                <button type="button" className={btnSecondary} disabled={busy || !importResourceId} onClick={() => void importSchema()}>
                  <Download size={12} />
                  {importing ? t('ops.repositories.dataImporting') : t('ops.repositories.dataImportButton')}
                </button>
              </>
            ) : (
              <span className="text-[11px] text-slate-400">{t('ops.repositories.dataImportEmpty')}</span>
            )}
            <button type="button" className={`${btnSecondary} ml-auto`} disabled={busy || !!tableDraft} onClick={() => setTableDraft({ table: '', tier: 'detail', estimatedRows: '', summary: '', requiredFilterColumns: '', preferredChunkColumn: '', preferredChunkMode: 'time', preferredSummaryTable: '', notes: '' })}>
              <Plus size={12} />
              {t('ops.repositories.dataTableAdd')}
            </button>
          </div>
          {importMeta && <p className="text-[10px] text-emerald-600 dark:text-emerald-400">{importMeta}</p>}
          {!catalog.tables.length && !tableDraft && <p className="text-[11px] text-slate-400">{t('ops.repositories.dataTableEmpty')}</p>}
          {catalog.tables.map(item => (
            <div key={item.id} className="rounded-lg border border-slate-100 p-2 dark:border-slate-700/40">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <b className="font-mono text-xs font-semibold text-slate-700 dark:text-slate-200">{item.table}</b>
                  <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[9px] text-slate-500 dark:bg-obsidian-700 dark:text-slate-300">{item.tier}{item.estimatedRows ? ` · ${item.estimatedRows}` : ''}</span>
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{item.summary}</p>
                  {!!item.requiredFilterColumns.length && <p className="mt-0.5 font-mono text-[10px] text-amber-600 dark:text-amber-400">WHERE: {item.requiredFilterColumns.join(', ')}{item.preferredChunkColumn ? ` · chunk: ${item.preferredChunkColumn} (${item.preferredChunkMode ?? 'time'})` : ''}</p>}
                  {item.preferredSummaryTable && <p className="mt-0.5 font-mono text-[10px] text-emerald-600 dark:text-emerald-400">summary → {item.preferredSummaryTable}</p>}
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button type="button" className={btnSecondary} disabled={busy || !!tableDraft} onClick={() => editTable(item)}><Pencil size={12} />{t('ops.common.edit')}</button>
                  <button type="button" className={btnDanger} disabled={busy} onClick={() => void persistCatalog({ ...catalog, tables: catalog.tables.filter(x => x.id !== item.id) })}><Trash2 size={12} />{t('ops.common.remove')}</button>
                </div>
              </div>
            </div>
          ))}
          {tableDraft && (
            <form className="grid grid-cols-1 gap-2 rounded-lg border border-blue-100 p-2.5 dark:border-blue-500/20 md:grid-cols-2" onSubmit={saveTable}>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableName')}</span><input className={input} value={tableDraft.table} onChange={e => setTableDraft({ ...tableDraft, table: e.target.value })} required /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableTier')}</span>
                <select className={input} value={tableDraft.tier} onChange={e => setTableDraft({ ...tableDraft, tier: e.target.value as DataTableTier })}>
                  <option value="detail">{t('ops.repositories.dataTierDetail')}</option>
                  <option value="summary">{t('ops.repositories.dataTierSummary')}</option>
                  <option value="dimension">{t('ops.repositories.dataTierDimension')}</option>
                </select>
              </label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableRows')}</span><input className={input} placeholder="e.g. 80M" value={tableDraft.estimatedRows} onChange={e => setTableDraft({ ...tableDraft, estimatedRows: e.target.value })} /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableSummary')}</span><input className={input} value={tableDraft.summary} onChange={e => setTableDraft({ ...tableDraft, summary: e.target.value })} required /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableFilterCols')}</span><input className={input} placeholder="created_at" value={tableDraft.requiredFilterColumns} onChange={e => setTableDraft({ ...tableDraft, requiredFilterColumns: e.target.value })} /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableChunkCol')}</span><input className={input} placeholder="created_at / id" value={tableDraft.preferredChunkColumn} onChange={e => setTableDraft({ ...tableDraft, preferredChunkColumn: e.target.value })} /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableChunkMode')}</span>
                <select className={input} value={tableDraft.preferredChunkMode} onChange={e => setTableDraft({ ...tableDraft, preferredChunkMode: e.target.value as ChunkMode })}>
                  <option value="time">{t('ops.repositories.dataChunkTime')}</option>
                  <option value="integer">{t('ops.repositories.dataChunkInteger')}</option>
                </select>
              </label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableSummaryRef')}</span><input className={input} placeholder="dws_order_daily" value={tableDraft.preferredSummaryTable} onChange={e => setTableDraft({ ...tableDraft, preferredSummaryTable: e.target.value })} /></label>
              <label className="space-y-1 md:col-span-2"><span className={label}>{t('ops.repositories.dataTableNotes')}</span><textarea className={`${textarea} min-h-16`} value={tableDraft.notes} onChange={e => setTableDraft({ ...tableDraft, notes: e.target.value })} /></label>
              <div className="flex gap-2 md:col-span-2">
                <button className={btnPrimary} disabled={busy}>{t('ops.common.save')}</button>
                <button type="button" className={btnSecondary} disabled={busy} onClick={() => setTableDraft(undefined)}>{t('ops.common.cancel')}</button>
              </div>
            </form>
          )}
        </div>
      )}

      {tab === 'metrics' && (
        <div className="mt-2.5 space-y-2">
          <div className="flex justify-end">
            <button type="button" className={btnSecondary} disabled={busy || !!metricDraft} onClick={() => setMetricDraft({ name: '', aliases: '', sourceTables: '', additive: true, definition: '', sqlHint: '' })}>
              <Plus size={12} />{t('ops.repositories.dataMetricAdd')}
            </button>
          </div>
          {!catalog.metrics.length && !metricDraft && <p className="text-[11px] text-slate-400">{t('ops.repositories.dataMetricEmpty')}</p>}
          {catalog.metrics.map(m => (
            <div key={m.id} className="rounded-lg border border-slate-100 p-2 dark:border-slate-700/40">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{m.name}</b>
                  {!m.additive && <span className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[9px] text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">non-additive</span>}
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{m.definition}</p>
                  {m.sqlHint && <code className="mt-0.5 block truncate font-mono text-[10px] text-slate-400">{m.sqlHint}</code>}
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button type="button" className={btnSecondary} disabled={busy || !!metricDraft} onClick={() => editMetric(m)}><Pencil size={12} />{t('ops.common.edit')}</button>
                  <button type="button" className={btnDanger} disabled={busy} onClick={() => void persistCatalog({ ...catalog, metrics: catalog.metrics.filter(x => x.id !== m.id) })}><Trash2 size={12} />{t('ops.common.remove')}</button>
                </div>
              </div>
            </div>
          ))}
          {metricDraft && (
            <form className="grid grid-cols-1 gap-2 rounded-lg border border-blue-100 p-2.5 dark:border-blue-500/20 md:grid-cols-2" onSubmit={saveMetric}>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataMetricName')}</span><input className={input} value={metricDraft.name} onChange={e => setMetricDraft({ ...metricDraft, name: e.target.value })} required /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataMetricAliases')}</span><input className={input} value={metricDraft.aliases} onChange={e => setMetricDraft({ ...metricDraft, aliases: e.target.value })} /></label>
              <label className="space-y-1 md:col-span-2"><span className={label}>{t('ops.repositories.dataMetricSources')}</span><input className={input} placeholder="orders, order_items" value={metricDraft.sourceTables} onChange={e => setMetricDraft({ ...metricDraft, sourceTables: e.target.value })} /></label>
              <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
                <input type="checkbox" checked={metricDraft.additive} onChange={e => setMetricDraft({ ...metricDraft, additive: e.target.checked })} />
                {t('ops.repositories.dataMetricAdditive')}
              </label>
              <label className="space-y-1 md:col-span-2"><span className={label}>{t('ops.repositories.dataMetricDefinition')}</span><textarea className={`${textarea} min-h-16`} value={metricDraft.definition} onChange={e => setMetricDraft({ ...metricDraft, definition: e.target.value })} required /></label>
              <label className="space-y-1 md:col-span-2"><span className={label}>{t('ops.repositories.dataMetricSqlHint')}</span><input className={input} value={metricDraft.sqlHint} onChange={e => setMetricDraft({ ...metricDraft, sqlHint: e.target.value })} /></label>
              <div className="flex gap-2 md:col-span-2">
                <button className={btnPrimary} disabled={busy}>{t('ops.common.save')}</button>
                <button type="button" className={btnSecondary} disabled={busy} onClick={() => setMetricDraft(undefined)}>{t('ops.common.cancel')}</button>
              </div>
            </form>
          )}
        </div>
      )}

      {tab === 'templates' && (
        <div className="mt-2.5 space-y-2">
          <div className="flex justify-end">
            <button type="button" className={btnSecondary} disabled={busy || !!templateDraft} onClick={() => setTemplateDraft({ name: '', description: '', sql: '', chunked: true, chunkMode: 'time', initialStep: '1d', groupBy: '', aggregations: '' })}>
              <Plus size={12} />{t('ops.repositories.dataTemplateAdd')}
            </button>
          </div>
          {!catalog.templates.length && !templateDraft && <p className="text-[11px] text-slate-400">{t('ops.repositories.dataTemplateEmpty')}</p>}
          {catalog.templates.map(tpl => (
            <div key={tpl.id} className="rounded-lg border border-slate-100 p-2 dark:border-slate-700/40">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{tpl.name}</b>
                  {tpl.chunked && <span className="ml-2 rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[9px] text-blue-600 dark:bg-blue-500/10 dark:text-blue-400">chunked · {tpl.chunked.initialStep}</span>}
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{tpl.description}</p>
                  <code className="mt-0.5 block truncate font-mono text-[10px] text-slate-400">{tpl.sql}</code>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button type="button" className={btnSecondary} disabled={busy || !!templateDraft} onClick={() => editTemplate(tpl)}><Pencil size={12} />{t('ops.common.edit')}</button>
                  <button type="button" className={btnDanger} disabled={busy} onClick={() => void persistCatalog({ ...catalog, templates: catalog.templates.filter(x => x.id !== tpl.id) })}><Trash2 size={12} />{t('ops.common.remove')}</button>
                </div>
              </div>
            </div>
          ))}
          {templateDraft && (
            <form className="grid grid-cols-1 gap-2 rounded-lg border border-blue-100 p-2.5 dark:border-blue-500/20 md:grid-cols-2" onSubmit={saveTemplate}>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTemplateName')}</span><input className={input} value={templateDraft.name} onChange={e => setTemplateDraft({ ...templateDraft, name: e.target.value })} required /></label>
              <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTemplateDesc')}</span><input className={input} value={templateDraft.description} onChange={e => setTemplateDraft({ ...templateDraft, description: e.target.value })} required /></label>
              <label className="space-y-1 md:col-span-2"><span className={label}>{t('ops.repositories.dataTemplateSql')}</span><textarea className={`${textarea} min-h-24 font-mono`} value={templateDraft.sql} onChange={e => setTemplateDraft({ ...templateDraft, sql: e.target.value })} required /></label>
              <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 md:col-span-2">
                <input type="checkbox" checked={templateDraft.chunked} onChange={e => setTemplateDraft({ ...templateDraft, chunked: e.target.checked })} />
                {t('ops.repositories.dataTemplateChunked')}
              </label>
              {templateDraft.chunked && (
                <>
                  <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTableChunkMode')}</span>
                    <select className={input} value={templateDraft.chunkMode} onChange={e => setTemplateDraft({ ...templateDraft, chunkMode: e.target.value as ChunkMode })}>
                      <option value="time">{t('ops.repositories.dataChunkTime')}</option>
                      <option value="integer">{t('ops.repositories.dataChunkInteger')}</option>
                    </select>
                  </label>
                  <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTemplateStep')}</span><input className={input} value={templateDraft.initialStep} onChange={e => setTemplateDraft({ ...templateDraft, initialStep: e.target.value })} /></label>
                  <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTemplateGroupBy')}</span><input className={input} placeholder="dt, channel" value={templateDraft.groupBy} onChange={e => setTemplateDraft({ ...templateDraft, groupBy: e.target.value })} /></label>
                  <label className="space-y-1"><span className={label}>{t('ops.repositories.dataTemplateAggs')}</span><input className={input} placeholder="order_cnt:sum, gmv:sum" value={templateDraft.aggregations} onChange={e => setTemplateDraft({ ...templateDraft, aggregations: e.target.value })} /></label>
                </>
              )}
              <div className="flex gap-2 md:col-span-2">
                <button className={btnPrimary} disabled={busy}>{t('ops.common.save')}</button>
                <button type="button" className={btnSecondary} disabled={busy} onClick={() => setTemplateDraft(undefined)}>{t('ops.common.cancel')}</button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
