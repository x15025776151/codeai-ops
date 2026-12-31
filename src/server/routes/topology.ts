import { topologyQueryInput } from '../../shared/contracts.js';
import { DomainError } from '../projectService.js';
import { queryProjectTopology } from '../topologyService.js';
import { readableError } from '../validationError.js';
import type { RouteDeps } from './deps.js';

/** 服务拓扑查询路由（纯 HTTP 适配，拓扑拉取逻辑由 topologyService + skywalkingClient 承担）。 */
export function registerTopologyRoutes(deps: RouteDeps) {
  const { app, store, secrets } = deps;

  app.get('/v1/projects/:id/topology', async (req, res) => {
    const project = store.projects.get(req.params.id);
    if (!project) { res.status(404).json({ error: 'Project not found' }); return; }

    const rawTime = req.query.timeRangeMinutes;
    const rawMetrics = req.query.includeMetrics;
    const rawServiceId = typeof req.query.serviceId === 'string' && req.query.serviceId.trim() ? req.query.serviceId.trim() : undefined;
    const parsed = topologyQueryInput.safeParse({
      ...(typeof req.query.environment === 'string' && req.query.environment.trim() ? { environment: req.query.environment } : {}),
      ...(typeof req.query.resourceId === 'string' && req.query.resourceId.trim() ? { resourceId: req.query.resourceId.trim() } : {}),
      ...(typeof req.query.layer === 'string' && req.query.layer.trim() ? { layer: req.query.layer.trim() } : {}),
      ...(rawServiceId ? { serviceIds: [rawServiceId] } : {}),
      ...(rawTime !== undefined && rawTime !== '' ? { timeRangeMinutes: Number(rawTime) } : {}),
      ...(rawMetrics !== undefined ? { includeMetrics: rawMetrics !== 'false' && rawMetrics !== '0' } : {}),
    });
    if (!parsed.success) {
      res.status(400).json({ error: '拓扑查询参数不合法（请检查时间范围、资源 ID 与资源组名称）' });
      return;
    }

    try {
      const graph = await queryProjectTopology(project, parsed.data, secrets, AbortSignal.timeout(25_000));
      res.json({ data: graph });
    } catch (error) {
      if (error instanceof DomainError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      res.status(502).json({ error: readableError(error, '拉取服务拓扑失败') });
    }
  });
}
