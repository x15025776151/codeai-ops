import type { RouteDeps } from './deps.js';

/** 测试夹具路由（仅 CODEAI_OPS_ENABLE_LAB=1 时注册）。 */
export function registerLabRoutes(deps: RouteDeps) {
  const { app, store, persist } = deps;
  const { evaluations } = store;
  app.get('/api/v1/test-environment/status', async (_req, res) => res.json({ data: await deps.environment().status() }));
  app.get('/api/v1/test-environment/scenarios', async (_req, res) => res.json({ data: await deps.environment().listScenarios() }));
  app.post('/api/v1/test-environment/start', async (_req, res) => {
    try {
      const status = await deps.environment().start();
      if (deps.environment().projectId) await persist();
      res.json({ data: status });
    }
    catch (error) { res.status(503).json({ error: error instanceof Error ? error.message : 'Test environment failed to start' }); }
  });
  app.post('/api/v1/test-environment/stop', async (req, res) => {
    try { await deps.environment().stop(req.body?.removeVolumes === true); await persist(); res.json({ data: { stopped: true } }); }
    catch { res.status(500).json({ error: 'Test environment shutdown failed' }); }
  });
  app.post('/api/v1/test-environment/inject/:scenarioId', async (req, res) => {
    try { res.json({ data: await deps.environment().inject(req.params.scenarioId) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario injection failed' }); }
  });
  app.post('/api/v1/test-environment/trigger', async (req, res) => {
    try { res.json({ data: await deps.environment().triggers(String(req.body?.scenarioId ?? '')) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario trigger lookup failed' }); }
  });
  app.post('/api/v1/test-environment/probe', async (req, res) => {
    try { res.json({ data: await deps.environment().probe(String(req.body?.route ?? '')) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario probe failed' }); }
  });
  app.post('/api/v1/test-environment/reset', async (_req, res) => {
    try { res.json({ data: await deps.environment().resetScenario() }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Scenario reset failed' }); }
  });
  app.get('/api/v1/test-environment/evaluations', (_req, res) => res.json({ data: [...evaluations.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }));
}
