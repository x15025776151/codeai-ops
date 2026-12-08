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
  return { scenario: id, active: true };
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
