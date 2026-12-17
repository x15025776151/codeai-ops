import { spawn } from 'node:child_process';
import path from 'node:path';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { SecretStore } from './collectors/connection.js';
import { assetBuffer } from './assets.js';
import { log } from './log.js';

/** 无系统密钥库（Linux）或系统工具不可用时的降级存储：仅当前用户可读的 JSON 文件。 */
export function fileSecretStore(filePath: string): SecretStore {
  const read = async (): Promise<Record<string, string>> => {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
    } catch { return {}; }
  };
  const write = async (values: Record<string, string>) => {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(values, null, 2), { mode: 0o600 });
    await rename(temp, filePath);
  };
  return {
    get: async id => {
      const values = await read();
      if (!(id in values)) throw new Error('Secret not found');
      return values[id];
    },
    set: async (id, value) => { const values = await read(); values[id] = value; await write(values); },
    delete: async id => { const values = await read(); if (!(id in values)) return; delete values[id]; await write(values); },
  };
}

async function writeMaterializedAsset(key: string, target: string) {
  const content = await assetBuffer(key);
  if (!content) throw new Error(`Missing embedded asset: ${key}`);
  await writeFile(target, content);
}

export function createSecrets(dataDir: string): SecretStore {
  if (process.platform === 'darwin') {
    const helper = path.join(dataDir, 'ops-keychain');
    const source = path.join(dataDir, 'keychain.swift');
    const invoke = (action: string, id: string, value = '') => new Promise<string>((resolve, reject) => {
      const child = spawn(helper, [action, id], { timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.on('data', (data: Buffer) => { output += data.toString('ascii'); });
      child.stdin.on('error', () => undefined);
      child.on('error', () => reject(new Error('Credential helper unavailable')));
      child.on('close', code => code === 0 ? resolve(Buffer.from(output.trim(), 'base64').toString('utf8')) : reject(new Error('System credential operation failed')));
      child.stdin.end(Buffer.from(value).toString('base64'));
    });
    let compiling: Promise<void> | undefined;
    const ensureHelper = async () => {
      try { await access(helper); return; } catch { /* build the local system-keychain helper */ }
      compiling ??= (async () => {
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        await writeMaterializedAsset('native/keychain.swift', source);
        await new Promise<void>((resolve, reject) => {
          const child = spawn('xcrun', ['swiftc', '-O', source, '-o', helper], { timeout: 60_000, windowsHide: true, stdio: 'ignore' });
          child.once('error', () => reject(new Error('Could not build the macOS Keychain helper')));
          child.once('close', code => code === 0 ? resolve() : reject(new Error('Could not build the macOS Keychain helper')));
        });
      })();
      await compiling;
    };
    const fileFallback = () => fileSecretStore(path.join(dataDir, 'secrets.json'));
    return {
      get: async id => {
        try { await ensureHelper(); return await invoke('get', id); }
        catch (error) {
          if (error instanceof Error && error.message === 'System credential operation failed') {
            const stored = await fileFallback().get(id).catch(() => undefined);
            if (stored !== undefined) return stored;
            throw error;
          }
          return fileFallback().get(id);
        }
      },
      set: async (id, value) => {
        try { await ensureHelper(); await invoke('set', id, value); }
        catch {
          log('warn', 'secrets.fallback', { detail: 'macOS keychain unavailable; storing credentials in secrets.json (0600)' });
          await fileFallback().set(id, value);
        }
      },
      delete: async id => {
        try { await ensureHelper(); await invoke('delete', id); }
        catch { await fileFallback().delete(id).catch(() => undefined); }
      },
    };
  }
  if (process.platform === 'win32') {
    const script = path.join(dataDir, 'cred.ps1');
    const invoke = (action: string, id: string, value = '') => new Promise<string>((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, action, id], { timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.on('data', (data: Buffer) => { output += data.toString('ascii'); });
      child.stdin.on('error', () => undefined);
      child.on('error', () => reject(new Error('Credential helper unavailable')));
      child.on('close', code => code === 0 ? resolve(Buffer.from(output.trim(), 'base64').toString('utf8')) : reject(new Error('System credential operation failed')));
      child.stdin.end(Buffer.from(value).toString('base64'));
    });
    const ready = mkdir(dataDir, { recursive: true, mode: 0o700 }).then(() => writeMaterializedAsset('native/cred.ps1', script));
    return {
      get: async id => { await ready; return invoke('get', id); },
      set: async (id, value) => { await ready; await invoke('set', id, value); },
      delete: async id => { await ready; await invoke('delete', id); },
    };
  }
  return fileSecretStore(path.join(dataDir, 'secrets.json'));
}
