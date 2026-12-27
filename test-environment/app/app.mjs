import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import mysql from 'mysql2/promise';
import pg from 'pg';
import Redis from 'ioredis';

const scenarios = JSON.parse(readFileSync(new URL('./scenarios.json', import.meta.url), 'utf8'));
const logPath = process.env.DEMO_LOG || '/var/log/opsdemo/app.log';
fs.mkdirSync(path.dirname(logPath), { recursive: true });
function log(level, event, fields = {}) {
  fs.appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), level, service: 'opsdemo', event, ...fields })}\n`);
}
let mode = 'healthy';
let cpuUntil = 0;
let diskBytes = 0;
let cpuWorker;
function authenticated(req) {
  const actual = Buffer.from(req.headers['x-scenario-token'] || '');
  const expected = Buffer.from(process.env.SCENARIO_TOKEN || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
async function triggerDeadlock() {
  const first = new pg.Client({ host: process.env.PGHOST, database: process.env.PGDATABASE, user: process.env.PGUSER, password: process.env.PGPASSWORD });
  const second = new pg.Client({ host: process.env.PGHOST, database: process.env.PGDATABASE, user: process.env.PGUSER, password: process.env.PGPASSWORD });
  await Promise.all([first.connect(), second.connect()]);
  try {
    await Promise.all([first.query('BEGIN'), second.query('BEGIN')]);
    await Promise.all([first.query('UPDATE incident_records SET status=status WHERE id=1'), second.query('UPDATE incident_records SET status=status WHERE id=2')]);
    const outcomes = await Promise.allSettled([
      (async () => { await new Promise(resolve => setTimeout(resolve, 80)); return first.query('UPDATE incident_records SET status=status WHERE id=2'); })(),
      second.query('UPDATE incident_records SET status=status WHERE id=1'),
    ]);
    await Promise.allSettled([first.query('ROLLBACK'), second.query('ROLLBACK')]);
    const failure = outcomes.find(result => result.status === 'rejected');
    log('error', 'database_deadlock', { database: 'postgresql', code: failure?.status === 'rejected' ? failure.reason.code : '40P01', detail: 'Controlled opposing row-lock order on incident_records' });
  } finally { await Promise.allSettled([first.end(), second.end()]); }
}
async function inject(id) {
  if (!Object.hasOwn(scenarios, id)) throw new Error('unknown scenario');
  mode = id;
  if (id === 'host-cpu') {
    cpuUntil = Date.now() + 120_000;
    cpuWorker?.terminate();
    cpuWorker = new Worker('const { parentPort } = require("node:worker_threads"); const end = Date.now() + 120000; while (Date.now() < end) Math.sqrt(Math.random()); parentPort.postMessage("done");', { eval: true });
  }
  if (id === 'host-disk') {
    diskBytes = 0;
    try { fs.truncateSync('/var/tmp/opsdemo/opsdemo-fill', 0); } catch {}
    const fd = fs.openSync('/var/tmp/opsdemo/opsdemo-fill', 'a');
    try { for (let index = 0; index < 56; index++) { fs.writeSync(fd, Buffer.alloc(1024 * 1024)); diskBytes += 1024 * 1024; } }
    finally { fs.closeSync(fd); }
  }
  log('warn', 'scenario_injected', { scenario: id });
  if (id === 'app-config') await probe('/api/payments/charge');
  if (id === 'app-exception') await probe('/api/orders/fail');
  if (id === 'host-disk') await probe('/api/load-disk');
  if (id === 'mysql-slow') await runMysqlProbe(true);
  if (id === 'mysql-auth') await runMysqlProbe(false, true);
  if (id === 'postgres-deadlock') await triggerDeadlock();
  if (id === 'redis-oom') await runRedisPressure();
  if (id === 'pprof-goroutine-leak') await probePprof();
  return { scenario: id, active: true };
}
async function probePprof() {
  try { await fetch('http://pprof:6060/inject', { method: 'POST', signal: AbortSignal.timeout(5000) }); }
  catch (error) { log('error', 'scenario_pprof_inject_failed', { message: error.message }); }
}
async function probe(route) {
  try { await fetch(`http://127.0.0.1:8080${route}`, { method: 'POST', signal: AbortSignal.timeout(5000) }); }
  catch (error) { log('error', 'scenario_probe_failed', { route, message: error.message }); }
}
async function reset() {
  mode = 'healthy'; cpuUntil = 0; diskBytes = 0;
  cpuWorker?.terminate(); cpuWorker = undefined;
  try { fs.unlinkSync('/var/tmp/opsdemo/opsdemo-fill'); } catch {}
  fs.writeFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), level: 'info', service: 'opsdemo', event: 'scenario_reset' })}\n`);
  const mysqlDb = await mysql.createConnection({ host: process.env.MYSQL_HOST, database: process.env.MYSQL_DATABASE, user: 'root', password: process.env.MYSQL_PASSWORD, connectTimeout: 3000 });
  try { await mysqlDb.query('FLUSH STATUS'); } finally { await mysqlDb.end(); }
  const pgClient = new pg.Client({ host: process.env.PGHOST, database: process.env.PGDATABASE, user: 'ops_demo', password: process.env.PGPASSWORD, connectionTimeoutMillis: 3000 });
  try { await pgClient.connect(); await pgClient.query('SELECT pg_stat_reset()'); } finally { await pgClient.end().catch(() => {}); }
  const redis = new Redis({ host: process.env.REDIS_HOST, password: process.env.REDIS_PASSWORD, connectTimeout: 2000, maxRetriesPerRequest: 1 });
  try { await redis.flushdb(); } finally { redis.disconnect(); }
  return { mode };
}
async function runMysqlProbe(slow = false, badPassword = false) {
  const started = Date.now();
  try {
    const db = await mysql.createConnection({ host: process.env.MYSQL_HOST, database: process.env.MYSQL_DATABASE, user: process.env.MYSQL_USER, password: badPassword ? 'incorrect-password' : process.env.MYSQL_PASSWORD, connectTimeout: 2000 });
    if (slow) await db.query('SELECT SLEEP(5) AS sleep_result');
    else await db.query('SELECT 1');
    await db.end();
    if (slow) log('warn', 'database_query_slow', { database: 'mysql', query: 'SELECT SLEEP(5)', duration_ms: Date.now() - started, threshold_ms: 2000 });
  } catch (error) {
    log('error', badPassword ? 'database_auth_failed' : 'mysql_connection_or_query_failed', { database: 'mysql', user: 'ops_demo', code: error.code, message: error.message });
  }
}
async function runRedisPressure() {
  const redis = new Redis({ host: process.env.REDIS_HOST, password: process.env.REDIS_PASSWORD, connectTimeout: 2000, maxRetriesPerRequest: 1 });
  try {
    for (let index = 0; index < 80; index++) await redis.set(`opsdemo:${index}`, 'x'.repeat(512 * 1024));
    log('warn', 'redis_pressure_below_threshold');
  } catch (error) {
    log('error', 'cache_write_failed', { database: 'redis', error: error.message });
  } finally { redis.disconnect(); }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  res.setHeader('content-type', 'application/json');
  if (url.pathname.startsWith('/control/')) {
    if (!authenticated(req)) { res.statusCode = 401; return res.end(JSON.stringify({ error: 'unauthorized' })); }
    try {
      if (req.method === 'GET' && url.pathname === '/control/scenarios') return res.end(JSON.stringify({ scenarios, active: mode }));
      if (req.method === 'GET' && url.pathname === '/control/status') return res.end(JSON.stringify({ active: mode, scenarios: Object.keys(scenarios) }));
      if (req.method === 'POST' && url.pathname === '/control/reset') return res.end(JSON.stringify(await reset()));
      if (req.method === 'POST' && url.pathname.startsWith('/control/inject/')) return res.end(JSON.stringify(await inject(url.pathname.split('/').at(-1))));
      res.statusCode = 404; return res.end(JSON.stringify({ error: 'not found' }));
    } catch (error) { res.statusCode = 400; return res.end(JSON.stringify({ error: String(error.message || 'scenario failed') })); }
  }
  if (url.pathname === '/api/vendor/quote') {
    if (mode === 'http-upstream-502') {
      log('error', 'vendor_quote_failed', { route: url.pathname, status: 502, message: 'Bad Gateway from vendor upstream' });
      res.statusCode = 502;
      return res.end(JSON.stringify({ error: 'bad gateway', upstream: 'vendor' }));
    }
    return res.end(JSON.stringify({ ok: true, quote: 120 }));
  }
  if (url.pathname === '/api/checkout') {
    if (mode === 'grafana-p99-spike') log('warn', 'checkout_latency_slo_breached', { service: 'checkout', slo_ms: 1000, observed_ms: 1900 });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === '/api/infer') {
    if (mode === 'vllm-queue-pressure') {
      log('warn', 'inference_queue_waiting_high', { model: 'qwen', waiting: 24, running: 8, kv_cache_usage: 0.97, preemptions: 12 });
      res.statusCode = 503;
      return res.end(JSON.stringify({ error: 'inference queue full' }));
    }
    if (mode === 'pprof-goroutine-leak') log('error', 'inference_goroutines_growing', { service: 'infer', detail: 'goroutine count keeps climbing after each request' });
    if (mode === 'docker-container-oom') log('error', 'inference_container_oom_killed', { service: 'infer', container: 'opsdemo-api', exit_code: 137 });
    if (mode === 'k8s-pod-crashloop') log('error', 'inference_pod_crashloop_backoff', { service: 'infer', pod: 'checkout-api-7d9c8b6f5-x2k4p', restarts: 5 });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === '/api/slow-upstream') {
    if (mode === 'nginx-502') {
      log('error', 'upstream_request_timed_out', { route: url.pathname, detail: 'nginx upstream timed out after 1s' });
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === '/grafana/api/health') return res.end(JSON.stringify({ database: 'ok', version: '11.0.0' }));
  if (url.pathname === '/grafana/api/search') {
    return res.end(JSON.stringify([{ uid: 'ops-overview', title: 'Ops Overview', folderTitle: 'Ops', url: '/d/ops-overview' }]));
  }
  if (url.pathname === '/grafana/api/dashboards/uid/ops-overview') {
    return res.end(JSON.stringify({
      dashboard: {
        title: 'Ops Overview',
        templating: { list: [] },
        panels: [{
          id: 1, title: 'checkout p99 latency', type: 'timeseries', datasource: { uid: 'prom-1' },
          targets: [{ refId: 'A', expr: 'histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket{service="checkout"}[5m])) by (le))', datasource: { uid: 'prom-1' } }],
        }],
      },
    }));
  }
  if (url.pathname === '/grafana/api/ds/query') {
    const now = Date.now();
    const times = [now - 180_000, now - 120_000, now - 60_000, now];
    const values = mode === 'grafana-p99-spike' ? [1.9, 1.85, 1.88, 1.92] : [0.2, 0.21, 0.19, 0.2];
    return res.end(JSON.stringify({
      results: { A: { frames: [{ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'p99', type: 'number' }] }, data: { values: [times, values] } }] } },
    }));
  }
  if (url.pathname === '/vllm/metrics') {
    res.setHeader('content-type', 'text/plain; version=0.0.4');
    const pressure = mode === 'vllm-queue-pressure';
    return res.end([
      '# HELP vllm:num_requests_running Number of requests running',
      '# TYPE vllm:num_requests_running gauge',
      `vllm:num_requests_running{model_name="qwen"} ${pressure ? 8 : 1}`,
      '# HELP vllm:num_requests_waiting Number of requests waiting',
      '# TYPE vllm:num_requests_waiting gauge',
      `vllm:num_requests_waiting{model_name="qwen"} ${pressure ? 24 : 0}`,
      '# HELP vllm:gpu_cache_usage_perc GPU KV cache usage percentage',
      '# TYPE vllm:gpu_cache_usage_perc gauge',
      `vllm:gpu_cache_usage_perc{model_name="qwen"} ${pressure ? 0.97 : 0.12}`,
      '# HELP vllm:num_preemptions_total Number of preemptions',
      '# TYPE vllm:num_preemptions_total counter',
      `vllm:num_preemptions_total{model_name="qwen"} ${pressure ? 12 : 0}`,
    ].join('\n') + '\n');
  }
  if (url.pathname === '/k8s/api/v1/namespace') return res.end(JSON.stringify({ namespaces: [{ name: 'ops' }] }));
  if (url.pathname === '/k8s/api/v1/namespace/ops/pod') {
    return res.end(JSON.stringify({
      pods: [
        { objectMeta: { name: 'checkout-api-7d9c8b6f5-x2k4p' }, status: 'Running', restarts: mode === 'k8s-pod-crashloop' ? 5 : 0, nodeName: 'node-1', containerImages: ['checkout-api:1.4.2'], podStatus: { status: 'Running' },
          containerStatuses: [{ name: 'checkout-api', ready: false, restartCount: mode === 'k8s-pod-crashloop' ? 5 : 0,
            state: { waiting: { reason: mode === 'k8s-pod-crashloop' ? 'CrashLoopBackOff' : 'Running' } },
            lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] },
        { objectMeta: { name: 'checkout-worker-6b5f7c8d9-k9m2q' }, status: 'Running', restarts: 0, nodeName: 'node-2', containerImages: ['checkout-worker:1.4.2'], podStatus: { status: 'Running' } },
      ],
    }));
  }
  if (url.pathname === '/k8s/api/v1/namespace/ops/pod/checkout-api-7d9c8b6f5-x2k4p') {
    return res.end(JSON.stringify({
      objectMeta: { name: 'checkout-api-7d9c8b6f5-x2k4p' }, status: 'Running', nodeName: 'node-1', containerImages: ['checkout-api:1.4.2'],
      spec: { containers: [{ name: 'checkout-api', image: 'checkout-api:1.4.2' }] },
      containerStatuses: [{ name: 'checkout-api', ready: false, restartCount: mode === 'k8s-pod-crashloop' ? 5 : 0,
        state: { waiting: { reason: mode === 'k8s-pod-crashloop' ? 'CrashLoopBackOff' : 'Running' } },
        lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }],
    }));
  }
  if (url.pathname === '/k8s/api/v1/namespace/ops/pod/checkout-api-7d9c8b6f5-x2k4p/log') {
    res.setHeader('content-type', 'text/plain');
    return res.end(mode === 'k8s-pod-crashloop' ? 'starting checkout-api\nfatal: out of memory\n' : 'starting checkout-api\nready\n');
  }
  if (url.pathname === '/k8s/api/v1/namespace/ops/event') {
    return res.end(JSON.stringify({
      events: mode === 'k8s-pod-crashloop'
        ? [
            { type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container checkout-api', count: 5, lastTimestamp: new Date().toISOString(), objectMeta: { name: 'checkout-api-7d9c8b6f5-x2k4p' }, involvedObject: { name: 'checkout-api-7d9c8b6f5-x2k4p' } },
            { type: 'Normal', reason: 'Pulled', message: 'Container image already present', lastTimestamp: new Date().toISOString(), involvedObject: { name: 'checkout-api-7d9c8b6f5-x2k4p' } },
          ]
        : [{ type: 'Normal', reason: 'Pulled', message: 'Container image already present', lastTimestamp: new Date().toISOString(), involvedObject: { name: 'checkout-api-7d9c8b6f5-x2k4p' } }],
    }));
  }
  if (url.pathname === '/k8s/api/v1/namespace/ops/deployment') {
    return res.end(JSON.stringify({ deployments: [{ objectMeta: { name: 'checkout-api' }, spec: { replicas: 1 }, status: { replicas: 1, readyReplicas: mode === 'k8s-pod-crashloop' ? 0 : 1, availableReplicas: mode === 'k8s-pod-crashloop' ? 0 : 1 }, containerImages: ['checkout-api:1.4.2'] }] }));
  }
  if (url.pathname === '/k8s/api/v1/node') return res.end(JSON.stringify({ nodes: [{ objectMeta: { name: 'node-1' }, ready: true }] }));
  if (url.pathname.startsWith('/k8s/api/v1/metrics/')) return res.end(JSON.stringify({ items: [] }));
  if (url.pathname === '/health') return res.end(JSON.stringify({ ok: true, mode }));
  if (url.pathname === '/ready') return res.end(JSON.stringify({ ready: true }));
  if (url.pathname === '/log-tail') {
    try { return res.end(JSON.stringify({ tail: fs.readFileSync(logPath, 'utf8').slice(-8192) })); }
    catch { res.statusCode = 500; return res.end(JSON.stringify({ error: 'log unavailable' })); }
  }
  if (mode === 'app-config' && url.pathname.startsWith('/api/payments')) { log('error', 'request_rejected', { route: url.pathname, reason: 'PAYMENTS_SIGNING_KEY missing' }); res.statusCode = 503; return res.end(JSON.stringify({ error: 'service configuration incomplete', code: 'CONFIG_MISSING' })); }
  if (mode === 'app-exception' && url.pathname === '/api/orders/fail') { log('error', 'request_failed', { route: url.pathname, error: "TypeError: Cannot read properties of undefined (reading 'customerId')", stack: 'at createOrder (/app/app.mjs:96:25)' }); res.statusCode = 500; return res.end(JSON.stringify({ error: 'internal server error' })); }
  if (mode === 'host-cpu' && Date.now() < cpuUntil) { const until = Date.now() + 400; while (Date.now() < until) Math.sqrt(Math.random()); }
  if (mode === 'host-disk' && url.pathname === '/api/load-disk') {
    if (diskBytes < 60 * 1024 * 1024) { const bytes = Buffer.alloc(1024 * 1024); fs.appendFileSync('/var/tmp/opsdemo/opsdemo-fill', bytes); diskBytes += bytes.length; }
    return res.end(JSON.stringify({ data_mb: diskBytes / 1048576 }));
  }
  if (url.pathname === '/api/db') {
    try {
      const db = await mysql.createConnection({ host: process.env.MYSQL_HOST, database: process.env.MYSQL_DATABASE, user: process.env.MYSQL_USER, password: mode === 'mysql-auth' ? 'incorrect-password' : process.env.MYSQL_PASSWORD, connectTimeout: 2000 });
      const [rows] = await db.query(mode === 'mysql-slow' ? 'SELECT SLEEP(5) AS sleep_result' : 'SELECT COUNT(*) AS total FROM incident_records');
      await db.end(); return res.end(JSON.stringify({ rows }));
    } catch (error) { log('error', 'mysql_connection_or_query_failed', { code: error.code, message: error.message }); res.statusCode = 503; return res.end(JSON.stringify({ error: error.code || 'mysql_failed' })); }
  }
  if (url.pathname === '/api/postgres') {
    const client = new pg.Client({ host: process.env.PGHOST, database: process.env.PGDATABASE, user: process.env.PGUSER, password: process.env.PGPASSWORD, connectionTimeoutMillis: 2000 });
    try { await client.connect(); await client.query('SELECT COUNT(*) FROM incident_records'); await client.end(); return res.end(JSON.stringify({ ok: true })); }
    catch (error) { await client.end().catch(() => {}); log('error', 'postgres_query_failed', { code: error.code, message: error.message }); res.statusCode = 503; return res.end(JSON.stringify({ error: error.code || 'postgres_failed' })); }
  }
  if (url.pathname === '/api/redis') {
    const redis = new Redis({ host: process.env.REDIS_HOST, password: process.env.REDIS_PASSWORD, connectTimeout: 2000, maxRetriesPerRequest: 1 });
    try { if (mode === 'redis-oom') { for (let index = 0; index < 80; index++) await redis.set(`opsdemo:${index}`, 'x'.repeat(512 * 1024)); } else await redis.set('opsdemo:health', 'ok', 'EX', 10); await redis.quit(); return res.end(JSON.stringify({ ok: true })); }
    catch (error) { redis.disconnect(); log('error', 'redis_command_failed', { code: error.code, message: error.message }); res.statusCode = 503; return res.end(JSON.stringify({ error: error.message })); }
  }
  if (url.pathname === '/api/failures') return res.end(JSON.stringify({ mode, enabled: mode !== 'healthy', scenarios: Object.keys(scenarios) }));
  res.end(JSON.stringify({ service: 'opsdemo', ok: true, mode }));
});
server.listen(8080, '0.0.0.0', () => log('info', 'service_started', { port: 8080 }));

// Docker Engine API mock（127.0.0.1:18081）：覆盖 docker 资源的 tcp 传输。
const dockerId = 'a'.repeat(64);
let dockerLog = '';
function dockerJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}
function dockerLogFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}
const dockerServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://docker');
  if (url.pathname === '/version') return dockerJson(res, { Version: '27.1.2', ApiVersion: '1.46', Os: 'linux', Arch: 'amd64' });
  if (url.pathname === '/containers/json') {
    return dockerJson(res, [{ Id: dockerId, Names: ['/opsdemo-api'], Image: 'opsdemo-api:1', State: mode === 'docker-container-oom' ? 'restarting' : 'running', Status: mode === 'docker-container-oom' ? 'Restarting (137) 5 seconds ago' : 'Up 1 hour', Created: 1700000000, Ports: [], Labels: { 'com.docker.compose.project': 'opsdemo', 'com.docker.compose.service': 'api' } }]);
  }
  if (url.pathname === '/images/json') return dockerJson(res, [{ Id: `sha256:${'b'.repeat(64)}`, RepoTags: ['opsdemo-api:1'], Size: 123456, Created: 1700000000 }]);
  if (url.pathname === '/events') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(''); return; }
  const match = /^\/containers\/([^/]+)\/(json|logs|stats|top)$/.exec(url.pathname);
  if (match) {
    const ref = decodeURIComponent(match[1]);
    if (ref !== 'opsdemo-api' && ref !== dockerId) return dockerJson(res, { message: 'No such container' }, 404);
    const sub = match[2];
    if (sub === 'json') {
      const oom = mode === 'docker-container-oom';
      return dockerJson(res, {
        Id: dockerId, Name: '/opsdemo-api', RestartCount: oom ? 4 : 0, Created: '2024-01-01T00:00:00Z',
        Config: { Image: 'opsdemo-api:1', Tty: false, Env: [], Cmd: ['node', 'server.js'], Labels: { 'com.docker.compose.project': 'opsdemo', 'com.docker.compose.service': 'api' } },
        State: { Status: oom ? 'restarting' : 'running', Running: !oom, Restarting: oom, OOMKilled: oom, ExitCode: oom ? 137 : 0, StartedAt: '2024-01-01T00:00:00Z' },
        HostConfig: { Memory: 268435456, RestartPolicy: { Name: 'always' } },
      });
    }
    if (sub === 'logs') {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
      const line = mode === 'docker-container-oom'
        ? '2026-01-01T00:00:00Z Out of memory: Killed process 1 (node) total-vm:512MB\n'
        : '2026-01-01T00:00:00Z server listening on 8080\n';
      res.end(dockerLogFrame(line));
      return;
    }
    if (sub === 'stats') return dockerJson(res, { cpu_stats: { cpu_usage: { total_usage: 200000000 }, system_cpu_usage: 2000000000, online_cpus: 2 }, precpu_stats: { cpu_usage: { total_usage: 100000000 }, system_cpu_usage: 1000000000 }, memory_stats: { usage: 268435456, limit: 268435456 }, pids_stats: { current: 12 } });
    if (sub === 'top') return dockerJson(res, { Titles: ['UID', 'PID', 'CMD'], Processes: [['root', '1', 'node server.js']] });
  }
  dockerJson(res, { message: 'page not found' }, 404);
});
dockerServer.listen(8081, '0.0.0.0', () => log('info', 'docker_mock_started', { port: 8081 }));
