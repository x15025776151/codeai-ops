import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { TestEnvironmentService, type ComposeRunner } from './testEnvironment.js';
import type { Project, Run } from '../shared/contracts.js';
import type { SecretStore } from './connectors.js';

let temp: string;
const secretValues = new Map<string, string>();
const secretStore: SecretStore = { get: async id => { const value = secretValues.get(id); if (!value) throw Error('missing secret'); return value; }, set: async (id, value) => { secretValues.set(id, value); }, delete: async id => { secretValues.delete(id); } };
const projects = new Map<string, Project>();
let composeCalls: string[][];
let controlCalls: string[];
let publicKey: string;
let service: TestEnvironmentService;

before(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), 'ops-lab-test-'));
  const source = path.resolve(process.cwd(), 'test-environment/seed-project');
  const fixture = JSON.parse(await (await import('node:fs/promises')).readFile(path.resolve(process.cwd(), 'test-environment/app/scenarios.json'), 'utf8')) as Record<string, { symptoms: string[]; evidence: string[] }>;
  assert.equal(Object.keys(fixture).length, 15);
  const compose: ComposeRunner = async args => {
    composeCalls.push(args);
    if (args[0] === 'exec' && args.includes('cat')) return publicKey;
    return args[0] === 'ps' ? 'app ssh mysql postgres redis' : '';
  };
  service = new TestEnvironmentService(temp, secretStore, projects, {
    compose,
    exec: async (_file, args) => {
      if (args[0] === 'rev-parse') return { stdout: `${temp}/seed-project\n`, stderr: '' };
      if (args.includes('ssh-keygen')) return { stdout: '256 SHA256:fixture (ED25519)\n', stderr: '' };
      if (args.includes('cat')) return { stdout: publicKey, stderr: '' };
      return { stdout: '', stderr: '' };
    },
  });
  await mkdir(source, { recursive: true });
});

before(() => {
  composeCalls = [];
  controlCalls = [];
  publicKey = 'ssh-ed25519 YWJjZGVmZ2hpamtsbW5vcA== fixture';
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/health') return new Response(JSON.stringify({ ok: true }), { status: 200 });
    controlCalls.push(`${url.pathname}:${url.search}`);
    return new Response(JSON.stringify({ active: url.pathname.split('/').at(-1) }), { status: 200 });
  };
});

after(async () => { await rm(temp, { recursive: true, force: true }); });

test('start provisions a dedicated project, resources and redacted credential references', async () => {
  const status = await service.start();
  assert.equal(status.running, true);
  assert.equal(status.resources.length, 11);
  assert.equal(projects.get(status.projectId!)?.name, 'Ops Desk Fault Lab');
  assert.ok(secretValues.has('test-environment:control'));
  assert.ok(!JSON.stringify([...projects.values()]).includes(secretValues.get('test-environment:db')!));
  const restoredProject = JSON.parse(await readFile(path.join(temp, 'environment.json'), 'utf8')) as Project;
  assert.equal(restoredProject.id, status.projectId);
});

test('only allowlisted scenarios can be activated and reset', async () => {
  await assert.rejects(service.inject('rm-everything'));
  await service.inject('app-config');
  assert.ok(controlCalls.some(call => call.includes('/control/inject/app-config')));
  await service.resetScenario();
  assert.ok(controlCalls.some(call => call === '/control/reset:'));
});

test('evaluation requires root-cause cues and every expected source operation', async () => {
  const project = [...projects.values()][0];
  const scenario = (await service.listScenarios()).find(item => item.id === 'postgres-deadlock')!;
  const run = {
    id: 'run', projectId: project.id, symptom: scenario.symptoms[0], engine: 'codeai', scenarioId: scenario.id,
    createdAt: new Date().toISOString(), status: 'completed', events: [
      { type: 'evidence', seq: 1, at: new Date().toISOString(), evidence: { id: 'e1', at: new Date().toISOString(), operation: 'log_tail', resourceId: project.resources.find(r => r.kind === 'ssh')!.id, excerpt: 'deadlock 40P01' } },
      { type: 'evidence', seq: 2, at: new Date().toISOString(), evidence: { id: 'e2', at: new Date().toISOString(), operation: 'database_status', resourceId: project.resources.find(r => r.kind === 'postgresql')!.id, excerpt: 'deadlocks: 1' } },
      { type: 'report', seq: 3, at: new Date().toISOString(), report: { findings: [{ cause: 'PostgreSQL deadlock with SQLSTATE 40P01 caused by transactions locking rows in opposite order', confidence: 'high', evidenceIds: [] }], gaps: [], nextSteps: [], changeDrafts: [] } },
    ],
  } as Run;
  const passed = await service.evaluate(run);
  assert.equal(passed.rootCauseMatched, true);
  assert.equal(passed.evidenceMatched, true);
  assert.equal(passed.passed, true);
  assert.equal(passed.score, 100);
  assert.deepEqual(passed.distractorHits, []);
  run.events.pop();
  run.events.pop();
  assert.equal((await service.evaluate(run)).passed, false);
});

test('ordinary stop preserves credentials and volumes while removal deletes credentials', async () => {
  await service.stop(false);
  assert.ok(secretValues.has('test-environment:db'));
  const volumesBeforeRestart = composeCalls.some(args => args.includes('-v'));
  assert.equal(volumesBeforeRestart, false);
  await service.start();
  assert.equal(projects.size, 1);
  await service.stop(true);
  assert.equal(secretValues.has('test-environment:db'), false);
  assert.equal(projects.size, 0);
});

test('every resource kind is covered by a lab scenario or explicitly listed as uncovered', async () => {
  const raw = JSON.parse(await readFile(path.resolve(process.cwd(), 'test-environment/app/scenarios.json'), 'utf8')) as Record<string, { evidence: string[] }>;
  const covered = new Set(Object.values(raw).flatMap(item => item.evidence.map(requirement => requirement.split(':')[0])).filter(source => source !== 'repo'));
  const { RESOURCE_KINDS } = await import('./resourceKinds/index.js');
  const uncovered = Object.keys(RESOURCE_KINDS).filter(kind => !covered.has(kind)).sort();
  assert.deepEqual(uncovered, ['kafka', 'prometheus', 'skywalking'], '新增资源类型必须补场景或显式登记在未覆盖清单');
});
