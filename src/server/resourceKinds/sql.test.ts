import test from 'node:test';
import assert from 'node:assert/strict';
import { mysqlKind, postgresqlKind, sqlValidationFailureFields } from './sql.js';

test('validation failure fields describe the attempt without leaking the password', () => {
  const fields = sqlValidationFailureFields(
    { kind: 'postgresql', host: '10.0.0.8', port: 5432, database: 'orders', username: 'readonly' },
    'Ab#c d',
    Object.assign(new Error('password authentication failed for user "readonly"'), { code: '28P01', routine: 'auth_failed', severity: 'FATAL' }),
  );
  assert.equal(fields.code, '28P01');
  assert.equal(fields.routine, 'auth_failed');
  assert.equal(fields.severity, 'FATAL');
  assert.equal(fields.secretLength, 6);
  assert.equal(fields.secretNonAscii, false);
  assert.equal(fields.secretHasFullWidthHash, false);
  assert.equal(fields.secretTrimChanged, false);
  assert.ok(!JSON.stringify(fields).includes('Ab#c d'));
});

test('validation failure fields flag full-width hash and surrounding whitespace', () => {
  const fields = sqlValidationFailureFields(
    { kind: 'postgresql', host: '10.0.0.8', port: 5432, database: 'orders', username: 'readonly' },
    ' pass＃word ',
    new Error('password authentication failed for user "readonly"'),
  );
  assert.equal(fields.secretLength, 11);
  assert.equal(fields.secretNonAscii, true);
  assert.equal(fields.secretHasFullWidthHash, true);
  assert.equal(fields.secretTrimChanged, true);
  assert.equal(fields.message, 'password authentication failed for user "readonly"');
});

test('postgresql exposes configured schema in inventory and public keys', () => {
  const pg = { id: 'p1', kind: 'postgresql' as const, name: 'orders', host: '127.0.0.1', port: 5432, username: 'reader', database: 'orders', environment: 'default', schema: 'sales' };
  assert.equal(postgresqlKind.inventory(pg as never).schema, 'sales');
  assert.ok(postgresqlKind.publicKeys.includes('schema'));
  assert.ok(!mysqlKind.publicKeys.includes('schema'));
});
