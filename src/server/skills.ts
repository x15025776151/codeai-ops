import { inflateRawSync } from 'node:zlib';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { skillManifestSchema, type Skill, type SkillInputField, type SkillManifest, type SkillParamValue } from '../shared/contracts.js';

const MAX_ENTRIES = 200;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export type SkillFile = { path: string; data: Buffer };

function safePath(raw: string) {
  const value = raw.replace(/\\/g, '/');
  if (!value || value.startsWith('/') || /^[a-zA-Z]:/.test(value) || value.includes('\0')) throw new Error('技能包包含非法路径');
  const parts = value.split('/');
  if (parts.some(part => part === '..' || part === '.' || part === '')) throw new Error('技能包包含非法路径');
  return value;
}

export function extractZip(buffer: Buffer): SkillFile[] {
  if (buffer.length < 22) throw new Error('技能包不是有效的 zip 文件');
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error('技能包不是有效的 zip 文件');
  const count = buffer.readUInt16LE(eocd + 10);
  let pointer = buffer.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES) throw new Error(`技能包文件数不能超过 ${MAX_ENTRIES}`);
  const files: SkillFile[] = [];
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (pointer + 46 > buffer.length || buffer.readUInt32LE(pointer) !== 0x02014b50) throw new Error('技能包目录损坏');
    const method = buffer.readUInt16LE(pointer + 10);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const uncompressedSize = buffer.readUInt32LE(pointer + 24);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const rawName = buffer.subarray(pointer + 46, pointer + 46 + nameLength).toString('utf8');
    pointer += 46 + nameLength + extraLength + commentLength;
    if (rawName.endsWith('/')) continue;
    if (uncompressedSize > MAX_FILE_BYTES) throw new Error(`技能包文件过大：${rawName}`);
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('技能包文件头损坏');
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    if (dataStart + compressedSize > buffer.length) throw new Error('技能包文件数据不完整');
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: MAX_FILE_BYTES });
    else throw new Error('技能包使用了不支持的压缩方式');
    if (data.length > MAX_FILE_BYTES) throw new Error(`技能包文件过大：${rawName}`);
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw new Error('技能包解压后不能超过 8MB');
    files.push({ path: safePath(rawName), data });
  }
  if (!files.length) throw new Error('技能包为空');
  return files;
}

export function parseFrontmatter(markdown: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const lines = match[1].split(/\r?\n/);
  const values: Record<string, string> = {};
  for (let index = 0; index < lines.length; index++) {
    const entry = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[index]);
    if (!entry) continue;
    const [, key, rawValue] = entry;
    if (rawValue === '|' || rawValue === '>') {
      const parts: string[] = [];
      while (index + 1 < lines.length && /^\s+/.test(lines[index + 1])) parts.push(lines[++index].trim());
      values[key] = parts.join(' ').trim();
    } else {
      values[key] = rawValue.trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return { ...(values.name ? { name: values.name } : {}), ...(values.description ? { description: values.description } : {}) };
}

export type ParsedSkillPackage = {
  name: string;
  description: string;
  instructions: string;
  manifest: SkillManifest;
  explicitManifest: boolean;
  files: SkillFile[];
};

export function parseSkillPackage(buffer: Buffer): ParsedSkillPackage {
  const archive = extractZip(buffer);
  const roots = archive.filter(file => path.posix.basename(file.path) === 'SKILL.md');
  if (roots.length !== 1) throw new Error('技能包必须包含且只包含一个 SKILL.md');
  const root = roots[0].path.slice(0, roots[0].path.length - 'SKILL.md'.length);
  const files = archive.filter(file => file.path.startsWith(root)).map(file => ({ path: file.path.slice(root.length), data: file.data }));
  const skillFile = files.find(file => file.path === 'SKILL.md');
  if (!skillFile) throw new Error('技能包缺少 SKILL.md');
  const instructions = skillFile.data.toString('utf8');
  const frontmatter = parseFrontmatter(instructions);
  const manifestFile = files.find(file => file.path === 'skill.json');
  let manifest: SkillManifest = skillManifestSchema.parse({});
  if (manifestFile) {
    let raw: unknown;
    try { raw = JSON.parse(manifestFile.data.toString('utf8')); }
    catch { throw new Error('skill.json 不是有效的 JSON'); }
    const parsed = skillManifestSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`skill.json 不符合契约：${parsed.error.issues[0]?.message ?? '无效配置'}`);
    manifest = parsed.data;
  }
  for (const capability of manifest.capabilities) {
    if (!capability.id || capability.type !== 'http-json') throw new Error('不支持的技能能力声明');
  }
  const name = manifest.name ?? frontmatter.name;
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name)) throw new Error('SKILL.md 或 skill.json 缺少合法的技能名称');
  return {
    name,
    description: frontmatter.description ?? manifest.description ?? '',
    instructions: instructions.slice(0, 128 * 1024),
    manifest: { ...manifest, name },
    explicitManifest: !!manifestFile,
    files,
  };
}

export function skillFilesRoot(dataDir: string, id: string) {
  return path.join(dataDir, 'skills', id);
}

export async function writeSkillFiles(dataDir: string, id: string, files: SkillFile[]) {
  const root = skillFilesRoot(dataDir, id);
  await rm(root, { recursive: true, force: true });
  for (const file of files) {
    const target = path.resolve(root, file.path);
    if (!target.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('技能包包含非法路径');
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, file.data, { mode: 0o600 });
  }
}

export async function removeSkillFiles(dataDir: string, id: string) {
  await rm(skillFilesRoot(dataDir, id), { recursive: true, force: true });
}

function matchesType(field: SkillInputField, value: SkillParamValue) {
  if (field.enum && !field.enum.some(item => item === value)) return false;
  if (field.type === 'string') return typeof value === 'string';
  if (field.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (field.type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  return typeof value === 'boolean';
}

export function validateSkillParams(skill: Pick<Skill, 'inputs'>, values: Record<string, SkillParamValue>, scope: 'environment' | 'query') {
  const fields = Object.entries(skill.inputs.properties).filter(([, field]) => field.scope === scope);
  const unknown = Object.keys(values).filter(key => !skill.inputs.properties[key] || skill.inputs.properties[key].scope !== scope);
  if (unknown.length) return `不支持的${scope === 'environment' ? '环境' : '查询'}参数：${unknown.join(', ')}`;
  for (const [key, field] of fields) {
    const value = values[key];
    if (value === undefined) {
      if (field.required && field.scope === 'environment') return `缺少必填参数：${field.title ?? key}`;
      continue;
    }
    if (!matchesType(field, value)) return `参数 ${field.title ?? key} 的取值类型或可选范围不合法`;
  }
  return undefined;
}

export function resolveSkillParams(skill: Pick<Skill, 'inputs'>, bound: Record<string, SkillParamValue>, query: Record<string, SkillParamValue> = {}) {
  const merged: Record<string, SkillParamValue> = {};
  const envValues: Record<string, SkillParamValue> = {};
  const queryValues: Record<string, SkillParamValue> = {};
  for (const [key, field] of Object.entries(skill.inputs.properties)) {
    if (field.scope === 'environment') {
      if (bound[key] !== undefined) { merged[key] = bound[key]; envValues[key] = bound[key]; }
      continue;
    }
    const value = query[key] ?? field.default;
    if (value === undefined) {
      if (field.required) return { ok: false as const, message: `缺少必填参数：${field.title ?? key}` };
      continue;
    }
    merged[key] = value;
    queryValues[key] = value;
  }
  const error = validateSkillParams(skill, envValues, 'environment') ?? validateSkillParams(skill, queryValues, 'query');
  return error ? { ok: false as const, message: error } : { ok: true as const, params: merged };
}
