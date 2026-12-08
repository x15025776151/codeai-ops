import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardSelect } from './sqlGuard.js';

test('diagnostic SQL is restricted to one small select on an allowlisted view', () => {
  assert.equal(guardSelect('SELECT id, status FROM ops_incident LIMIT 90', ['ops_incident']), 'SELECT id, status FROM ops_incident LIMIT 20');
  assert.equal(guardSelect('SELECT COUNT(*) FROM ops_incident', ['ops_incident']), 'SELECT COUNT(*) FROM ops_incident LIMIT 20');
  for (const query of [
    'SELECT * FROM users', 'SELECT id FROM ops_incident; DROP TABLE x', 'SELECT id FROM ops_incident -- hi',
    'SELECT pg_sleep(10) FROM ops_incident', 'SELECT id FROM ops_incident WHERE true', 'WITH x AS (SELECT 1) SELECT * FROM x',
  ]) assert.throws(() => guardSelect(query, ['ops_incident']));
});

test('SQL guard constrains identifiers and count of selected columns', () => {
  assert.throws(() => guardSelect('SELECT 1 FROM ops_incident', ['ops_incident']));
  assert.throws(() => guardSelect('SELECT a,b,c,d,e,f,g,h,i FROM ops_incident', ['ops_incident']));
  assert.throws(() => guardSelect(`SELECT ${'a'.repeat(1001)} FROM ops_incident`, ['ops_incident']));
});
