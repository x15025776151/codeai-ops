#!/usr/bin/env node
// 一次性迁移：把旧版本存于系统钥匙串/凭据管理器的凭据导入数据目录加密存储（secrets.json + secret.key）。
// 用法：node --import tsx scripts/migrate-legacy-secrets.mjs
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { encryptingSecretStore } from '../src/server/secrets.ts';
import { readLegacySystemSecret } from '../src/server/systemCredentials.ts';
import { resolveDataDir } from '../src/server/storage.ts';
import { MODEL_SECRET_ID } from '../src/shared/envTransfer.ts';

const LEGACY_PROFILE_ID = 'default';
const secretIdOf = profileId => profileId === LEGACY_PROFILE_ID ? MODEL_SECRET_ID : `${MODEL_SECRET_ID}:${profileId}`;

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return undefined; }
}

async function collectTargets(dataDir) {
  const targets = [];
  const seen = new Set();
  const add = (id, label) => { if (id && !seen.has(id)) { seen.add(id); targets.push({ id, label }); } };

  const modelConfig = await readJson(path.join(dataDir, 'model-config.json'));
  if (modelConfig && Array.isArray(modelConfig.profiles)) {
    for (const profile of modelConfig.profiles) add(secretIdOf(profile.id), `model:${profile.name || profile.id}`);
  } else if (modelConfig && typeof modelConfig.model === 'string') {
    add(MODEL_SECRET_ID, `model:${modelConfig.provider || modelConfig.model}`);
  }

  const state = await readJson(path.join(dataDir, 'state.json'));
  for (const project of state?.projects ?? []) {
    for (const resource of project.resources ?? []) {
      add(resource.id, `${resource.kind}:${resource.name || resource.id}@${project.name || project.id}`);
    }
  }

  const lab = await readJson(path.join(dataDir, 'test-environment', 'environment.json'));
  for (const resource of lab?.resources ?? []) {
    add(resource.id, `lab ${resource.kind}:${resource.name || resource.id}`);
  }
  add('test-environment:db', 'lab credential:DB_PASSWORD');
  add('test-environment:redis', 'lab credential:REDIS_PASSWORD');
  add('test-environment:ssh', 'lab credential:SSH_PASSWORD');
  add('test-environment:control', 'lab credential:CONTROL_TOKEN');
  return targets;
}

async function existingSecretIds(dataDir) {
  const parsed = await readJson(path.join(dataDir, 'secrets.json'));
  if (!parsed || typeof parsed !== 'object') return new Set();
  if (parsed.version === 2 && parsed.entries && typeof parsed.entries === 'object') return new Set(Object.keys(parsed.entries));
  return new Set(Object.keys(parsed));
}

async function main() {
  const { dir } = await resolveDataDir();
  const store = encryptingSecretStore(dir, readLegacySystemSecret);
  const existing = await existingSecretIds(dir);
  const targets = await collectTargets(dir);
  console.log(`Data dir: ${dir}`);
  console.log(`Found ${targets.length} credential id(s).\n`);
  const counts = { migrated: 0, 'already-saved': 0, 'not-found': 0 };
  for (const { id, label } of targets) {
    let status;
    if (existing.has(id)) {
      status = 'already-saved';
    } else {
      const legacy = await readLegacySystemSecret(dir, id);
      if (legacy === undefined) status = 'not-found';
      else { await store.set(id, legacy); status = 'migrated'; }
    }
    counts[status]++;
    console.log(`${status.padEnd(14)} ${label}  (${id})`);
  }
  console.log(`\nSummary: migrated ${counts.migrated}, already-saved ${counts['already-saved']}, not-found ${counts['not-found']}`);
  if (counts['not-found']) console.log('not-found 项在旧系统凭据中也不存在：可能是无需密码的资源，或需在页面重新填写凭据。');
}

main().catch(error => { console.error(error); process.exit(1); });
