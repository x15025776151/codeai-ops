import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resourceDuplicateInput, resourceInput, runInput, projectEnvironmentNames } from '../shared/contracts.js';
import type { Project, Resource } from '../shared/contracts.js';
import type { SecretStore, validateResource } from './connectors.js';
import { checkProjectResources, checkSavedResource, duplicateResource, saveResource, validateCandidateResource } from './resourceService.js';

function fixture() {
  const ssh: Resource = { id: 'ssh', kind: 'ssh', name: 'host', host: 'old-host', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' };
  const database: Resource = { id: 'db', kind: 'mysql', name: 'orders', host: 'mysql', port: 3306, username: 'reader', database: 'orders', via: ssh.id, environment: 'default' };
  const project: Project = { id: 'project', name: 'test', repositories: [{ id: 'repo', name: 'repo', path: '/repo' }], resources: [ssh, database] };
  const credentials = new Map([['ssh', 'old-password'], ['db', 'db-password']]);
  const secrets: SecretStore = {
    get: async id => { const value = credentials.get(id); if (!value) throw new Error('Missing credential'); return value; },
    set: async (id, value) => { credentials.set(id, value); },
    delete: async id => { credentials.delete(id); },
  };
  return { ssh, database, project, secrets, credentials };
}
const available: typeof validateResource = async () => ({ status: 'available', detail: 'connected' });

/** 复制测试专用 fixture：via 必须是合法 UUID（fixture() 的短 id 过不了 resourceInput 校验）。 */
function duplicateFixture() {
  const sshId = '11111111-1111-4111-8111-111111111111';
  const databaseId = '22222222-2222-4222-8222-222222222222';
  const dependentId = '33333333-3333-4333-8333-333333333333';
  const ssh: Resource = { id: sshId, kind: 'ssh', name: 'host', host: 'old-host', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' };
  const database: Resource = { id: databaseId, kind: 'mysql', name: 'orders', host: 'mysql', port: 3306, username: 'reader', database: 'orders', environment: 'default' };
  const dependent: Resource = { id: dependentId, kind: 'mysql', name: 'orders-via', host: 'mysql', port: 3306, username: 'reader', database: 'orders', via: sshId, environment: 'default' };
  const project: Project = { id: 'project', name: 'test', repositories: [{ id: 'repo', name: 'repo', path: '/repo' }], resources: [ssh, database, dependent] };
  const credentials = new Map([[sshId, 'old-password'], [databaseId, 'db-password'], [dependentId, 'via-password']]);
  const secrets: SecretStore = {
    get: async id => { const value = credentials.get(id); if (!value) throw new Error('Missing credential'); return value; },
    set: async (id, value) => { credentials.set(id, value); },
    delete: async id => { credentials.delete(id); },
  };
  return { ssh, database, dependent, project, secrets, credentials };
}

test('resource edit preserves identity and blank password when endpoint is unchanged', async () => {
  const { database, project, secrets, credentials } = fixture();
  let saved = false;
  await saveResource(project, { ...database, name: 'orders-v2' }, '', secrets, async () => { saved = true; }, async (_project, candidate, secret) => {
    assert.equal(candidate.name, 'orders-v2');
    assert.equal(secret, 'db-password');
    assert.equal(project.resources[1].name, 'orders');
    return { status: 'available', detail: 'connected' };
  });
  assert.equal(saved, true);
  assert.equal(project.resources[1].id, database.id);
  assert.equal(project.resources[1].name, 'orders-v2');
  assert.equal(credentials.get('db'), 'db-password');
});

test('resource edit rejects blank password when connection endpoint changes', async () => {
  const { database, project, secrets } = fixture();
  await assert.rejects(
    saveResource(project, { ...database, host: 'attacker.example' }, '', secrets, async () => assert.fail('must not persist'), available),
    /重新填写凭据/,
  );
  assert.equal('host' in project.resources[1] && project.resources[1].host, 'mysql');
});

test('SSH edit checks dependent resources using candidate host and password before commit', async () => {
  const { ssh, project, secrets, credentials } = fixture();
  const checked: string[] = [];
  await saveResource(project, { ...ssh, host: 'new-host' }, 'new-password', secrets, async () => undefined, async (candidateProject, resource, _password, candidateSecrets) => {
    checked.push(resource.id);
    assert.equal('host' in candidateProject.resources[0] && candidateProject.resources[0].host, 'new-host');
    assert.equal(await candidateSecrets.get('ssh'), 'new-password');
    assert.equal(credentials.get('ssh'), 'old-password');
    return { status: 'available', detail: 'connected' };
  });
  assert.deepEqual(checked, ['ssh', 'db']);
  assert.equal(credentials.get('ssh'), 'new-password');
});

test('failed SSH dependency check retains original configuration and credentials', async () => {
  const { ssh, project, secrets, credentials } = fixture();
  await assert.rejects(saveResource(project, { ...ssh, host: 'bad-host' }, 'new-password', secrets, async () => assert.fail('must not persist'), async (_project, resource) => {
    if (resource.kind === 'mysql') throw new Error('connection failed');
    return { status: 'available', detail: 'connected' };
  }), /orders/);
  assert.equal(project.resources[0], ssh);
  assert.equal(credentials.get('ssh'), 'old-password');
});

test('persistence failure rolls back configuration and replaced credentials', async () => {
  const { database, project, secrets, credentials } = fixture();
  await assert.rejects(saveResource(project, { ...database, host: 'new-host' }, 'new-password', secrets, async () => { throw new Error('disk unavailable'); }, available), /disk unavailable/);
  assert.equal(project.resources[1], database);
  assert.equal(credentials.get('db'), 'db-password');
});

test('failed new-resource validation leaves no resource or credential', async () => {
  const { database, project, secrets, credentials } = fixture();
  await assert.rejects(saveResource(project, { ...database, id: 'new' }, 'password', secrets, async () => assert.fail('must not persist'), async () => { throw new Error('unreachable'); }), /unreachable/);
  assert.equal(project.resources.length, 2);
  assert.equal(credentials.has('new'), false);
});

test('runtime endpoint without auth saves without a credential', async () => {
  const { project, secrets, credentials } = fixture();
  const runtime: Resource = { id: 'runtime', kind: 'runtime', name: 'go-api', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'default' };
  let validatedSecret: string | undefined;
  await saveResource(project, runtime, undefined, secrets, async () => undefined, async (_project, candidate, secret) => {
    assert.equal(candidate.kind, 'runtime');
    validatedSecret = secret;
    return { status: 'available', detail: 'connected' };
  });
  assert.equal(validatedSecret, '');
  assert.equal(project.resources.length, 3);
  assert.equal(credentials.has('runtime'), false);
});

test('authenticated runtime endpoint still requires a credential', async () => {
  const { project, secrets } = fixture();
  const runtime: Resource = { id: 'runtime', kind: 'runtime', name: 'go-api', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'basic', username: 'ops', environment: 'default' };
  await assert.rejects(saveResource(project, runtime, undefined, secrets, async () => assert.fail('must not persist'), available), /请填写连接凭据/);
  assert.equal(project.resources.length, 2);
});

test('resource cannot use an SSH jump host from another resource group', async () => {
  const { database, project, secrets } = fixture();
  await assert.rejects(saveResource(project, { ...database, id: 'cross-group', name: 'orders-prod', environment: 'prod' }, 'db-password', secrets, async () => assert.fail('must not persist'), available), /同一资源组/);
  assert.equal(project.resources.length, 2);
});

test('editing an SSH host cannot move it to another group while dependents remain', async () => {
  const { ssh, project, secrets } = fixture();
  await assert.rejects(saveResource(project, { ...ssh, environment: 'prod' }, '', secrets, async () => assert.fail('must not persist'), available), /依赖资源/);
  assert.equal(project.resources[0], ssh);
});

test('duplicate copies credentials under a new id, disabled, with -copy suffix', async () => {
  const { database, project, secrets, credentials } = duplicateFixture();
  let validatedSecret: string | undefined;
  const created = await duplicateResource(project, database, 'staging', secrets, async () => undefined, async (_project, _candidate, secret) => {
    validatedSecret = secret;
    return { status: 'available', detail: 'connected' };
  });
  assert.equal(project.resources.length, 4);
  assert.notEqual(created.id, database.id);
  assert.equal(created.name, 'orders-copy');
  assert.equal(created.environment, 'staging');
  assert.equal(created.enabled, false);
  assert.equal(validatedSecret, 'db-password');
  assert.equal(credentials.get(created.id), 'db-password');
  assert.equal(credentials.get(database.id), 'db-password');
});

test('duplicate without a credential still works for resources that do not require one', async () => {
  const { project, secrets, credentials } = fixture();
  const docker: Resource = { id: 'docker', kind: 'docker', name: 'engine', containers: [], logFiles: [], transport: 'socket', socketPath: '/var/run/docker.sock', environment: 'default' };
  project.resources.push(docker);
  const created = await duplicateResource(project, docker, 'default', secrets, async () => undefined, available);
  assert.equal(created.kind, 'docker');
  assert.equal(created.enabled, false);
  assert.equal(credentials.has(created.id), false);
});

test('duplicate into a group without the SSH jump host is rejected', async () => {
  const { dependent, project, secrets, credentials } = duplicateFixture();
  await assert.rejects(duplicateResource(project, dependent, 'prod', secrets, async () => assert.fail('must not persist'), available), /同一资源组/);
  assert.equal(project.resources.length, 3);
  assert.equal(credentials.size, 3);
});

test('duplicate keeps the source resource untouched when validation fails', async () => {
  const { database, project, secrets, credentials } = duplicateFixture();
  const before = project.resources.map(resource => ({ ...resource }));
  await assert.rejects(duplicateResource(project, database, 'default', secrets, async () => assert.fail('must not persist'), async () => { throw new Error('unreachable'); }), /unreachable/);
  assert.deepEqual(project.resources, before);
  assert.equal(credentials.size, 3);
});

test('resource group names are trimmed, lowercased and case-insensitive', async () => {
  const parsed = resourceInput.parse({ kind: 'runtime', name: 'go-api', host: '127.0.0.1', port: 6060, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: ' DEV ' });
  assert.equal(parsed.environment, 'dev');
  assert.equal(resourceDuplicateInput.parse({ environment: 'DEV' }).environment, 'dev');
  assert.equal(runInput.parse({ projectId: '11111111-1111-4111-8111-111111111111', symptom: 'x', modelConsent: true, environment: 'DEV' }).environment, 'dev');
  assert.deepEqual(projectEnvironmentNames({ resources: [{ environment: 'DEV' }, { environment: 'dev' }, {}] as Resource[] }), ['default', 'dev']);
  assert.deepEqual(projectEnvironmentNames({ resources: [] }), []);

  const { database, project, secrets } = duplicateFixture();
  const copy = await duplicateResource(project, database, ' STAGING ', secrets, async () => undefined, available);
  assert.equal(copy.environment, 'staging');
});

test('validateCandidateResource reuses stored secret when editing with unchanged endpoint and rejects when endpoint changes', async () => {
  const { database, project, secrets } = fixture();
  assert.equal(database.kind, 'mysql');
  const { id: _id, ...config } = database;
  let capturedSecret = '';
  const ok = await validateCandidateResource(project, { ...config, name: 'orders-renamed' }, '', database.id, secrets, AbortSignal.timeout(5000), async (_p, _c, secret) => {
    capturedSecret = secret;
    return { status: 'available', detail: 'ok' };
  });
  assert.equal(ok.status, 'available');
  assert.equal(capturedSecret, 'db-password');

  await assert.rejects(
    validateCandidateResource(project, { ...config, host: 'evil.example' }, '', database.id, secrets, AbortSignal.timeout(5000), available),
    /重新填写凭据/,
  );
});

test('checkSavedResource returns structured ok and failure results with latency', async () => {
  const { database, project, secrets } = fixture();
  const ok = await checkSavedResource(project, database, secrets, AbortSignal.timeout(5000), async (_p, _r, secret) => {
    assert.equal(secret, 'db-password');
    return { status: 'available', detail: 'mysql 8.0' };
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.resourceId, database.id);
  assert.equal(ok.detail, 'mysql 8.0');
  assert.ok(ok.latencyMs >= 0);

  const failed = await checkSavedResource(project, database, secrets, AbortSignal.timeout(5000), async () => {
    throw new Error('ECONNREFUSED');
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.resourceId, database.id);
  assert.match(failed.error ?? '', /ECONNREFUSED/);
});

test('checkProjectResources filters by environment, skips disabled resources and isolates failures', async () => {
  const { ssh, database, project, secrets } = fixture();
  const stagingDb: Resource = { id: 'staging-db', kind: 'mysql', name: 'staging', host: 'staging-mysql', port: 3306, username: 'reader', database: 'orders', environment: 'staging' };
  const disabledDb: Resource = { id: 'disabled-db', kind: 'mysql', name: 'disabled', host: 'disabled-mysql', port: 3306, username: 'reader', database: 'orders', environment: 'default', enabled: false };
  project.resources.push(stagingDb, disabledDb);
  await secrets.set(stagingDb.id, 'staging-pass');
  await secrets.set(disabledDb.id, 'disabled-pass');

  const results = await checkProjectResources(project, 'default', secrets, async (_p, resource) => {
    if (resource.id === database.id) throw new Error('timeout');
    return { status: 'available', detail: 'ready' };
  });
  assert.deepEqual(results.map(item => item.resourceId), [ssh.id, database.id]);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  assert.match(results[1].error ?? '', /timeout/);
});
