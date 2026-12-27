import assert from 'node:assert/strict';
import { test } from 'node:test';
import { affectedByFiles } from './evalTrigger.js';

const all = ['app-config', 'mysql-slow', 'mysql-auth', 'postgres-deadlock', 'redis-oom'];

test('core diagnosis change recommends every scenario', () => {
  const decision = affectedByFiles(['src/server/prompts.ts'], all);
  assert.equal(decision.recommended, true);
  assert.deepEqual(decision.scenarios, all);
  assert.match(decision.commands[0], /lab-eval\.mjs --scenarios /);
});

test('sql collector change recommends only the SQL scenarios', () => {
  assert.deepEqual(affectedByFiles(['src/server/collectors/sql.ts'], all).scenarios, ['mysql-slow', 'mysql-auth', 'postgres-deadlock']);
});

test('unrelated file recommends nothing', () => {
  const decision = affectedByFiles(['src/client/api.ts'], all);
  assert.equal(decision.recommended, false);
  assert.deepEqual(decision.scenarios, []);
  assert.deepEqual(decision.commands, []);
});

test('rubric or fixture change is unit-only and never recommends a lab run', () => {
  const decision = affectedByFiles(['test-environment/app/scenarios.json'], all);
  assert.equal(decision.recommended, false);
  assert.deepEqual(decision.commands, ['node --import tsx --test src/server/evaluation.test.ts']);
});

test('union of matched lab rules is deduped in scenario order and ignores unknown ids', () => {
  const decision = affectedByFiles(['src/server/collectors/sql.ts', 'src/server/collectors/redis.ts'], all);
  assert.deepEqual(decision.scenarios, ['mysql-slow', 'mysql-auth', 'postgres-deadlock', 'redis-oom']);
});

test('paths are normalized for backslashes and leading ./', () => {
  assert.equal(affectedByFiles(['.\\src\\server\\prompts.ts'], all).recommended, true);
  assert.equal(affectedByFiles(['./src/server/collectors/redis.ts'], all).recommended, true);
});
