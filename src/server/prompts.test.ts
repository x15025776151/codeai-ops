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
  const base = { symptom: '订单接口超时', repositories: [], environment: 'default', userMessage: '订单接口超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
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
  const prompt = buildPrompt({ mode: 'incident', symptom: '订单接口超时', repositories: [], environment: 'default', userMessage: '订单接口超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] });
  assert.match(prompt, /"changeDrafts":\[\{"title"/);
  assert.match(prompt, /"rollback"/);
});

test('prompt lists configured repositories with descriptions and repoId guidance', () => {
  const prompt = buildPrompt({
    mode: 'general', symptom: '订单超时', environment: 'default', userMessage: '订单超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [],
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
  for (const operation of ['inventory', 'repo_list', 'repo_search', 'repo_read', 'repo_diff', 'repo_log', 'repo_show', 'repo_blame', 'host_status', 'host_read', 'log_tail', 'journal_tail', 'database_status', 'database_read', 'sql_query', 'redis_status', 'redis_read', 'runtime_status', 'runtime_read', 'k8s_status', 'k8s_read', 'filelogs', 'docker_status', 'docker_read']) {
    assert.match(description, new RegExp(operation), operation);
  }
  const guide = toolPolicyGuide();
  for (const marker of ['host_read', 'sql_query', 'redis_read', 'runtime_read', 'list_logs', 'docker_read']) assert.match(guide, new RegExp(marker), marker);
});

test('general mode offers Docker read-only tools', () => {
  const prompt = buildPrompt({ mode: 'general', symptom: '容器为什么重启', repositories: [], environment: 'default', userMessage: '容器为什么重启', isFollowup: false, history: '', lastReport: null, previousEvidence: [] });
  assert.match(prompt, /docker_status\/docker_read/);
});

test('general mode guides the agent to browse, search with filters and use git history operations', () => {
  const prompt = buildPrompt({ mode: 'general', symptom: '这个接口怎么实现的', repositories: [], environment: 'default', userMessage: '这个接口怎么实现的', isFollowup: false, history: '', lastReport: null, previousEvidence: [] });
  for (const marker of ['repo_list', 'pathGlob', 'regex=true', 'repo_log', 'repo_show', 'repo_blame']) assert.match(prompt, new RegExp(marker), marker);
});

test('report schema requests a direct summary and titled, ordered findings', () => {
  const base = { symptom: '这个接口怎么实现的', repositories: [], environment: 'default', userMessage: '这个接口怎么实现的', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
  for (const mode of ['incident', 'general'] as const) {
    const prompt = buildPrompt({ ...base, mode });
    assert.match(prompt, /"summary":"\.\.\."/);
    assert.match(prompt, /"title":"\.\.\."/);
    assert.match(prompt, /most to least important/);
  }
  assert.match(buildPrompt({ ...base, mode: 'general', isFollowup: true }), /rewrite summary/i);
});

test('prompt states the selected resource group for first and follow-up turns', () => {
  const base = { mode: 'incident' as const, symptom: '订单超时', repositories: [], environment: 'prod', userMessage: '订单超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
  assert.match(buildPrompt(base), /Selected resource group \(environment\): "prod"/);
  assert.match(buildPrompt(base), /Only resources listed in this environment's inventory are available/);
  assert.match(buildPrompt({ ...base, isFollowup: true }), /Selected resource group \(environment\): "prod"/);
});

test('shared tool policy injects cross-layer guidance on first and follow-up prompts', () => {
  const base = { symptom: '调用自部署模型超时', repositories: [], environment: 'default', userMessage: '调用自部署模型超时', isFollowup: false, history: '', lastReport: null, previousEvidence: [] };
  const prompts = [
    buildPrompt({ ...base, mode: 'incident' }),
    buildPrompt({ ...base, mode: 'general' }),
    buildPrompt({ ...base, mode: 'incident', isFollowup: true }),
  ];
  for (const prompt of prompts) {
    for (const marker of ['Gateway layer', 'Upstream metrics', 'filelogs', 'grepfilelogs', 'greplogs', 'vllm-metrics', 'npu_smi', 'gaps']) {
      assert.match(prompt, new RegExp(marker), marker);
    }
  }
});
