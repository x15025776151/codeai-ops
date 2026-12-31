import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kafkaResourceInput, type Project, type Resource } from '../../shared/contracts.js';
import { formatPeekBuffer, formatPeekMessage, type KafkaReadonlyAdmin } from '../kafkaClient.js';
import { saveResource } from '../resourceService.js';
import { createKafkaCollector } from './kafka.js';

const mockSecrets = {
  get: async () => 'kafka-secret',
  set: async () => undefined,
  delete: async () => undefined,
};

function makeProject(overrides: Partial<Extract<Resource, { kind: 'kafka' }>> = {}): { project: Project; resource: Extract<Resource, { kind: 'kafka' }> } {
  const resource: Extract<Resource, { kind: 'kafka' }> = {
    id: '33333333-3333-4333-8333-333333333333',
    kind: 'kafka',
    name: 'prod-kafka',
    environment: 'default',
    brokers: [{ host: '10.0.0.10', port: 9092 }, { host: '10.0.0.11', port: 9092 }],
    auth: 'scram-sha-256',
    username: 'ops-reader',
    tls: true,
    allowPeek: true,
    ...overrides,
  };
  return {
    resource,
    project: { id: '11111111-1111-4111-8111-111111111111', name: 'demo', repositories: [], resources: [resource] },
  };
}

function makeFakeAdmin(): KafkaReadonlyAdmin {
  return {
    describeCluster: async () => ({
      clusterId: 'cluster-abc',
      controller: 1,
      brokers: [{ nodeId: 1, host: '10.0.0.10', port: 9092 }, { nodeId: 2, host: '10.0.0.11', port: 9092 }],
    }),
    listTopics: async () => ['orders.events', '__consumer_offsets', 'payments.events'],
    fetchTopicMetadata: async ({ topics }) => ({
      topics: topics.map(name => ({
        name,
        partitions: [
          { partitionErrorCode: 0, partitionId: 0, leader: 1, replicas: [1, 2], isr: [1, 2] },
          { partitionErrorCode: 0, partitionId: 1, leader: 2, replicas: [1, 2], isr: [2] },
        ],
      })),
    }),
    fetchTopicOffsets: async () => [
      { partition: 0, low: '100', high: '250', offset: '250' },
      { partition: 1, low: '0', high: '1000', offset: '1000' },
    ],
    describeTopicConfigs: async () => [
      { name: 'retention.ms', value: '604800000', isDefault: false, isSensitive: false },
      { name: 'ssl.keystore.password', value: 'top-secret', isDefault: false, isSensitive: true },
    ],
    listGroups: async () => ({ groups: [{ groupId: 'order-consumer', protocolType: 'consumer' }] }),
    describeGroups: async () => ({
      groups: [{
        groupId: 'order-consumer',
        state: 'Stable',
        protocolType: 'consumer',
        protocol: 'range',
        members: [{ memberId: 'm-1', clientId: 'order-svc-1', clientHost: '/10.0.1.5' }],
      }],
    }),
    fetchOffsets: async () => [{
      topic: 'orders.events',
      partitions: [
        { partition: 0, offset: '240', metadata: null },
        { partition: 1, offset: '200', metadata: null },
      ],
    }],
  };
}

test('kafkaResourceInput validates SASL username and broker deduplication', () => {
  const missingUser = kafkaResourceInput.safeParse({
    kind: 'kafka', name: 'k1', brokers: [{ host: '10.0.0.1', port: 9092 }], auth: 'plain',
  });
  assert.equal(missingUser.success, false);

  const duplicateBrokers = kafkaResourceInput.safeParse({
    kind: 'kafka', name: 'k1', brokers: [{ host: '10.0.0.1', port: 9092 }, { host: '10.0.0.1', port: 9092 }], auth: 'none',
  });
  assert.equal(duplicateBrokers.success, false);

  const ok = kafkaResourceInput.parse({
    kind: 'kafka', name: 'k1', brokers: [{ host: '10.0.0.1', port: 9092 }],
  });
  assert.equal(ok.allowPeek, true);
  assert.equal(ok.tls, false);
});

test('kafkaCollector collects status, topic table, consumer group lag table and peek messages', async () => {
  const admin = makeFakeAdmin();
  let capturedPeek: unknown;
  const collector = createKafkaCollector({
    runAdmin: async (_project, _resource, _secret, _secrets, _signal, fn) => fn(admin),
    peekMessages: async (_project, _resource, _secret, _secrets, options) => {
      capturedPeek = options;
      return {
        topic: options.topic,
        partition: options.partition ?? 1,
        lowWatermark: '0',
        highWatermark: '1000',
        startOffset: options.kafkaOffset ?? '995',
        messages: [
          formatPeekMessage({
            offset: '200',
            timestamp: '1700000000000',
            key: Buffer.from('order-99'),
            value: Buffer.from('{"orderId":99,"token":"Bearer secret-abc-123456"}'),
            headers: { 'x-trace-id': Buffer.from('trace-1') },
          }),
        ],
      };
    },
  });

  const { project, resource } = makeProject();

  const statusRaw = await collector.collect(project, { operation: 'kafka_status', resourceId: resource.id }, mockSecrets, AbortSignal.timeout(5000));
  const status = JSON.parse(String(statusRaw)) as { topics: string[]; groups: Array<{ groupId: string; state: string }> };
  assert.deepEqual(status.topics, ['orders.events', 'payments.events']);
  assert.equal(status.groups[0].state, 'Stable');

  const withInternalRaw = await collector.collect(project, { operation: 'kafka_status', resourceId: resource.id, includeInternal: true }, mockSecrets, AbortSignal.timeout(5000));
  assert.ok((JSON.parse(String(withInternalRaw)) as { topics: string[] }).topics.includes('__consumer_offsets'));

  const topicTable = await collector.collect(project, { operation: 'kafka_topic', resourceId: resource.id, topic: 'orders.events' }, mockSecrets, AbortSignal.timeout(5000));
  assert.equal(typeof topicTable, 'object');
  if (typeof topicTable !== 'string') {
    assert.equal(topicTable.rows.length, 2);
    assert.equal(topicTable.rows[1][4], true, 'partition 1 is under-replicated');
    assert.match(topicTable.note ?? '', /underReplicated=1/);
    assert.match(topicTable.note ?? '', /retention\.ms=604800000/);
    assert.doesNotMatch(topicTable.note ?? '', /top-secret/);
  }

  const groupTable = await collector.collect(project, { operation: 'kafka_consumer_group', resourceId: resource.id, groupId: 'order-consumer' }, mockSecrets, AbortSignal.timeout(5000));
  assert.equal(typeof groupTable, 'object');
  if (typeof groupTable !== 'string') {
    assert.equal(groupTable.rows.length, 2);
    assert.equal(groupTable.rows[0][1], 1, 'sorted by lag desc: partition 1 first');
    assert.equal(groupTable.rows[0][5], 800);
    assert.equal(groupTable.rows[1][5], 10);
    assert.match(groupTable.note ?? '', /totalLag=810/);
  }

  const peekRaw = await collector.collect(project, {
    operation: 'kafka_peek',
    resourceId: resource.id,
    topic: 'orders.events',
    partition: 1,
    kafkaOffset: '200',
    limit: 3,
  }, mockSecrets, AbortSignal.timeout(5000));
  assert.deepEqual(capturedPeek, { topic: 'orders.events', partition: 1, kafkaOffset: '200', limit: 3 });
  const peek = JSON.parse(String(peekRaw)) as { messages: Array<{ value: string; headers: Record<string, string> }> };
  assert.match(peek.messages[0].value, /\[REDACTED\]/);
  assert.doesNotMatch(peek.messages[0].value, /secret-abc-123456/);
  assert.equal(peek.messages[0].headers['x-trace-id'], 'trace-1');
});

test('kafkaCollector blocks kafka_peek when allowPeek is disabled', async () => {
  const collector = createKafkaCollector({
    runAdmin: async () => { throw new Error('should not run admin'); },
    peekMessages: async () => { throw new Error('should not peek'); },
  });
  const { project, resource } = makeProject({ allowPeek: false });
  await assert.rejects(
    () => collector.collect(project, { operation: 'kafka_peek', resourceId: resource.id, topic: 'orders.events' }, mockSecrets, AbortSignal.timeout(5000)),
    /allowPeek=false/,
  );
});

test('formatPeekBuffer truncates large payloads and marks binary buffers', () => {
  const big = formatPeekBuffer(Buffer.from('a'.repeat(5000)), 4096);
  assert.equal(big.truncated, true);
  assert.equal(big.binary, false);
  assert.match(big.text ?? '', /\[TRUNCATED\]$/);

  const bin = formatPeekBuffer(Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]), 4096);
  assert.equal(bin.binary, true);
  assert.match(bin.text ?? '', /^\[BINARY 5 bytes, hex: 000102fffe\]$/);
});

test('changing Kafka brokers requires re-entering SASL secret', async () => {
  const { project, resource } = makeProject();
  const updated = { ...resource, brokers: [{ host: '10.0.0.99', port: 9092 }] };
  await assert.rejects(
    () => saveResource(project, updated, undefined, mockSecrets, async () => undefined, async () => ({ status: 'available', detail: 'ok' })),
    /修改连接地址或端口后请重新填写凭据/,
  );
});
