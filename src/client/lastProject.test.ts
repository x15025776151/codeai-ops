import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveInitialProject } from './lastProject.js';

test('prefers remembered project when it still exists', () => {
  assert.equal(resolveInitialProject([{ id: 'a' }, { id: 'b' }], 'b'), 'b');
});

test('falls back to first project when remembered is missing or deleted', () => {
  assert.equal(resolveInitialProject([{ id: 'a' }, { id: 'b' }], 'gone'), 'a');
  assert.equal(resolveInitialProject([{ id: 'a' }], ''), 'a');
});

test('returns empty string for an empty project list', () => {
  assert.equal(resolveInitialProject([], 'a'), '');
});
