import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolDescription, toolPolicyGuide } from './collectors/index.js';
import { agentSystemPrompt, buildPrompt } from './prompts.js';

test('agent system prompt follows the run mode', () => {
  assert.match(agentSystemPrompt('incident'), /incident diagnostician/i);
  const general = agentSystemPrompt('general');
  assert.match(general, /engineering analyst/i);
  assert.doesNotMatch(general, /incident diagnostician/i);
});

test('both modes keep the shared read-only tool policy', () => {
  const base = { symptom: '订单接口超时', repositories: [], environments: ['default'], userMessage: '订单接口超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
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

test('report schema requests structured change drafts', () => {
  const prompt = buildPrompt({ mode: 'incident', symptom: '订单接口超时', repositories: [], environments: ['default'], userMessage: '订单接口超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] });
  assert.match(prompt, /"changeDrafts":\[\{"title"/);
  assert.match(prompt, /"rollback"/);
});

test('prompt lists configured repositories with descriptions and repoId guidance', () => {
  const prompt = buildPrompt({
    mode: 'general', symptom: '订单超时', environments: ['default'], userMessage: '订单超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [],
    repositories: [{ id: 'r1', name: 'order-service', description: '订单履约' }, { id: 'r2', name: 'payment-service', productionCommit: 'abcdef1' }],
  });
  assert.match(prompt, /order-service/);
  assert.match(prompt, /订单履约/);
  assert.match(prompt, /payment-service/);
  assert.match(prompt, /abcdef1/);
  assert.match(prompt, /repoId/);
});

test('tool description and policy guide are aggregated from registered collectors', () => {
  const description = toolDescription();
  for (const operation of ['inventory', 'repo_search', 'repo_read', 'repo_diff', 'host_status', 'host_read', 'log_tail', 'journal_tail', 'database_status', 'database_read', 'sql_query', 'redis_status', 'redis_read', 'runtime_status', 'runtime_read', 'k8s_status', 'k8s_read', 'filelogs']) {
    assert.match(description, new RegExp(operation), operation);
  }
  const guide = toolPolicyGuide();
  for (const marker of ['host_read', 'sql_query', 'redis_read', 'runtime_read', 'list_logs']) assert.match(guide, new RegExp(marker), marker);
});

test('prompt states the selected resource groups for first and follow-up turns', () => {
  const base = { mode: 'incident' as const, symptom: '订单超时', repositories: [], environments: ['prod', 'staging'], userMessage: '订单超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
  assert.match(buildPrompt(base), /Selected resource groups \(environments\): \["prod","staging"\]/);
  assert.match(buildPrompt(base), /each resource carries its environment name/);
  assert.match(buildPrompt({ ...base, isFollowup: true }), /Selected resource groups \(environments\): \["prod","staging"\]/);
});
