import { randomUUID } from 'node:crypto';
import {
  DATA_TEMPLATES_MAX,
  dataQueryTemplateInputSchema,
  projectDataCatalogInputSchema,
  schemaImportRequestSchema,
  type DataQueryTemplate,
  type ProjectDataCatalog,
} from '../../shared/contracts.js';
import { emptyDataCatalog } from '../dataCatalog.js';
import { inspectSqlResourceSchema } from '../sqlSchemaInspector.js';
import { readableError } from '../validationError.js';
import type { RouteDeps } from './deps.js';

function assignIds<T extends { id?: string }>(items: readonly T[]): Array<Omit<T, 'id'> & { id: string }> {
  return items.map(item => ({ ...item, id: item.id ?? randomUUID() }));
}

function isEmptyCatalog(catalog: ProjectDataCatalog): boolean {
  return !catalog.tables.length && !catalog.metrics.length && !catalog.templates.length;
}

/** 项目数据语义层路由（大表约束 / 指标口径 / 已验证 SQL 模板 + 表结构自动导入）。 */
export function registerDataCatalogRoutes(deps: RouteDeps) {
  const { app, store, persist, projectLock, secrets } = deps;
  const { projects } = store;
  const findProject = (id: string) => {
    const project = projects.get(id);
    return project && !deps.environment().isTestProject(project.id) ? project : undefined;
  };

  app.get('/api/v1/projects/:id/data-catalog', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    res.json({ data: project.dataCatalog ?? emptyDataCatalog() });
  });

  app.put('/api/v1/projects/:id/data-catalog', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = projectDataCatalogInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map(i => `${i.path.join('.') || 'dataCatalog'}: ${i.message}`).join('; ') });
      return;
    }
    const next: ProjectDataCatalog = {
      tables: assignIds(parsed.data.tables),
      metrics: assignIds(parsed.data.metrics),
      templates: assignIds(parsed.data.templates),
    };
    await projectLock.run(project.id, async () => {
      const previous = project.dataCatalog;
      if (isEmptyCatalog(next)) delete project.dataCatalog; else project.dataCatalog = next;
      try { await persist(); } catch (error) {
        if (previous) project.dataCatalog = previous; else delete project.dataCatalog;
        throw error;
      }
      res.json({ data: project.dataCatalog ?? emptyDataCatalog() });
    });
  });

  app.post('/api/v1/projects/:id/data-catalog/templates', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = dataQueryTemplateInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map(i => `${i.path.join('.') || 'template'}: ${i.message}`).join('; ') });
      return;
    }
    await projectLock.run(project.id, async () => {
      const previous = project.dataCatalog;
      const base = previous ? { tables: [...previous.tables], metrics: [...previous.metrics], templates: [...previous.templates] } : emptyDataCatalog();
      const existingIndex = parsed.data.id ? base.templates.findIndex(item => item.id === parsed.data.id) : -1;
      if (existingIndex < 0 && base.templates.length >= DATA_TEMPLATES_MAX) {
        res.status(409).json({ error: `项目已验证 SQL 模板最多 ${DATA_TEMPLATES_MAX} 个` });
        return;
      }
      const template: DataQueryTemplate = {
        ...parsed.data,
        id: parsed.data.id ?? randomUUID(),
        verifiedAt: parsed.data.verifiedAt ?? new Date().toISOString(),
      };
      if (existingIndex >= 0) base.templates[existingIndex] = template;
      else base.templates.push(template);
      project.dataCatalog = base;
      try { await persist(); } catch (error) {
        if (previous) project.dataCatalog = previous; else delete project.dataCatalog;
        throw error;
      }
      res.status(existingIndex >= 0 ? 200 : 201).json({ data: template });
    });
  });

  app.delete('/api/v1/projects/:id/data-catalog/templates/:templateId', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    await projectLock.run(project.id, async () => {
      const previous = project.dataCatalog;
      if (!previous?.templates.some(item => item.id === req.params.templateId)) {
        res.status(404).json({ error: 'Template not found' });
        return;
      }
      const next: ProjectDataCatalog = {
        tables: [...previous.tables],
        metrics: [...previous.metrics],
        templates: previous.templates.filter(item => item.id !== req.params.templateId),
      };
      if (isEmptyCatalog(next)) delete project.dataCatalog; else project.dataCatalog = next;
      try { await persist(); } catch (error) {
        project.dataCatalog = previous;
        throw error;
      }
      res.status(204).end();
    });
  });

  app.post('/api/v1/projects/:id/data-catalog/import-schema', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
    const parsed = schemaImportRequestSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: '请选择有效的 MySQL 或 PostgreSQL 数据库资源' }); return; }
    const resource = project.resources.find(item => item.id === parsed.data.resourceId);
    if (!resource || (resource.kind !== 'mysql' && resource.kind !== 'postgresql')) {
      res.status(404).json({ error: '仅支持从当前项目的 MySQL 或 PostgreSQL 资源导入表结构' });
      return;
    }
    try {
      const result = await inspectSqlResourceSchema(project, resource, secrets, AbortSignal.timeout(15_000));
      res.json({ data: result });
    } catch (error) {
      res.status(422).json({ error: readableError(error, '读取数据库表结构与索引失败') });
    }
  });
}
