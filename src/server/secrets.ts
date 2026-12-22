import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import type { SecretStore } from './collectors/connection.js';
import { readLegacySystemSecret } from './systemCredentials.js';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const KEY_FILE = 'secret.key';
const SECRETS_FILE = 'secrets.json';
const KEY_MISSING_ERROR = '凭据密钥缺失，无法解密已保存凭据，请重新填写相关凭据';
const DECRYPT_ERROR = '已保存的凭据无法解密（密钥不匹配或文件损坏）';

type EncryptedEntry = { iv: string; tag: string; data: string };
type SecretsFile = { version: 2; entries: Record<string, EncryptedEntry> };
/** 旧版本明文格式：{ "<id>": "<value>" }；读取兼容，下次写入时整体迁移为加密格式。 */
type LegacySecretsFile = Record<string, string>;
type ReadResult = { format: 'v2'; entries: Record<string, EncryptedEntry> } | { format: 'legacy'; plain: LegacySecretsFile } | { format: 'empty' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isEncryptedEntry(value: unknown): value is EncryptedEntry {
  return isPlainObject(value) && typeof value.iv === 'string' && typeof value.tag === 'string' && typeof value.data === 'string';
}

function encryptValue(key: Buffer, id: string, value: string): EncryptedEntry {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(id, 'utf8'));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptValue(key: Buffer, id: string, entry: EncryptedEntry): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
    decipher.setAAD(Buffer.from(id, 'utf8'));
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(DECRYPT_ERROR);
  }
}

/** 数据目录内的加密凭据存储：secret.key 保存随机主密钥（0600），secrets.json 保存 AES-256-GCM 密文条目（AAD 绑定凭据 id）。 */
export function encryptingSecretStore(
  dataDir: string,
  readLegacy: (dataDir: string, id: string) => Promise<string | undefined> = readLegacySystemSecret,
): SecretStore {
  const secretsPath = path.join(dataDir, SECRETS_FILE);
  const keyPath = path.join(dataDir, KEY_FILE);
  let queue: Promise<unknown> = Promise.resolve();

  const readState = async (): Promise<ReadResult> => {
    let raw: string;
    try { raw = await readFile(secretsPath, 'utf8'); } catch { return { format: 'empty' }; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return { format: 'empty' }; }
    if (!isPlainObject(parsed)) return { format: 'empty' };
    if (parsed.version === 2 && isPlainObject(parsed.entries)) {
      const entries: Record<string, EncryptedEntry> = {};
      for (const [id, entry] of Object.entries(parsed.entries)) if (isEncryptedEntry(entry)) entries[id] = entry;
      return { format: 'v2', entries };
    }
    const plain: LegacySecretsFile = {};
    for (const [id, value] of Object.entries(parsed)) if (typeof value === 'string') plain[id] = value;
    return { format: 'legacy', plain };
  };

  const readKey = async (): Promise<Buffer | undefined> => {
    try {
      const decoded = Buffer.from((await readFile(keyPath, 'utf8')).trim(), 'base64');
      return decoded.length === KEY_BYTES ? decoded : undefined;
    } catch { return undefined; }
  };

  const ensureKey = async (): Promise<Buffer> => {
    const existing = await readKey();
    if (existing) return existing;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const generated = randomBytes(KEY_BYTES);
    const handle = await open(keyPath, 'wx', 0o600);
    try { await handle.writeFile(generated.toString('base64')); }
    finally { await handle.close(); }
    return generated;
  };

  /** 写操作需要的主密钥：已有密文条目但缺少密钥时抛错，不静默重建混淆旧数据。 */
  const requireKey = async (state: ReadResult): Promise<Buffer> => {
    if (state.format !== 'v2' || !Object.keys(state.entries).length) return ensureKey();
    const key = await readKey();
    if (!key) throw new Error(KEY_MISSING_ERROR);
    return key;
  };

  const writeFileAtomic = async (file: SecretsFile) => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const temp = `${secretsPath}.${randomUUID()}.tmp`;
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(file, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temp, secretsPath);
  };

  /** 把当前状态展开为可修改的 v2 条目集合（旧明文条目在此迁移加密），写回 secrets.json。 */
  const rewrite = async (state: ReadResult, mutate: (entries: Record<string, EncryptedEntry>, key: Buffer) => void) => {
    const key = await requireKey(state);
    const entries: Record<string, EncryptedEntry> = state.format === 'v2' ? { ...state.entries } : {};
    if (state.format === 'legacy') {
      for (const [id, value] of Object.entries(state.plain)) entries[id] = encryptValue(key, id, value);
    }
    mutate(entries, key);
    await writeFileAtomic({ version: 2, entries });
  };

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    get: async id => {
      const state = await readState();
      const missing = state.format === 'empty'
        || (state.format === 'legacy' ? !(id in state.plain) : !(id in state.entries));
      if (missing) {
        const legacy = await readLegacy(dataDir, id);
        if (legacy === undefined) throw new Error('Secret not found');
        await serialize(async () => {
          const fresh = await readState();
          await rewrite(fresh, (entries, key) => { entries[id] = encryptValue(key, id, legacy); });
        });
        return legacy;
      }
      if (state.format === 'legacy') return state.plain[id];
      const key = await readKey();
      if (!key) throw new Error(KEY_MISSING_ERROR);
      return decryptValue(key, id, state.entries[id]);
    },
    set: (id, value) => serialize(async () => {
      const state = await readState();
      await rewrite(state, (entries, key) => { entries[id] = encryptValue(key, id, value); });
    }),
    delete: id => serialize(async () => {
      const state = await readState();
      if (state.format === 'empty') return;
      if (state.format === 'legacy') {
        if (!(id in state.plain)) return;
        await rewrite(state, entries => { delete entries[id]; });
        return;
      }
      if (!(id in state.entries)) return;
      await rewrite(state, entries => { delete entries[id]; });
    }),
  };
}

export function createSecrets(dataDir: string): SecretStore {
  return encryptingSecretStore(dataDir);
}
