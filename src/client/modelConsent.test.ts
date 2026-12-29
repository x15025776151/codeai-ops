import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consentScopeKey, readModelConsent, writeModelConsent, type ConsentStorage } from './modelConsent.js';

function memoryStorage(): ConsentStorage {
  const data = new Map<string, string>();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

test('consentScopeKey prefers profile id and falls back to provider/baseUrl/model', () => {
  assert.equal(
    consentScopeKey('prof-1', { provider: 'Anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude' }),
    'profile:prof-1',
  );
  assert.equal(
    consentScopeKey('', { provider: 'Anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude' }),
    'config:Anthropic|https://api.anthropic.com|claude',
  );
  assert.equal(consentScopeKey('', { provider: '', baseUrl: '', model: '' }), '');
});

test('model consent is remembered per scope and resets when switching to an unapproved profile', () => {
  const storage = memoryStorage();
  assert.equal(readModelConsent('profile:a', storage), false);
  writeModelConsent('profile:a', true, storage);
  assert.equal(readModelConsent('profile:a', storage), true);
  assert.equal(readModelConsent('profile:b', storage), false);

  writeModelConsent('profile:a', false, storage);
  assert.equal(readModelConsent('profile:a', storage), false);
});

test('corrupted or throwing storage degrades safely to false without crashing', () => {
  const broken: ConsentStorage = {
    getItem: () => '{invalid-json',
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  assert.equal(readModelConsent('profile:a', broken), false);
  assert.doesNotThrow(() => writeModelConsent('profile:a', true, broken));
});
