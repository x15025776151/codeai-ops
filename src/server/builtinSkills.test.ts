import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SKILL_CONTENT_MAX, SKILL_DESCRIPTION_MAX, SKILL_NAME_MAX, TOOL_OPERATIONS } from '../shared/contracts.js';
import { BUILTIN_SKILLS } from '../shared/builtinSkills.js';

test('builtin skills have unique ids and names and valid field lengths', () => {
  assert.equal(BUILTIN_SKILLS.length, 8);
  const ids = BUILTIN_SKILLS.map(skill => skill.id);
  const names = BUILTIN_SKILLS.map(skill => skill.name);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(names).size, names.length);
  for (const skill of BUILTIN_SKILLS) {
    assert.match(skill.id, /^builtin-[a-z0-9-]+$/);
    assert.match(skill.name, /^[a-z0-9-]+$/);
    assert.ok(skill.name.length <= SKILL_NAME_MAX, `${skill.id} name too long`);
    assert.ok(skill.description.length <= SKILL_DESCRIPTION_MAX, `${skill.id} description too long`);
    assert.ok(skill.content.length <= SKILL_CONTENT_MAX, `${skill.id} content too long`);
  }
});

test('builtin skills reference existing read-only operations and keep required sections', () => {
  for (const skill of BUILTIN_SKILLS) {
    assert.ok(skill.operations.length > 0, `${skill.id} operations`);
    for (const operation of skill.operations) {
      assert.ok((TOOL_OPERATIONS as readonly string[]).includes(operation), `${skill.id} unknown operation ${operation}`);
      assert.notEqual(operation, 'skill_read');
      assert.notEqual(operation, 'analyze');
    }
    for (const section of ['## Goal', '## Workflow', '## Synthesize Findings', '## Remediation Draft']) {
      assert.ok(skill.content.includes(section), `${skill.id} missing ${section}`);
    }
  }
});
