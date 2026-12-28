import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { architectureOverview, cbmStatus, compactArchitecture, configureCbmDataDir, describeCbmFailure, findCbmProject, formatTraceSummary, parseCbmJson, resolveCbmCommand, sanitizeCbmResult, searchSymbols, startCbmIndex, traceFunction } from './codebaseMemory.js';

test('parseCbmJson handles raw JSON, MCP envelopes and log noise', () => {
  assert.deepEqual(parseCbmJson('{"projects":[]}'), { projects: [] });
  assert.deepEqual(parseCbmJson('{"content":[{"type":"text","text":"{\\"callers\\":[\\"a\\"]}"}]}'), { callers: ['a'] });
  assert.deepEqual(parseCbmJson('log line\n{"ok":true}\n'), { ok: true });
  assert.throws(() => parseCbmJson('not json'), /无法解析/);
});

test('findCbmProject matches normalized repository roots', () => {
  const projects = [{ name: 'p', root_path: '/tmp/repo/', nodes: 3, edges: 4 }];
  assert.equal(findCbmProject(projects, '/tmp/repo')?.name, 'p');
  assert.equal(findCbmProject(projects, '/tmp/other'), undefined);
});

test('sanitizeCbmResult drops entries outside readable source scope', () => {
  const cleaned = sanitizeCbmResult({
    results: [
      { name: 'pay', file_path: 'src/pay.ts' },
      { name: 'env', file_path: '.env' },
      { name: 'dep', file_path: 'node_modules/pkg/a.js' },
      { name: 'vendor', file_path: 'vendor/lib.go' },
      { name: 'abs', file_path: '/etc/passwd' },
    ],
    entry_points: { cols: ['qn', 'file'], rows: [['p.main', 'src/main.ts'], ['p.env', '.env'], ['p.dep', 'node_modules/a.js']] },
    groups: [{ file: 'src/ok.ts', rows: [] }, { file: 'vendor/x.js', rows: [] }],
  }) as { results?: Array<{ name: string }>; entry_points?: { rows: unknown[][] }; groups?: Array<{ file: string }> };
  assert.deepEqual(cleaned.results?.map(item => item.name), ['pay']);
  assert.deepEqual(cleaned.entry_points?.rows, [['p.main', 'src/main.ts']]);
  assert.deepEqual(cleaned.groups?.map(item => item.file), ['src/ok.ts']);
});

test('compactArchitecture strips project qn prefixes and caps large tables', () => {
  const hotspots = Array.from({ length: 30 }, (_, index) => [`proj-a.server.src.n${index}`, index]);
  const entryPoints = Array.from({ length: 40 }, (_, index) => [`proj-a.client.m${index}`, `client/src/f${index}.ts`]);
  const fileTree = Array.from({ length: 500 }, (_, index) => [`a/b/c/d/f${index}.ts`, 'file', 0]);
  const compacted = compactArchitecture({
    project: 'proj-a',
    aspects_hint: 'Summary view',
    hotspots: { cols: ['qn', 'fan_in'], rows: hotspots },
    entry_points: { cols: ['qn', 'file'], rows: entryPoints },
    file_tree: { cols: ['path', 'type', 'children'], rows: fileTree },
  }) as {
    aspects_hint?: string;
    hotspots?: { rows: unknown[][] };
    entry_points?: { rows: unknown[][] };
    file_tree?: { rows: unknown[][] };
    truncated_note?: string;
  };
  assert.equal(compacted.aspects_hint, undefined);
  assert.equal(compacted.hotspots?.rows.length, 20);
  assert.equal(compacted.hotspots?.rows[0][0], 'server.src.n0');
  assert.equal(compacted.hotspots?.rows[0][1], 0);
  assert.equal(compacted.entry_points?.rows.length, 30);
  assert.equal(compacted.entry_points?.rows[0][0], 'client.m0');
  assert.equal(compacted.file_tree?.rows.length, 0);
  assert.match(compacted.truncated_note ?? '', /hotspots<=20/);
});

test('formatTraceSummary groups callees by module and caps symbol count', () => {
  const groups = Array.from({ length: 80 }, (_, index) => ({
    qn_prefix: `proj-a.server.src.mod${String(index).padStart(2, '0')}`,
    rows: [[`sym${index}`, 1]],
  }));
  const summary = JSON.parse(formatTraceSummary({
    function: 'handler', direction: 'outbound', callees_total: 80,
    callees: { cols: ['name', 'hop'], groups },
  }, 'proj-a.')) as { callees: Array<{ module: string; symbols: string[] }>; callees_total: number; omitted: number; note: string; next: string };
  const symbols = summary.callees.flatMap(group => group.symbols);
  assert.equal(symbols.length, 60);
  assert.equal(summary.callees[0].module, 'server.src.mod00');
  assert.equal(summary.callees_total, 80);
  assert.equal(summary.omitted, 20);
  assert.match(summary.note, /narrow direction or depth/);
  assert.match(summary.next, /repo_symbols/);
});

test('architectureOverview passes aspect and path flags and rejects unsafe paths', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-arch-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-arch-data-'));
  const bin = path.join(root, 'codebase-memory-mcp');
  const previous = { CBM_PATH: process.env.CBM_PATH, FAKE_ROOT: process.env.FAKE_ROOT };
  try {
    await writeFile(bin, [
      '#!/bin/sh',
      'for a in "$@"; do',
      '  case "$a" in',
      '    list_projects) printf \'{"projects":[{"name":"proj-a","root_path":"%s"}]}\\n\' "$FAKE_ROOT"; exit 0 ;;',
      '    get_architecture) printf \'{"project":"proj-a","args":"%s"}\\n\' "$*"; exit 0 ;;',
      '  esac',
      'done',
    ].join('\n'));
    await chmod(bin, 0o755);
    process.env.CBM_PATH = bin;
    process.env.FAKE_ROOT = root;
    configureCbmDataDir(() => dataDir);
    const signal = new AbortController().signal;
    const scoped = JSON.parse(await architectureOverview(root, signal, { aspect: 'hotspots', path: 'server/src' })) as { args: string };
    assert.match(scoped.args, /--aspects=hotspots/);
    assert.match(scoped.args, /--path=server\/src/);
    const overview = JSON.parse(await architectureOverview(root, signal)) as { args: string };
    assert.doesNotMatch(overview.args, /--aspects|--path/);
    await assert.rejects(architectureOverview(root, signal, { path: '../secret' }), /相对目录前缀/);
  } finally {
    configureCbmDataDir(() => path.join(os.homedir(), '.codeai-ops'));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('CBM integration calls fake CLI and filters results', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-data-'));
  const bin = path.join(root, 'codebase-memory-mcp');
  const previous = { CBM_PATH: process.env.CBM_PATH, FAKE_ROOT: process.env.FAKE_ROOT, PATH: process.env.PATH };
  try {
    await writeFile(bin, [
      '#!/bin/sh',
      'tool=""',
      'for a in "$@"; do case "$a" in list_projects|index_repository|search_graph|trace_path|get_architecture) tool="$a" ;; esac; done',
      'case "$tool" in',
      '  list_projects) printf \'{"projects":[{"name":"proj-a","root_path":"%s","nodes":12,"edges":30}]}\\n\' "$FAKE_ROOT" ;;',
      '  index_repository) printf \'{"project":"proj-a","status":"indexed"}\\n\' ;;',
      '  search_graph) printf \'{"cols":["name","label","lines","in","out"],"groups":[{"qn_prefix":"proj-a.src","file":"src/pay.ts","rows":[["pay","Function","1-3",1,2]]},{"qn_prefix":"proj-a.src","file":".env","rows":[["secret","Function","1-1",0,0]]}]}\\n\' ;;',
      '  trace_path) printf \'{"function":"pay","callers":{"cols":["name","hop"],"rows":[["handler",1]]}}\\n\' ;;',
      '  get_architecture) printf \'{"entry_points":{"cols":["qn","file"],"rows":[["proj-a.src.main","src/main.ts"],["proj-a.vendor.x","vendor/x.js"]]}}\\n\' ;;',
      'esac',
    ].join('\n'));
    await chmod(bin, 0o755);
    process.env.CBM_PATH = bin;
    process.env.FAKE_ROOT = root;
    configureCbmDataDir(() => dataDir);
    const signal = new AbortController().signal;

    assert.equal((await resolveCbmCommand()).source, 'env');
    const status = await cbmStatus(root);
    assert.equal(status.available, true);
    assert.equal(status.indexed, true);
    assert.equal(status.nodeCount, 12);
    assert.equal(status.edgeCount, 30);

    const symbols = await searchSymbols(root, 'pay', signal);
    assert.match(symbols, /src\/pay\.ts/);
    assert.doesNotMatch(symbols, /\.env/);
    await assert.rejects(searchSymbols(root, 'pay\nother', signal), /单行/);

    assert.match(await traceFunction(root, 'pay', { direction: 'inbound', depth: 9 }, signal), /handler/);
    const architecture = await architectureOverview(root, signal);
    assert.match(architecture, /src\/main\.ts/);
    assert.doesNotMatch(architecture, /vendor/);

    const started = await startCbmIndex(root);
    assert.equal(started.task?.state, 'running');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal((await cbmStatus(root)).task?.state, 'success');

    process.env.FAKE_ROOT = path.join(root, 'unindexed');
    await assert.rejects(searchSymbols(root, 'pay', signal), /尚未建立 Codebase Memory 索引/);
  } finally {
    configureCbmDataDir(() => path.join(os.homedir(), '.codeai-ops'));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('CBM keeps index and runtime dirs under the configured data directory', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-dir-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-dir-data-'));
  const nextDataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-dir-next-'));
  const bin = path.join(root, 'codebase-memory-mcp');
  const logFile = path.join(root, 'env.log');
  const previous = { CBM_PATH: process.env.CBM_PATH, FAKE_ENV_LOG: process.env.FAKE_ENV_LOG };
  try {
    await writeFile(bin, [
      '#!/bin/sh',
      'printf \'%s\\n%s\\n\' "$CBM_CACHE_DIR" "$CBM_RUNTIME_DIR" >> "$FAKE_ENV_LOG"',
      'printf \'{"projects":[]}\\n\'',
    ].join('\n'));
    await chmod(bin, 0o755);
    process.env.CBM_PATH = bin;
    process.env.FAKE_ENV_LOG = logFile;
    configureCbmDataDir(() => dataDir);

    await cbmStatus(root);
    const cacheDir = path.join(dataDir, 'codebase-memory');
    const runtimeDir = path.join(cacheDir, 'runtime');
    assert.deepEqual((await readFile(logFile, 'utf8')).trim().split('\n'), [cacheDir, runtimeDir]);
    assert.equal((await stat(cacheDir)).isDirectory(), true);
    assert.equal((await stat(runtimeDir)).isDirectory(), true);

    configureCbmDataDir(() => nextDataDir);
    await cbmStatus(root);
    const lines = (await readFile(logFile, 'utf8')).trim().split('\n');
    assert.deepEqual(lines.slice(-2), [path.join(nextDataDir, 'codebase-memory'), path.join(nextDataDir, 'codebase-memory', 'runtime')]);
  } finally {
    configureCbmDataDir(() => path.join(os.homedir(), '.codeai-ops'));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    await rm(nextDataDir, { recursive: true, force: true });
  }
});

test('CBM resolves a bundled binary when present', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-bundled-'));
  const previous = { CBM_PATH: process.env.CBM_PATH, CBM_BUNDLED_DIR: process.env.CBM_BUNDLED_DIR, PATH: process.env.PATH };
  try {
    const bin = path.join(dir, 'codebase-memory-mcp');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o755);
    delete process.env.CBM_PATH;
    process.env.CBM_BUNDLED_DIR = dir;
    process.env.PATH = '';
    const command = await resolveCbmCommand();
    assert.equal(command.source, 'bundled');
    assert.equal(command.command, bin);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('CBM reports unavailable when no binary is found', { skip: process.platform === 'win32' }, async () => {
  const previous = { CBM_PATH: process.env.CBM_PATH, CBM_BUNDLED_DIR: process.env.CBM_BUNDLED_DIR, PATH: process.env.PATH };
  const empty = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-empty-'));
  try {
    delete process.env.CBM_PATH;
    process.env.CBM_BUNDLED_DIR = empty;
    process.env.PATH = empty;
    const status = await cbmStatus(empty);
    assert.equal(status.available, false);
    assert.match(status.message ?? '', /未找到 codebase-memory-mcp/);
    await assert.rejects(searchSymbols(empty, 'pay', new AbortController().signal), /未找到 codebase-memory-mcp/);
  } finally {
    if (previous.CBM_PATH === undefined) delete process.env.CBM_PATH; else process.env.CBM_PATH = previous.CBM_PATH;
    if (previous.CBM_BUNDLED_DIR === undefined) delete process.env.CBM_BUNDLED_DIR; else process.env.CBM_BUNDLED_DIR = previous.CBM_BUNDLED_DIR;
    process.env.PATH = previous.PATH;
    await rm(empty, { recursive: true, force: true });
  }
});

test('CBM repairs pre-existing cache and runtime dir modes to 0700', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-perm-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-perm-data-'));
  const bin = path.join(root, 'codebase-memory-mcp');
  const cacheDir = path.join(dataDir, 'codebase-memory');
  const runtimeDir = path.join(cacheDir, 'runtime');
  const previous = { CBM_PATH: process.env.CBM_PATH };
  try {
    await mkdir(runtimeDir, { recursive: true });
    await chmod(cacheDir, 0o775);
    await chmod(runtimeDir, 0o770);
    await writeFile(bin, '#!/bin/sh\nprintf \'{"projects":[]}\\n\'\n');
    await chmod(bin, 0o755);
    process.env.CBM_PATH = bin;
    configureCbmDataDir(() => dataDir);
    await cbmStatus(root);
    assert.equal((await stat(cacheDir)).mode & 0o7777, 0o700);
    assert.equal((await stat(runtimeDir)).mode & 0o7777, 0o700);
  } finally {
    configureCbmDataDir(() => path.join(os.homedir(), '.codeai-ops'));
    if (previous.CBM_PATH === undefined) delete process.env.CBM_PATH; else process.env.CBM_PATH = previous.CBM_PATH;
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('CBM repairs group-writable ancestor dirs and reports foreign ones', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-anc-'));
  const base = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-anc-base-'));
  const dataDir = path.join(base, 'data');
  const bin = path.join(root, 'codebase-memory-mcp');
  const previous = { CBM_PATH: process.env.CBM_PATH, getuid: process.getuid };
  try {
    await mkdir(dataDir, { recursive: true });
    await chmod(base, 0o770);
    await writeFile(bin, '#!/bin/sh\nprintf \'{"projects":[]}\\n\'\n');
    await chmod(bin, 0o755);
    process.env.CBM_PATH = bin;
    configureCbmDataDir(() => dataDir);
    await cbmStatus(root);
    const repaired = (await stat(base)).mode & 0o7777;
    assert.equal(repaired & 0o022, 0);
    assert.equal(repaired, 0o750);

    await chmod(base, 0o770);
    process.getuid = () => 999999;
    const status = await cbmStatus(root);
    assert.equal(status.available, true);
    assert.equal(status.indexed, false);
    assert.match(status.message ?? '', /上级目录权限不安全/);
    assert.match(status.message ?? '', /chmod g-w,o-w/);
  } finally {
    configureCbmDataDir(() => path.join(os.homedir(), '.codeai-ops'));
    process.getuid = previous.getuid;
    if (previous.CBM_PATH === undefined) delete process.env.CBM_PATH; else process.env.CBM_PATH = previous.CBM_PATH;
    await rm(root, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  }
});

test('CBM error detail keeps the diagnostic lines before the final settings error', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-detail-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ops-cbm-detail-data-'));
  const bin = path.join(root, 'codebase-memory-mcp');
  const previous = { CBM_PATH: process.env.CBM_PATH };
  try {
    await writeFile(bin, [
      '#!/bin/sh',
      'echo "level=info msg=daemon.starting" >&2',
      'echo "level=warn msg=daemon.private_dir_group_writable_ancestor mode=0770" >&2',
      'echo "\'./data\' is owned by admin (uid 1000), not by you or root" >&2',
      'echo "level=warn msg=daemon.private_dir_group_writable_ancestor mode=0770" >&2',
      'echo "level=warn msg=daemon.private_dir_group_writable_ancestor mode=0770" >&2',
      'echo "codebase-memory-mcp: could not load saved runtime settings" >&2',
      'exit 1',
    ].join('\n'));
    await chmod(bin, 0o755);
    process.env.CBM_PATH = bin;
    configureCbmDataDir(() => dataDir);
    const status = await cbmStatus(root);
    assert.equal(status.available, true);
    assert.equal(status.indexed, false);
    assert.match(status.message ?? '', /owned by admin/);
    assert.match(status.message ?? '', /could not load saved runtime settings/);
  } finally {
    configureCbmDataDir(() => path.join(os.homedir(), '.codeai-ops'));
    if (previous.CBM_PATH === undefined) delete process.env.CBM_PATH; else process.env.CBM_PATH = previous.CBM_PATH;
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('describeCbmFailure reports timeouts instead of a bare Command failed', () => {
  const { timedOut, detail } = describeCbmFailure({ killed: true, signal: 'SIGTERM', message: 'Command failed: /bin/cbm cli --quiet get_architecture' }, 120_000);
  assert.equal(timedOut, true);
  assert.match(detail, /超时 120s 后被终止/);
  assert.match(detail, /SIGTERM/);
  assert.doesNotMatch(detail, /Command failed/);
});

test('describeCbmFailure keeps exit code and stderr lines for ordinary failures', () => {
  const { timedOut, detail } = describeCbmFailure({ code: 1, stderr: 'boom: index locked\n', message: 'Command failed: /bin/cbm' }, 60_000);
  assert.equal(timedOut, false);
  assert.match(detail, /exit code 1/);
  assert.match(detail, /boom: index locked/);
});
