#!/usr/bin/env node
/**
 * 故障测试夹具批量评测脚本（零依赖，Node 22 原生 fetch）。
 * 用法：
 *   CODEAI_OPS_TOKEN=<访问令牌> node scripts/lab-eval.mjs [--base http://127.0.0.1:38771]
 *     [--iterations 1] [--scenarios app-config,mysql-slow] [--engine codeai|claude] [--out eval-result.json]
 * 流程：读取 lab 场景 → 逐个 inject + 触发 probe → 创建 run → 轮询至结束 → 汇总 evaluation 与指标。
 * 需要服务端开启 CODEAI_OPS_ENABLE_LAB=1 且测试环境已启动。
 */
import { writeFile } from 'node:fs/promises';

const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 20 * 60 * 1000;

function usage() {
  console.log([
    'Usage: CODEAI_OPS_TOKEN=<token> node scripts/lab-eval.mjs [options]',
    '  --base <url>          Server base URL (default http://127.0.0.1:38771)',
    '  --token <token>       Access token (default env CODEAI_OPS_TOKEN)',
    '  --iterations <n>      Iterations per scenario (default 1)',
    '  --scenarios <a,b>     Comma-separated scenario ids (default all)',
    '  --engine <id>         codeai | claude (default server default engine)',
    '  --out <file>          Write JSON results to file',
    '  --help                Show this help',
  ].join('\n'));
}

function parseArgs(argv) {
  const options = { base: 'http://127.0.0.1:38771', iterations: 1, scenarios: [], out: undefined, engine: undefined, token: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => { const value = argv[++i]; if (value === undefined) throw new Error(`Missing value for ${arg}`); return value; };
    if (arg === '--help' || arg === '-h') { options.help = true; }
    else if (arg === '--base') options.base = next().replace(/\/+$/, '');
    else if (arg === '--token') options.token = next();
    else if (arg === '--iterations') options.iterations = Math.max(1, Number.parseInt(next(), 10) || 1);
    else if (arg === '--scenarios') options.scenarios = next().split(',').map(value => value.trim()).filter(Boolean);
    else if (arg === '--engine') options.engine = next();
    else if (arg === '--out') options.out = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function makeApi(base, token) {
  return async function api(path, init = {}) {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
    if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} failed (HTTP ${response.status}): ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    return body?.data ?? body;
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForRun(api, runId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await api(`/api/v1/runs/${runId}`);
    if (run.status !== 'running') return run;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

function formatRow(result) {
  const e = result.evaluation;
  const m = e?.metrics ?? {};
  return [
    result.scenarioId.slice(0, 18),
    String(result.iteration),
    result.status,
    result.error ? 'ERR' : (e ? (e.passed ? 'PASS' : 'FAIL') : '-'),
    e ? (e.rootCauseMatched ? 'Y' : 'N') : '-',
    e && e.expectedOutputMatched !== undefined ? (e.expectedOutputMatched ? 'Y' : 'N') : '-',
    e ? (e.evidenceMatched ? 'Y' : 'N') : '-',
    e?.judge?.invoked ? (e.judge.passed ? 'pass' : 'fail') : '-',
    m.toolCalls ?? '-',
    m.evidenceCount ?? '-',
    m.durationMs ?? '-',
    m.inputTokens ?? '-',
    m.outputTokens ?? '-',
  ].join(' | ');
}

function summarize(results) {
  const evaluated = results.filter(result => result.evaluation);
  const passed = evaluated.filter(result => result.evaluation.passed).length;
  const judgeInvocations = evaluated.filter(result => result.evaluation.judge?.invoked).length;
  const avg = (pick) => {
    const values = evaluated.map(pick).filter(value => typeof value === 'number' && Number.isFinite(value));
    return values.length ? Math.round(values.reduce((total, value) => total + value, 0) / values.length * 10) / 10 : undefined;
  };
  const byScenario = new Map();
  for (const result of results) {
    const entry = byScenario.get(result.scenarioId) ?? { scenarioId: result.scenarioId, runs: 0, passed: 0 };
    entry.runs += 1;
    if (result.evaluation?.passed) entry.passed += 1;
    byScenario.set(result.scenarioId, entry);
  }
  return {
    total: results.length,
    evaluated: evaluated.length,
    passed,
    passRate: evaluated.length ? Math.round(passed / evaluated.length * 1000) / 10 : 0,
    judgeInvocations,
    avgToolCalls: avg(result => result.evaluation.metrics?.toolCalls),
    avgDurationMs: avg(result => result.evaluation.metrics?.durationMs),
    avgInputTokens: avg(result => result.evaluation.metrics?.inputTokens),
    avgOutputTokens: avg(result => result.evaluation.metrics?.outputTokens),
    byScenario: [...byScenario.values()],
  };
}

const HEADER = ['scenario', 'iter', 'status', 'passed', 'rootCause', 'expectedOut', 'evidence', 'judge', 'toolCalls', 'evidenceCount', 'durationMs', 'inputTokens', 'outputTokens'].join(' | ');

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { usage(); return; }
  const token = options.token ?? process.env.CODEAI_OPS_TOKEN;
  if (!token) throw new Error('Missing access token: pass --token or set CODEAI_OPS_TOKEN');
  const api = makeApi(options.base, token);

  const status = await api('/api/v1/test-environment/status');
  if (!status.running) throw new Error('The isolated test environment is not running. Start it via POST /api/v1/test-environment/start first.');
  if (!status.projectId) throw new Error('Test environment projectId is missing. Start the test environment first.');
  const allScenarios = await api('/api/v1/test-environment/scenarios');
  const selected = options.scenarios.length
    ? allScenarios.filter(scenario => options.scenarios.includes(scenario.id))
    : allScenarios;
  if (!selected.length) throw new Error(`No scenarios matched: ${options.scenarios.join(',') || '(all)'}`);
  const unknown = options.scenarios.filter(id => !allScenarios.some(scenario => scenario.id === id));
  if (unknown.length) throw new Error(`Unknown scenario ids: ${unknown.join(', ')}`);

  const results = [];
  for (const scenario of selected) {
    for (let iteration = 1; iteration <= options.iterations; iteration++) {
      const result = { scenarioId: scenario.id, iteration, status: 'unknown' };
      try {
        const injected = await api(`/api/v1/test-environment/inject/${encodeURIComponent(scenario.id)}`, { method: 'POST' });
        for (const route of injected.triggers ?? []) {
          await api(`/api/v1/test-environment/probe/${encodeURIComponent(route)}`, { method: 'POST' });
        }
        const created = await api('/api/v1/runs', {
          method: 'POST',
          body: JSON.stringify({
            projectId: status.projectId, symptom: scenario.description, modelConsent: true, mode: 'incident',
            scenarioId: scenario.id, ...(options.engine ? { engine: options.engine } : {}),
          }),
        });
        result.runId = created.id;
        const finished = await waitForRun(api, created.id, POLL_TIMEOUT_MS);
        result.status = finished.status;
        result.evaluation = finished.evaluation;
      } catch (error) {
        result.status = 'error';
        result.error = error instanceof Error ? error.message : String(error);
      }
      results.push(result);
      process.stdout.write(`${formatRow(result)}${result.error ? ` | ${result.error}` : ''}\n`);
    }
  }

  const summary = summarize(results);
  console.log('');
  console.log(HEADER);
  for (const result of results) console.log(formatRow(result));
  console.log('');
  console.log(`passed ${summary.passed}/${summary.evaluated} (${summary.passRate}%) | judge invoked ${summary.judgeInvocations} | avg toolCalls ${summary.avgToolCalls ?? '-'} | avg durationMs ${summary.avgDurationMs ?? '-'} | avg tokens in/out ${summary.avgInputTokens ?? '-'}/${summary.avgOutputTokens ?? '-'}`);
  for (const entry of summary.byScenario) console.log(`  ${entry.scenarioId}: ${entry.passed}/${entry.runs}`);
  if (options.out) {
    const payload = { generatedAt: new Date().toISOString(), base: options.base, engine: options.engine ?? null, iterations: options.iterations, results, summary };
    await writeFile(options.out, JSON.stringify(payload, null, 2));
    console.log(`\nResults written to ${options.out}`);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
