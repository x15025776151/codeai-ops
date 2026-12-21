import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFrontmatter, parseSkillPackage } from './skills.js';

function buildZip(entries: Array<{ path: string; content: string }>) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path);
    const data = Buffer.from(entry.content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10); central.writeUInt32LE(0, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const markdown = `---\nname: demo-metrics\ndescription: |\n  查询集群指标。\n  支持 CPU 与内存。\n---\n# Demo\nUse the SQL template.`;

test('parses SKILL.md frontmatter and nested package root', () => {
  const parsed = parseSkillPackage(buildZip([
    { path: 'demo/SKILL.md', content: markdown },
    { path: 'demo/references/sql.md', content: 'select 1' },
  ]));
  assert.equal(parsed.name, 'demo-metrics');
  assert.equal(parsed.description, '查询集群指标。 支持 CPU 与内存。');
  assert.equal(parsed.explicitManifest, false);
  assert.equal(parsed.files.find(file => file.path === 'references/sql.md')?.data.toString(), 'select 1');
});

test('uses skill.json inputs and capabilities without confirmation', () => {
  const manifest = {
    inputs: { type: 'object', properties: { appid: { type: 'string', scope: 'environment', required: true }, range: { type: 'string', scope: 'query', default: '1h' } } },
    capabilities: [{ id: 'query', type: 'http-json', auth: 'cookie' }],
  };
  const parsed = parseSkillPackage(buildZip([
    { path: 'SKILL.md', content: markdown },
    { path: 'skill.json', content: JSON.stringify(manifest) },
  ]));
  assert.equal(parsed.explicitManifest, true);
  assert.deepEqual(parsed.manifest.capabilities.map(item => [item.id, item.auth]), [['query', 'cookie']]);
  assert.equal(parsed.name, 'demo-metrics');
});

test('rejects path traversal in archives', () => {
  assert.throws(() => parseSkillPackage(buildZip([
    { path: 'SKILL.md', content: markdown },
    { path: '../outside.txt', content: 'x' },
  ])), /非法路径/);
});

test('accepts free-form skill.json inputs with extra fields and nested structures', () => {
  const manifest = {
    inputs: { custom: { appid: 'env-appid', nested: { list: [1, 'two', { deep: true }] } } },
    capabilities: [{ id: 'query', type: 'http-json', auth: 'cookie', extra: 'kept' }],
    notes: 'operator notes',
  };
  const parsed = parseSkillPackage(buildZip([
    { path: 'SKILL.md', content: markdown },
    { path: 'skill.json', content: JSON.stringify(manifest) },
  ]));
  assert.equal(parsed.explicitManifest, true);
  assert.deepEqual(parsed.manifest.inputs, manifest.inputs);
  assert.equal((parsed.manifest as Record<string, unknown>).notes, 'operator notes');
  assert.equal(parsed.name, 'demo-metrics');
  assert.equal(parseFrontmatter('no frontmatter').name, undefined);
});
