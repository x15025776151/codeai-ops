import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { architectureOverview, cbmStatus, configureCbmDataDir, findCbmProject, parseCbmJson, resolveCbmCommand, sanitizeCbmResult, searchSymbols, startCbmIndex, traceFunction } from './codebaseMemory.js';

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
