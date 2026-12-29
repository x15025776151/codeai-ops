import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import type { Project, Resource, DiagnosticScenario, TestEnvironmentStatus, Evaluation, Run } from '../shared/contracts.js';
import { DEFAULT_ENVIRONMENT } from '../shared/contracts.js';
import type { SecretStore } from './connectors.js';
import { evaluateDeterministic } from './evaluation.js';

type Exec = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;
export type ComposeRunner = (args: string[], signal?: AbortSignal) => Promise<string>;
export type ContainerSecrets = { DB_PASSWORD: string; REDIS_PASSWORD: string; SSH_PASSWORD: string; CONTROL_TOKEN: string };
const FIXTURE_ROOT = path.resolve(process.cwd(), 'test-environment');
const SCENARIO_FIXTURE = path.join(FIXTURE_ROOT, 'app/scenarios.json');
const SEED_FIXTURE = path.join(FIXTURE_ROOT, 'seed-project');
const composeFile = path.join(FIXTURE_ROOT, 'compose.yaml');
const composeProject = 'codeai-ops-diagnostic-lab';
const secretIds = { DB_PASSWORD: 'test-environment:db', REDIS_PASSWORD: 'test-environment:redis', SSH_PASSWORD: 'test-environment:ssh', CONTROL_TOKEN: 'test-environment:control' } as const;
const execFileAsync = promisify(execFile);

function randomSecret() { return randomBytes(24).toString('base64url'); }
function hostFingerprint(publicKey: string) {
  const [, encoded] = publicKey.trim().split(/\s+/, 3);
  if (!encoded) throw new Error('Invalid generated SSH public key');
  return `SHA256:${createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').replace(/=+$/, '')}`;
}
async function runExec(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) {
  const { stdout, stderr } = await execFileAsync(file, args, { cwd: options.cwd, env: options.env, timeout: options.timeout, maxBuffer: options.maxBuffer, windowsHide: true });
  return { stdout, stderr };
}

type LabConfigs = {
  project: Project;
  ssh: Extract<Resource, { kind: 'ssh' }>;
  mysql: Extract<Resource, { kind: 'mysql' }>;
  postgres: Extract<Resource, { kind: 'postgresql' }>;
  redis: Extract<Resource, { kind: 'redis' }>;
  http?: Extract<Resource, { kind: 'http' }>;
  grafana?: Extract<Resource, { kind: 'grafana' }>;
  runtime?: Extract<Resource, { kind: 'runtime' }>;
  runtimePprof?: Extract<Resource, { kind: 'runtime' }>;
  docker?: Extract<Resource, { kind: 'docker' }>;
  kubernetes?: Extract<Resource, { kind: 'kubernetes' }>;
  nginx?: Extract<Resource, { kind: 'nginx' }>;
};

export class TestEnvironmentService {
  private started = false;
  private secrets?: ContainerSecrets;
  private persistedProject?: Project;
  private labProjectIds = new Set<string>();
  private configs?: LabConfigs;
  private readonly compose: ComposeRunner;
  private readonly exec: Exec;
  constructor(private readonly home: string, private readonly secretStore: SecretStore, private readonly projects: Map<string, Project>, options: { exec?: Exec; compose?: ComposeRunner } = {}) {
    this.exec = options.exec ?? runExec;
    this.compose = options.compose ?? (async (args, signal) => {
      signal?.throwIfAborted();
      const credentials = this.secrets ?? await this.getStoredSecrets();
    const result = await this.exec('docker', ['compose', '-p', composeProject, '-f', composeFile, ...args], { cwd: FIXTURE_ROOT, env: { ...process.env, ...credentials }, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
      signal?.throwIfAborted();
      return result.stdout;
    });
  }
  get projectId() { return this.configs?.project.id ?? this.persistedProject?.id; }
  isTestProject(projectId: string) { return this.labProjectIds.has(projectId); }
  snapshot() { return this.persistedProject; }
  async restore() {
    try {
      const project = JSON.parse(await readFile(path.join(this.home, 'environment.json'), 'utf8')) as Project;
      const hasCore = ['ssh', 'mysql', 'postgresql', 'redis'].every(kind => project.resources.some(resource => resource.kind === kind));
      if (project.name !== 'Ops Desk Fault Lab' || !project.id || !hasCore || !Array.isArray(project.repositories)) return;
      project.resources = project.resources.map(resource => ({ ...resource, environment: (resource as { environment?: string }).environment ?? DEFAULT_ENVIRONMENT })) as Resource[];
      this.persistedProject = project;
      this.labProjectIds.add(project.id);
      this.configs = {
        project,
        ssh: project.resources.find((resource): resource is Extract<Resource, { kind: 'ssh' }> => resource.kind === 'ssh')!,
        mysql: project.resources.find((resource): resource is Extract<Resource, { kind: 'mysql' }> => resource.kind === 'mysql')!,
        postgres: project.resources.find((resource): resource is Extract<Resource, { kind: 'postgresql' }> => resource.kind === 'postgresql')!,
        redis: project.resources.find((resource): resource is Extract<Resource, { kind: 'redis' }> => resource.kind === 'redis')!,
        http: project.resources.find((resource): resource is Extract<Resource, { kind: 'http' }> => resource.kind === 'http'),
        grafana: project.resources.find((resource): resource is Extract<Resource, { kind: 'grafana' }> => resource.kind === 'grafana'),
        runtime: project.resources.find((resource): resource is Extract<Resource, { kind: 'runtime' }> => resource.kind === 'runtime' && resource.provider === 'vllm-metrics'),
        runtimePprof: project.resources.find((resource): resource is Extract<Resource, { kind: 'runtime' }> => resource.kind === 'runtime' && resource.provider === 'go-pprof'),
        docker: project.resources.find((resource): resource is Extract<Resource, { kind: 'docker' }> => resource.kind === 'docker'),
        kubernetes: project.resources.find((resource): resource is Extract<Resource, { kind: 'kubernetes' }> => resource.kind === 'kubernetes'),
        nginx: project.resources.find((resource): resource is Extract<Resource, { kind: 'nginx' }> => resource.kind === 'nginx'),
      };
      this.projects.set(project.id, project);
      try {
        this.secrets = await this.getStoredSecrets();
        const ps = await this.compose(['ps', '--status', 'running']);
        this.started = ['app', 'ssh', 'mysql', 'postgres', 'redis'].every(name => ps.includes(name));
      } catch { this.started = false; }
    } catch { /* lab not provisioned yet */ }
  }
  async status(): Promise<TestEnvironmentStatus> { return { running: this.started, projectId: this.projectId, resources: this.configs?.project.resources.map(resource => resource.id) ?? [] }; }
  async listScenarios(): Promise<DiagnosticScenario[]> {
    const raw = JSON.parse(await readFile(SCENARIO_FIXTURE, 'utf8')) as Record<string, Omit<DiagnosticScenario, 'id'>>;
    return Object.entries(raw).map(([id, scenario]) => ({ id, ...scenario }));
  }
  async start(): Promise<TestEnvironmentStatus> {
    if (this.started) {
      await this.compose(['up', '-d', '--build']);
      return this.status();
    }
    if (this.configs && this.persistedProject) {
      this.secrets = await this.getStoredSecrets();
      await this.compose(['up', '-d', '--build']);
      await this.waitForHealthy();
      this.started = true;
      return this.status();
    }
    let secrets: ContainerSecrets;
    try {
      secrets = await this.getStoredSecrets();
    } catch {
      secrets = { DB_PASSWORD: randomSecret(), REDIS_PASSWORD: randomSecret(), SSH_PASSWORD: randomSecret(), CONTROL_TOKEN: randomSecret() };
      await Promise.all(Object.entries(secretIds).map(([key, id]) => this.secretStore.set(id, secrets[key as keyof ContainerSecrets])));
    }
    this.secrets = secrets;
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    try {
      await this.compose(['up', '-d', '--build']);
      await this.waitForHealthy();
      const seedPath = await this.prepareSeedRepository();
      const publicKey = await this.compose(['exec', '-T', 'ssh', 'cat', '/etc/ssh/ssh_host_ed25519_key.pub']);
      const ssh: Extract<Resource, { kind: 'ssh' }> = { id: randomUUID(), kind: 'ssh', name: 'opsdemo-ssh', host: '127.0.0.1', port: 22222, username: 'opsdemo', fingerprint: hostFingerprint(publicKey), logs: ['/var/log/opsdemo/app.log'], units: [], environment: DEFAULT_ENVIRONMENT };
      const mysql: Extract<Resource, { kind: 'mysql' }> = { id: randomUUID(), kind: 'mysql', name: 'opsdemo-mysql', host: 'mysql', port: 3306, username: 'ops_readonly', database: 'opsdemo', via: ssh.id, environment: DEFAULT_ENVIRONMENT };
      const postgres: Extract<Resource, { kind: 'postgresql' }> = { id: randomUUID(), kind: 'postgresql', name: 'opsdemo-postgres', host: 'postgres', port: 5432, username: 'ops_readonly', database: 'opsdemo', via: ssh.id, environment: DEFAULT_ENVIRONMENT };
      const redis: Extract<Resource, { kind: 'redis' }> = { id: randomUUID(), kind: 'redis', mode: 'standalone', name: 'opsdemo-redis', host: 'redis', port: 6379, username: 'default', via: ssh.id, environment: DEFAULT_ENVIRONMENT };
      const http: Extract<Resource, { kind: 'http' }> = {
        id: randomUUID(), kind: 'http', name: 'opsdemo-http', environment: DEFAULT_ENVIRONMENT,
        baseUrl: 'http://127.0.0.1:18080', auth: 'none', allowedMethods: ['GET', 'POST'], allowedPaths: ['/api/*'],
        docs: 'GET /api/vendor/quote — vendor quote proxy used by checkout pricing.',
      };
      const grafana: Extract<Resource, { kind: 'grafana' }> = {
        id: randomUUID(), kind: 'grafana', name: 'opsdemo-grafana', environment: DEFAULT_ENVIRONMENT,
        baseUrl: 'http://127.0.0.1:18080/grafana', auth: 'none', allowedDashboards: ['ops-overview'], allowedDatasources: ['prom-1'],
      };
      const runtime: Extract<Resource, { kind: 'runtime' }> = {
        id: randomUUID(), kind: 'runtime', name: 'opsdemo-vllm', provider: 'vllm-metrics', scheme: 'http',
        host: '127.0.0.1', port: 18080, basePath: '/vllm/metrics', auth: 'none', environment: DEFAULT_ENVIRONMENT,
      };
      const runtimePprof: Extract<Resource, { kind: 'runtime' }> = {
        id: randomUUID(), kind: 'runtime', name: 'opsdemo-pprof', provider: 'go-pprof', scheme: 'http',
        host: '127.0.0.1', port: 18083, basePath: '/debug/pprof', auth: 'none', environment: DEFAULT_ENVIRONMENT,
      };
      const docker: Extract<Resource, { kind: 'docker' }> = {
        id: randomUUID(), kind: 'docker', name: 'opsdemo-docker', transport: 'tcp', host: '127.0.0.1', port: 18081,
        scheme: 'http', containers: ['opsdemo-api'], logFiles: [], environment: DEFAULT_ENVIRONMENT,
      };
      const kubernetes: Extract<Resource, { kind: 'kubernetes' }> = {
        id: randomUUID(), kind: 'kubernetes', name: 'opsdemo-k8s', host: '127.0.0.1', port: 18080, api: 'dashboard',
        scheme: 'http', basePath: '/k8s', namespace: 'ops', workloads: ['checkout-api'], logFiles: [], environment: DEFAULT_ENVIRONMENT,
      };
      const nginx: Extract<Resource, { kind: 'nginx' }> = {
        id: randomUUID(), kind: 'nginx', name: 'opsdemo-nginx', environment: DEFAULT_ENVIRONMENT,
        host: '127.0.0.1', port: 22222, username: 'opsdemo', fingerprint: hostFingerprint(publicKey),
        stubStatusPort: 8081, stubStatusPath: '/nginx_status', logFiles: ['/var/log/nginx/error.log'], nginxBinary: 'nginx',
      };
      const project: Project = { id: randomUUID(), name: 'Ops Desk Fault Lab', repositories: [{ id: randomUUID(), name: 'seed-project', path: seedPath }], resources: [ssh, mysql, postgres, redis, http, grafana, runtime, runtimePprof, docker, kubernetes, nginx] };
      const credentials: Array<[Resource, string]> = [[ssh, secrets.SSH_PASSWORD], [mysql, 'opsdemo-readonly-test'], [postgres, 'opsdemo-readonly-test'], [redis, secrets.REDIS_PASSWORD], [kubernetes, 'opsdemo-k8s-token'], [nginx, secrets.SSH_PASSWORD]];
      await Promise.all(credentials.map(([resource, secret]) => this.secretStore.set(resource.id, secret)));
      await writeFile(path.join(this.home, 'ssh-host-public-key.txt'), publicKey, { mode: 0o600 });
      this.configs = { project, ssh, mysql, postgres, redis, http, grafana, runtime, runtimePprof, docker, kubernetes, nginx };
      this.persistedProject = project;
      this.labProjectIds.add(project.id);
      this.projects.set(project.id, project);
      await writeFile(path.join(this.home, 'environment.json'), JSON.stringify(project, null, 2), { mode: 0o600 });
      this.started = true;
      return this.status();
    } catch (error) {
      await this.compose(['down', '-v', '--remove-orphans']).catch(() => undefined);
      this.secrets = undefined;
      await Promise.all(Object.values(secretIds).map(id => this.secretStore.delete(id).catch(() => undefined)));
      throw error;
    }
  }
  async stop(removeVolumes: boolean): Promise<void> {
    await this.compose(removeVolumes ? ['down', '-v', '--remove-orphans'] : ['stop']);
    if (this.configs && removeVolumes) {
      for (const resource of this.configs.project.resources) await this.secretStore.delete(resource.id).catch(() => undefined);
      this.projects.delete(this.configs.project.id);
    }
    this.started = false;
    if (removeVolumes) {
      this.configs = undefined; this.persistedProject = undefined; this.secrets = undefined;
      await Promise.all(Object.values(secretIds).map(id => this.secretStore.delete(id).catch(() => undefined)));
      await rm(path.join(this.home, 'seed-project'), { recursive: true, force: true });
      await rm(path.join(this.home, 'environment.json'), { force: true });
    }
  }
  async scenarioStatus() { this.assertStarted(); return this.callControl('/control/status', 'GET'); }
  async inject(id: string) {
    this.assertStarted();
    const scenario = (await this.listScenarios()).find(item => item.id === id);
    if (!scenario) throw new Error('Unknown scenario');
    const result = await this.callControl(`/control/inject/${encodeURIComponent(id)}`, 'POST') as Record<string, unknown>;
    return { ...result, ...(await this.triggers(id)) };
  }
  async triggers(id: string) {
    const scenario = await this.scenarioById(id);
    return { triggers: scenario.triggers ?? [] };
  }
  async probe(route: string) {
    this.assertStarted();
    const state = await this.callControl('/control/status', 'GET') as { active?: string };
    const scenario = (await this.listScenarios()).find(item => item.id === state.active);
    if (!scenario || !(scenario.triggers ?? []).includes(route)) throw new Error('Probe route does not match the active scenario');
    const response = await fetch(`http://127.0.0.1:18080${route}`, { method: 'POST', headers: { 'x-scenario-token': this.secrets!.CONTROL_TOKEN }, signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }
  async resetScenario() { this.assertStarted(); return this.callControl('/control/reset', 'POST'); }
  async scenarioById(id: string): Promise<DiagnosticScenario> {
    const scenario = (await this.listScenarios()).find(item => item.id === id);
    if (!scenario) throw new Error('Scenario is missing from the evaluation fixture');
    return scenario;
  }
  async evaluate(run: Run): Promise<Evaluation> {
    const scenario = await this.scenarioById(run.scenarioId ?? '');
    return evaluateDeterministic(run, scenario, this.resourceIds());
  }
  private resourceIds(): Record<string, string> {
    if (!this.configs) return {};
    return {
      ssh: this.configs.ssh.id, mysql: this.configs.mysql.id, postgresql: this.configs.postgres.id, redis: this.configs.redis.id,
      ...(this.configs.http ? { http: this.configs.http.id } : {}),
      ...(this.configs.grafana ? { grafana: this.configs.grafana.id } : {}),
      ...(this.configs.runtime ? { runtime: this.configs.runtime.id } : {}),
      ...(this.configs.runtimePprof ? { pprof: this.configs.runtimePprof.id } : {}),
      ...(this.configs.docker ? { docker: this.configs.docker.id } : {}),
      ...(this.configs.kubernetes ? { kubernetes: this.configs.kubernetes.id } : {}),
      ...(this.configs.nginx ? { nginx: this.configs.nginx.id } : {}),
    };
  }
  private async waitForHealthy() {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      try {
        await this.compose(['ps', '--status', 'running']);
        const health = await fetch('http://127.0.0.1:18080/health', { signal: AbortSignal.timeout(1500) });
        if (health.ok) return;
      } catch { /* compose dependencies are still starting */ }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    throw new Error('The diagnostic lab did not become ready within 120 seconds');
  }
  private async callControl(route: string, method: 'GET' | 'POST') {
    const response = await fetch(`http://127.0.0.1:18080${route}`, { method, headers: { 'x-scenario-token': this.secrets!.CONTROL_TOKEN }, signal: AbortSignal.timeout(15_000) });
    const body = await response.json() as unknown;
    if (!response.ok) throw new Error('Scenario control request failed');
    return body;
  }
  private async prepareSeedRepository() {
    const destination = path.join(this.home, 'seed-project');
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true, mode: 0o700 });
    await cp(SEED_FIXTURE, destination, { recursive: true, filter: source => !source.endsWith('node_modules') });
    await this.exec('git', ['init'], { cwd: destination, env: process.env, timeout: 10_000, maxBuffer: 100_000 });
    await this.exec('git', ['add', '.'], { cwd: destination, env: process.env, timeout: 10_000, maxBuffer: 100_000 });
    await this.exec('git', ['-c', 'user.name=Ops Desk Lab', '-c', 'user.email=opsdesk-lab@localhost', 'commit', '-m', 'fixture baseline'], { cwd: destination, env: process.env, timeout: 10_000, maxBuffer: 100_000 });
    return destination;
  }
  private async getStoredSecrets(): Promise<ContainerSecrets> {
    const values = await Promise.all(Object.entries(secretIds).map(async ([key, id]) => [key, await this.secretStore.get(id)] as const));
    return Object.fromEntries(values) as ContainerSecrets;
  }
  private assertStarted(): void {
    if (!this.started || !this.configs || !this.secrets) throw new Error('Start the isolated test environment first');
  }
}
