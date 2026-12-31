import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resourceInput, type Resource } from '../shared/contracts.js';
import { buildResourceConfig, draftFromResource, initialResourceFormDraft, parseHostPortList } from './resourceFormCodec.js';

test('parseHostPortList parses explicit and default ports', () => {
  assert.deepEqual(parseHostPortList('10.0.0.1:9093, 10.0.0.2\n10.0.0.3:9094', 9092), [
    { host: '10.0.0.1', port: 9093 },
    { host: '10.0.0.2', port: 9092 },
    { host: '10.0.0.3', port: 9094 },
  ]);
});

test('prometheus draft round-trips cleanly through resourceInput', () => {
  const draft = {
    ...initialResourceFormDraft(),
    resourceKind: 'prometheus' as const,
    resourceName: 'prod-prom',
    resourceGroup: 'PROD',
    prometheusBaseUrl: 'https://prom.example.com/prom',
    prometheusAuth: 'bearer' as const,
    prometheusHeaders: '{"X-Scope-OrgID":"tenant-1"}',
    prometheusInsecureTls: true,
  };
  const built = buildResourceConfig(draft);
  const parsed = resourceInput.parse(built);
  assert.equal(parsed.kind, 'prometheus');
  assert.equal(parsed.environment, 'prod');
  assert.deepEqual(parsed.headers, { 'X-Scope-OrgID': 'tenant-1' });

  const hydrated = draftFromResource({ ...parsed, id: '11111111-1111-4111-8111-111111111111' } as Resource);
  assert.equal(hydrated.prometheusBaseUrl, 'https://prom.example.com/prom');
  assert.equal(hydrated.prometheusInsecureTls, true);
  assert.match(hydrated.prometheusHeaders, /X-Scope-OrgID/);
});

test('kafka draft round-trips brokers, SASL, TLS and allowPeek', () => {
  const draft = {
    ...initialResourceFormDraft(),
    resourceKind: 'kafka' as const,
    resourceName: 'orders-kafka',
    resourceGroup: 'staging',
    kafkaBrokers: '10.0.0.10:9092\n10.0.0.11',
    kafkaAuth: 'scram-sha-256' as const,
    resourceUser: 'reader',
    kafkaTls: true,
    kafkaAllowPeek: false,
  };
  const built = buildResourceConfig(draft);
  const parsed = resourceInput.parse(built);
  assert.equal(parsed.kind, 'kafka');
  assert.equal(parsed.brokers.length, 2);
  assert.equal(parsed.brokers[1].port, 9092);
  assert.equal(parsed.allowPeek, false);

  const hydrated = draftFromResource({ ...parsed, id: '22222222-2222-4222-8222-222222222222' } as Resource);
  assert.equal(hydrated.kafkaAllowPeek, false);
  assert.equal(hydrated.kafkaTls, true);
  assert.equal(hydrated.resourceUser, 'reader');
  assert.equal(hydrated.kafkaBrokers, '10.0.0.10:9092\n10.0.0.11:9092');
});
