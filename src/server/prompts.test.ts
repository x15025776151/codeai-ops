import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSystemPrompt, buildPrompt } from './prompts.js';

test('agent system prompt follows the run mode', () => {
  assert.match(agentSystemPrompt('incident'), /incident diagnostician/i);
  const general = agentSystemPrompt('general');
  assert.match(general, /engineering analyst/i);
  assert.doesNotMatch(general, /incident diagnostician/i);
});

test('both modes keep the shared read-only tool policy', () => {
  const base = { symptom: '订单接口超时', productionRevision: null, userMessage: '订单接口超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
  for (const mode of ['incident', 'general'] as const) {
    const prompt = buildPrompt({ ...base, mode });
    assert.match(prompt, /Never use KEYS/, mode);
    assert.match(prompt, /Never issue writes, locking reads or session termination/, mode);
    assert.match(prompt, /Never write, run scripts, or use CONFIG\/CLIENT\/MONITOR commands/, mode);
  }
  assert.match(buildPrompt({ ...base, mode: 'general' }), /Do not assume an incident or a fault/);
  assert.doesNotMatch(buildPrompt({ ...base, mode: 'general' }), /root cause is corroborated/i);
  assert.match(buildPrompt({ ...base, mode: 'incident' }), /root cause is corroborated/);
});
