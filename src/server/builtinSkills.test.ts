import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DATABASE_READ_SECTIONS,
  HOST_READ_RECIPES,
  NGINX_READ_RECIPES,
  RUN_MODES,
  SKILL_CONTENT_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  TOOL_OPERATIONS,
} from '../shared/contracts.js';
import { BUILTIN_SKILLS } from '../shared/builtinSkills.js';
import { dockerReadActionNames } from '../shared/docker.js';
import { k8sReadActionNames } from '../shared/kubernetes.js';
import { RESOURCE_KINDS } from '../shared/resourceKinds.js';
import { RUNTIME_PROVIDER_IDS, runtimeActionNames } from '../shared/runtime.js';

const LEGACY_BUILTIN_NAMES = [
  'app-config-missing',
  'app-exception',
  'db-connection-auth',
  'mysql-slow-query',
  'db-lock-deadlock',
  'host-resource-pressure',
  'redis-memory-pressure',
  'container-k8s-unhealthy',
] as const;

const HOST_LOCAL_OPERATIONS = new Set(['inventory', 'evidence_read', 'skill_read', 'data_catalog_read']);
const TOOL_OPERATION_SET = new Set<string>(TOOL_OPERATIONS);

function extractMentionedCollectOperations(content: string): string[] {
  const found = new Set<string>();
  for (const [, code] of content.matchAll(/`([^`]+)`/g)) {
    for (const [, token] of code.matchAll(/\b([a-z][a-z0-9_]*)\b/g)) {
      if (TOOL_OPERATION_SET.has(token) && !HOST_LOCAL_OPERATIONS.has(token)) {
        found.add(token);
      }
    }
  }
  return [...found].sort();
}

function extractSubcommands(content: string, operation: string): string[] {
  const pattern = new RegExp(`\`${operation}\`\\s+\`([a-z0-9_]+)(?:\\s[^\`]*)?\``, 'g');
  return Array.from(content.matchAll(pattern), match => match[1]);
}

test('builtin skills have unique ids and names, preserve legacy names, and valid field lengths', () => {
  assert.equal(BUILTIN_SKILLS.length, 14);
  const ids = BUILTIN_SKILLS.map(skill => skill.id);
  const names = BUILTIN_SKILLS.map(skill => skill.name);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(names).size, names.length);
  for (const legacyName of LEGACY_BUILTIN_NAMES) {
    assert.ok(names.includes(legacyName), `missing legacy builtin skill name ${legacyName}`);
  }
  for (const skill of BUILTIN_SKILLS) {
    assert.match(skill.id, /^builtin-[a-z0-9-]+$/);
    assert.match(skill.name, /^[a-z0-9-]+$/);
    assert.ok(skill.name.length <= SKILL_NAME_MAX, `${skill.id} name too long`);
    assert.ok(skill.description.length <= SKILL_DESCRIPTION_MAX, `${skill.id} description too long`);
    assert.ok(skill.content.length <= SKILL_CONTENT_MAX, `${skill.id} content too long`);
    assert.ok(skill.modes.length > 0, `${skill.id} modes empty`);
    for (const mode of skill.modes) {
      assert.ok((RUN_MODES as readonly string[]).includes(mode), `${skill.id} unknown mode ${mode}`);
    }
    if (skill.modes.includes('data')) {
      assert.deepEqual([...skill.modes], ['data'], `${skill.id} data skill must stay dedicated to data mode`);
    }
  }
});

test('builtin skills cover every registered resource kind and runtime provider', () => {
  const coveredKinds = new Set<string>();
  const coveredProviders = new Set<string>();
  for (const skill of BUILTIN_SKILLS) {
    for (const match of skill.resources ?? []) {
      assert.ok((RESOURCE_KINDS as readonly string[]).includes(match.kind), `${skill.id} unknown resource kind ${match.kind}`);
      coveredKinds.add(match.kind);
      if (match.kind === 'runtime') {
        assert.ok((RUNTIME_PROVIDER_IDS as readonly string[]).includes(match.provider), `${skill.id} unknown runtime provider ${match.provider}`);
        coveredProviders.add(match.provider);
      }
    }
  }
  for (const kind of RESOURCE_KINDS) {
    assert.ok(coveredKinds.has(kind), `resource kind ${kind} has no dedicated builtin skill`);
  }
  for (const provider of RUNTIME_PROVIDER_IDS) {
    assert.ok(coveredProviders.has(provider), `runtime provider ${provider} has no dedicated builtin skill`);
  }
});

test('builtin skills keep operations in sync with content and keep required sections', () => {
  for (const skill of BUILTIN_SKILLS) {
    assert.ok(skill.operations.length > 0, `${skill.id} operations`);
    assert.equal(new Set(skill.operations).size, skill.operations.length, `${skill.id} duplicate operations`);
    for (const operation of skill.operations) {
      assert.ok(TOOL_OPERATION_SET.has(operation), `${skill.id} unknown operation ${operation}`);
      assert.equal(HOST_LOCAL_OPERATIONS.has(operation), false, `${skill.id} should not list host-local operation ${operation}`);
    }
    const mentioned = extractMentionedCollectOperations(skill.content);
    const declared = [...skill.operations].sort();
    assert.deepEqual(mentioned, declared, `${skill.id} content operations drift from declared operations`);
    const requiredSections = skill.modes.includes('data')
      ? ['## Goal', '## Workflow', '## Synthesize Findings']
      : ['## Goal', '## Workflow', '## Synthesize Findings', '## Remediation Draft'];
    for (const section of requiredSections) {
      assert.ok(skill.content.includes(section), `${skill.id} missing ${section}`);
    }
  }
});

test('builtin skills only reference valid collector recipes, sections and actions without known misuse patterns', () => {
  const k8sActions = new Set(k8sReadActionNames());
  const dockerActions = new Set(dockerReadActionNames());
  const hostRecipes = new Set<string>(HOST_READ_RECIPES);
  const dbSections = new Set<string>(DATABASE_READ_SECTIONS);
  const nginxRecipes = new Set<string>(NGINX_READ_RECIPES);

  for (const skill of BUILTIN_SKILLS) {
    const checks: Array<{ op: string; allowed: Set<string> }> = [
      { op: 'host_read', allowed: hostRecipes },
      { op: 'database_read', allowed: dbSections },
      { op: 'nginx_read', allowed: nginxRecipes },
      { op: 'k8s_read', allowed: k8sActions },
      { op: 'docker_read', allowed: dockerActions },
    ];
    for (const { op, allowed } of checks) {
      const subcommands = extractSubcommands(skill.content, op);
      if (skill.operations.includes(op)) {
        assert.ok(subcommands.length > 0, `${skill.id} declares ${op} but cites no explicit subcommand`);
      }
      for (const sub of subcommands) {
        assert.ok(allowed.has(sub), `${skill.id} references unknown ${op} subcommand "${sub}"`);
      }
    }

    if (skill.operations.includes('runtime_read')) {
      const providers = (skill.resources ?? [])
        .filter((item): item is { kind: 'runtime'; provider: (typeof RUNTIME_PROVIDER_IDS)[number] } => item.kind === 'runtime')
        .map(item => item.provider);
      assert.ok(providers.length > 0, `${skill.id} uses runtime_read without declaring runtime provider`);
      const allowedRuntimeActions = new Set(providers.flatMap(provider => runtimeActionNames(provider)));
      const runtimeSubcommands = extractSubcommands(skill.content, 'runtime_read');
      assert.ok(runtimeSubcommands.length > 0, `${skill.id} declares runtime_read without explicit action`);
      for (const action of runtimeSubcommands) {
        assert.ok(allowedRuntimeActions.has(action), `${skill.id} references unknown runtime_read action "${action}"`);
      }
    }

    // 防回归：禁止缺少 <unit> 的 journal_grep 或缺少 <container> 的 docker_read stats
    if (skill.content.includes('journal_grep')) {
      assert.match(skill.content, /journal_grep <unit>/, `${skill.id} journal_grep must specify <unit>`);
    }
    assert.doesNotMatch(skill.content, /`docker_read`\s+`stats`/, `${skill.id} docker_read stats must specify <container>`);
  }
});
