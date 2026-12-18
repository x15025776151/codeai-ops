import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, Resource } from '../shared/contracts.js';
import type { SecretStore, validateResource } from './connectors.js';
import { saveResource } from './resourceService.js';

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

test('resource edit preserves identity and blank password while validating candidate', async () => {
  const { database, project, secrets, credentials } = fixture();
  let saved = false;
  await saveResource(project, { ...database, host: 'new-host' }, '', secrets, async () => { saved = true; }, async (_project, candidate, secret) => {
    assert.equal('host' in candidate && candidate.host, 'new-host');
    assert.equal(secret, 'db-password');
    assert.equal('host' in project.resources[1] && project.resources[1].host, 'mysql');
    return { status: 'available', detail: 'connected' };
  });
  assert.equal(saved, true);
  assert.equal(project.resources[1].id, database.id);
  assert.equal('host' in project.resources[1] && project.resources[1].host, 'new-host');
  assert.equal(credentials.get('db'), 'db-password');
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
