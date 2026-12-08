import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerpt, redact } from './redaction.js';

test('redacts passwords, credentials, bearer tokens and emails', () => {
  const result = redact('password="swordfish" Authorization: Bearer abcdefghijklmnopqrstuvwxyz someone@example.com redis://user:pass@localhost');
  assert.doesNotMatch(result, /swordfish|abcdefghijklmnopqrstuvwxyz|someone@example.com|user:pass/);
  assert.match(result, /\[REDACTED\]/);
});

test('caps returned evidence size', () => {
  assert.ok(Buffer.byteLength(excerpt('x'.repeat(1000), 100)) <= 120);
});
