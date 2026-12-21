import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, Resource } from '../shared/contracts.js';
import type { SecretStore } from './collectors/connection.js';
import { convertRawDockerViaResources, migrateDockerViaResources } from './resourceMigration.js';

const ssh: Resource = { id: '11111111-1111-4111-8111-111111111111', kind: 'ssh', name: 'host', host: '10.0.0.5', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [], units: [], environment: 'default' };
const dockerVia = { id: '22222222-2222-4222-8222-222222222222', kind: 'docker', name: 'engine', transport: 'socket', socketPath: '/var/run/docker.sock', via: ssh.id, containers: [], logFiles: [], environment: 'default' };

function memorySecrets(initial: Record<string, string>): SecretStore {
  const values = new Map(Object.entries(initial));
  return {
    get: async id => { const value = values.get(id); if (value === undefined) throw new Error('Secret not found'); return value; },
    set: async (id, value) => { values.set(id, value); },
    delete: async id => { values.delete(id); },
  };
}

test('migrates docker via SSH into embedded ssh and removes the orphan SSH resource', async () => {
  const project = { id: 'p', name: 'p', repositories: [], resources: [ssh, dockerVia] } as unknown as Project;
  const secrets = memorySecrets({ [ssh.id]: 'secret-password' });
  let persisted = 0;
  await migrateDockerViaResources([project], secrets, async () => { persisted += 1; });

  assert.equal(persisted, 1);
  assert.deepEqual(project.resources.map(resource => resource.id), [dockerVia.id]);
  const migrated = project.resources[0] as Extract<Resource, { kind: 'docker' }>;
  assert.deepEqual(migrated.ssh, { host: '10.0.0.5', port: 22, username: 'ops', fingerprint: ssh.fingerprint });
  assert.equal('via' in migrated, false);
  assert.equal(await secrets.get(dockerVia.id), 'secret-password');
  await assert.rejects(secrets.get(ssh.id));
});

test('keeps an SSH resource still referenced by another via resource', async () => {
  const mysql: Resource = { id: '33333333-3333-4333-8333-333333333333', kind: 'mysql', name: 'db', host: '10.0.0.6', port: 3306, username: 'reader', database: 'app', via: ssh.id, environment: 'default' };
  const project = { id: 'p', name: 'p', repositories: [], resources: [ssh, dockerVia, mysql] } as unknown as Project;
  const secrets = memorySecrets({ [ssh.id]: 'secret-password' });
  await migrateDockerViaResources([project], secrets, async () => undefined);

  assert.deepEqual(project.resources.map(resource => resource.id).sort(), [ssh.id, dockerVia.id, mysql.id].sort());
  assert.equal(await secrets.get(ssh.id), 'secret-password');
  assert.equal(await secrets.get(dockerVia.id), 'secret-password');
});

test('leaves resources without docker via untouched and does not persist', async () => {
  const project = { id: 'p', name: 'p', repositories: [], resources: [ssh] } as unknown as Project;
  const secrets = memorySecrets({ [ssh.id]: 'secret-password' });
  let persisted = false;
  await migrateDockerViaResources([project], secrets, async () => { persisted = true; });
  assert.equal(persisted, false);
  assert.deepEqual(convertRawDockerViaResources([ssh as unknown as Record<string, unknown>]).secretSources.size, 0);
});
