import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectSkill } from '../shared/contracts.js';
import { readProjectSkill, skillCatalog, skillsPromptSection } from './skills.js';

const projectSkill = (patch: Partial<ProjectSkill>): ProjectSkill => ({
  id: '11111111-1111-4111-8111-111111111111', name: 'mysql-slow-query', description: 'proj desc', content: 'proj body', ...patch,
});

test('catalog lists builtin skills without content', () => {
  const catalog = skillCatalog({});
  assert.equal(catalog.length, 8);
  for (const item of catalog) {
    assert.equal(item.source, 'builtin');
    assert.equal('content' in item, false);
  }
});

test('project skill with the same name overrides the builtin entry in catalog and reads', () => {
  const skill = projectSkill({});
  const catalog = skillCatalog({ skills: [skill] });
  assert.equal(catalog.length, 8);
  const overridden = catalog.find(item => item.name === 'mysql-slow-query');
  assert.deepEqual(overridden, { id: skill.id, name: 'mysql-slow-query', description: 'proj desc', source: 'project' });
  assert.match(readProjectSkill({ skills: [skill] }, 'mysql-slow-query'), /proj body/);
});

test('readProjectSkill resolves builtin by id and wraps guidance as non-evidence', () => {
  const text = readProjectSkill({}, 'builtin-redis-memory-pressure');
  assert.match(text, /<skill id="builtin-redis-memory-pressure"/);
  assert.match(text, /not evidence/);
});

test('readProjectSkill reports unknown skill with available options', () => {
  assert.throws(() => readProjectSkill({}, 'nope'), /Unknown skill/);
});

test('prompt section lists catalog names and guidance but no skill body', () => {
  const section = skillsPromptSection({});
  assert.match(section, /skill_read/);
  assert.match(section, /mysql-slow-query/);
  assert.match(section, /builtin-app-config-missing/);
  assert.equal(section.includes('## Workflow'), false);
});

test('prompt section states it is distinct from project knowledge facts', () => {
  const section = skillsPromptSection({});
  assert.match(section, /distinct from project knowledge facts/);
  assert.match(section, /do not repeat always-on facts from project knowledge as skill steps/);
});
