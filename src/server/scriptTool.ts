import { Worker } from 'node:worker_threads';
import { scriptInput, type ScriptInput } from '../shared/contracts.js';
import { excerpt } from './redaction.js';
import { currentRunScope, runInScope } from './runScope.js';

export const SCRIPT_DEFAULT_TIMEOUT_MS = 30_000;
export const SCRIPT_MAX_TIMEOUT_MS = 120_000;
export const SCRIPT_MAX_CALLS = 40;
export const SCRIPT_MAX_CONCURRENCY = 8;
export const SCRIPT_MAX_OUTPUT_CHARS = 20_000;

const ERROR_PREFIXES = [
  'Invalid tool input:',
  'Invalid resourceId',
  'Collection failed',
  'Invalid analyze input:',
  'Analysis failed:',
] as const;

export function describeScriptTool(): string {
  return [
    'Execute a bounded read-only async JavaScript snippet in an isolated sandbox to orchestrate multiple collect/analyze calls in ONE turn and return only a concise summary.',
    'Available globals: async collect(input), async analyze(input), collect.raw(input), analyze.raw(input), preview(value, maxChars), console.log.',
    'No bash/shell, fs, net, fetch, process, require, or import exist; every collect/analyze call passes through the exact same read-only guards and registers real evidenceIds.',
    'Use this tool when you need >3 related calls, chained discovery (e.g. repo_files -> Promise.all(repo_read) -> filter), or large-output filtering before returning a compact result; for 1-3 direct calls, invoke collect directly.',
    'collect(input) resolves to the parsed JSON object (with .id and .excerpt) or plain text, and throws ToolError on failure (use .raw(input) for { ok, value, text, error }).',
    `Limits: max ${SCRIPT_MAX_CALLS} calls (up to ${SCRIPT_MAX_CONCURRENCY} concurrent via Promise.all), default timeout ${SCRIPT_DEFAULT_TIMEOUT_MS}ms (max ${SCRIPT_MAX_TIMEOUT_MS}ms), output capped at ${SCRIPT_MAX_OUTPUT_CHARS} chars.`,
  ].join(' ');
}

/** 独立 Worker 源码（内联字符串以兼容 tsx / dist / Docker / Node SEA 单文件二进制）。 */
const WORKER_SOURCE = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

const pending = new Map();
let seq = 0;

parentPort.on('message', msg => {
  if (!msg || msg.type !== 'reply') return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  entry(msg.payload);
});

const invokeHost = (tool, inputJson) => new Promise(resolve => {
  const id = ++seq;
  pending.set(id, resolve);
  parentPort.postMessage({ type: 'call', id, tool, inputJson });
});

const PRELUDE = '(' + (() => {
  'use strict';
  const G = globalThis;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const logs = [];
  const MAX_LOGS = 200;
  const fmt = v => {
    if (typeof v === 'string') return v;
    try {
      const s = stringify(v);
      return s === undefined ? String(v) : s;
    } catch {
      return String(v);
    }
  };
  const log = prefix => (...args) => {
    if (logs.length < MAX_LOGS) logs.push(prefix + args.map(fmt).join(' '));
  };
  G.console = { log: log(''), info: log(''), debug: log(''), warn: log('[warn] '), error: log('[error] ') };
  G.preview = (v, n) => {
    const max = typeof n === 'number' && n > 0 ? Math.floor(n) : 2000;
    const s = typeof v === 'string' ? v : fmt(v);
    return s.length <= max ? s : s.slice(0, max) + '\n…[' + (s.length - max) + ' more chars]';
  };
  const makeBridge = (hostFn, toolName) => {
    const callRaw = async input => {
      const rawJson = await hostFn(toolName, stringify(input === undefined ? {} : input) || '{}');
      return parse(rawJson);
    };
    const fn = async input => {
      const r = await callRaw(input);
      if (r.ok) return r.value;
      const err = new Error(r.error || 'Tool call failed');
      err.name = 'ToolError';
      throw err;
    };
    fn.raw = callRaw;
    return fn;
  };
  return {
    install(hostFn) {
      G.collect = makeBridge(hostFn, 'collect');
      G.analyze = makeBridge(hostFn, 'analyze');
    },
    formatResult(value) {
      return value === undefined ? '' : fmt(value);
    },
    takeLogs() {
      const out = logs.slice();
      logs.length = 0;
      return out;
    },
  };
}).toString() + ')()';

const api = vm.runInContext(PRELUDE, context, { timeout: 1000 });
api.install(invokeHost);

(async () => {
  try {
    const wrapped = '(async () => {\n' + workerData.code + '\n})()';
    const value = await vm.runInContext(wrapped, context);
    parentPort.postMessage({
      type: 'done',
      ok: true,
      resultText: api.formatResult(value),
      logs: api.takeLogs(),
    });
  } catch (err) {
    const message = err && typeof err === 'object' && 'message' in err
      ? (err.name ? err.name + ': ' + err.message : String(err.message))
      : String(err);
    parentPort.postMessage({
      type: 'done',
      ok: false,
      error: message,
      logs: api.takeLogs(),
    });
  }
})();
`;

function createLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active -= 1;
    const fn = queue.shift();
    if (fn) fn();
  };
  return <T>(task: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const run = () => {
      active += 1;
      task().then(resolve, reject).finally(next);
    };
    if (active < max) run();
    else queue.push(run);
  });
}

function classifyToolReply(reply: string): { ok: true; value: unknown; text: string; evidenceId?: string } | { ok: false; error: string } {
  if (ERROR_PREFIXES.some(prefix => reply.startsWith(prefix))) {
    return { ok: false, error: reply };
  }
  const trimmed = reply.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const evidenceId = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { id?: unknown }).id === 'string'
        ? (parsed as { id: string }).id
        : undefined;
      return { ok: true, value: parsed, text: reply, ...(evidenceId ? { evidenceId } : {}) };
    } catch { /* fall through to plain text */ }
  }
  return { ok: true, value: reply, text: reply };
}

export interface ReadOnlyScriptDeps {
  collect: (raw: unknown) => Promise<string>;
  analyze: (raw: unknown) => Promise<string>;
  signal: AbortSignal;
}

export interface ReadOnlyScriptOutcome {
  ok: boolean;
  output: string;
  calls: number;
  evidenceIds: string[];
}

/** 在隔离 Worker + VM 沙箱内执行受限只读批量脚本，仅允许调用宿主 collect 与 analyze。 */
export async function runReadOnlyScript(raw: unknown, deps: ReadOnlyScriptDeps): Promise<ReadOnlyScriptOutcome> {
  deps.signal.throwIfAborted();
  const parsed = scriptInput.safeParse(raw);
  if (!parsed.success) {
    const message = excerpt(parsed.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '), 1200);
    return { ok: false, output: `Invalid script input: ${message}`, calls: 0, evidenceIds: [] };
  }
  const input: Required<Pick<ScriptInput, 'code'>> & { timeoutMs: number } = {
    code: parsed.data.code,
    timeoutMs: Math.min(SCRIPT_MAX_TIMEOUT_MS, Math.max(1_000, parsed.data.timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS)),
  };
  const scope = currentRunScope();
  const limit = createLimiter(SCRIPT_MAX_CONCURRENCY);
  let calls = 0;
  const evidenceIds: string[] = [];
  const seenIds = new Set<string>();

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { code: input.code },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
  });

  return await new Promise<ReadOnlyScriptOutcome>(resolve => {
    let settled = false;
    const finish = (outcome: ReadOnlyScriptOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      deps.signal.removeEventListener('abort', onAbort);
      void worker.terminate().catch(() => undefined);
      resolve(outcome);
    };
    const buildOutput = (parts: string[]) => {
      const footer = [`calls: ${calls}`];
      if (evidenceIds.length) footer.push(`evidenceIds: ${JSON.stringify(evidenceIds)}`);
      return excerpt([...parts.filter(Boolean), footer.join(' | ')].join('\n\n'), SCRIPT_MAX_OUTPUT_CHARS);
    };
    const onAbort = () => {
      finish({ ok: false, output: buildOutput(['Script aborted']), calls, evidenceIds });
    };
    const timer = setTimeout(() => {
      finish({ ok: false, output: buildOutput([`Script timed out after ${input.timeoutMs}ms`]), calls, evidenceIds });
    }, input.timeoutMs);
    timer.unref?.();
    deps.signal.addEventListener('abort', onAbort, { once: true });

    worker.on('message', (msg: { type?: string; id?: number; tool?: string; inputJson?: string; ok?: boolean; resultText?: string; error?: string; logs?: string[] }) => {
      if (settled || !msg) return;
      if (msg.type === 'done') {
        const parts: string[] = [];
        if (msg.logs?.length) parts.push(`console:\n${msg.logs.join('\n')}`);
        if (msg.ok) parts.push(msg.resultText ? `result:\n${msg.resultText}` : 'result: undefined');
        else parts.push(`Script error: ${msg.error ?? 'unknown error'}`);
        finish({ ok: msg.ok === true, output: buildOutput(parts), calls, evidenceIds });
        return;
      }
      if (msg.type !== 'call' || typeof msg.id !== 'number') return;
      const replyId = msg.id;
      const reply = (payload: unknown) => {
        if (!settled) worker.postMessage({ type: 'reply', id: replyId, payload: JSON.stringify(payload) });
      };
      if (calls >= SCRIPT_MAX_CALLS) {
        reply({ ok: false, error: `Script call limit reached (max ${SCRIPT_MAX_CALLS} calls per script)` });
        return;
      }
      calls += 1;
      let arg: unknown;
      try { arg = msg.inputJson ? JSON.parse(msg.inputJson) : {}; }
      catch { reply({ ok: false, error: 'Invalid JSON tool input' }); return; }
      const toolName = msg.tool;
      void limit(() => runInScope(scope, async () => {
        if (deps.signal.aborted) return { ok: false as const, error: 'Aborted' };
        try {
          const text = toolName === 'analyze' ? await deps.analyze(arg) : toolName === 'collect' ? await deps.collect(arg) : `Unknown tool: ${String(toolName)}`;
          const classified = classifyToolReply(text);
          if (classified.ok && classified.evidenceId && !seenIds.has(classified.evidenceId)) {
            seenIds.add(classified.evidenceId);
            evidenceIds.push(classified.evidenceId);
          }
          return classified.ok ? { ok: true, value: classified.value, text: classified.text } : { ok: false, error: classified.error };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      })).then(reply, error => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    });

    worker.on('error', error => {
      finish({ ok: false, output: buildOutput([`Script worker error: ${error instanceof Error ? error.message : String(error)}`]), calls, evidenceIds });
    });
    worker.on('exit', code => {
      if (!settled) {
        finish({ ok: false, output: buildOutput([`Script worker exited unexpectedly (code ${code})`]), calls, evidenceIds });
      }
    });
  });
}
