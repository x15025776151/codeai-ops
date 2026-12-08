import { spawn } from 'node:child_process';
import path from 'node:path';
import { access } from 'node:fs/promises';
import type { SecretStore } from './connectors.js';

export function osSecrets(root: string, helperDirectory = root): SecretStore {
  const helper = path.join(helperDirectory, 'ops-keychain');
  const invoke = (action: string, id: string, value = '') => new Promise<string>((resolve, reject) => {
    const args = [action, id];
    const command = process.platform === 'darwin' ? helper : 'powershell.exe';
    const flags = process.platform === 'darwin' ? args : ['-NoProfile', '-NonInteractive', '-File', path.join(root, 'native', 'cred.ps1'), ...args];
    if (!['darwin', 'win32'].includes(process.platform)) { reject(new Error('System credential storage requires macOS or Windows')); return; }
    const child = spawn(command, flags, { timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', (data: Buffer) => { output += data.toString('ascii'); });
    child.stdin.on('error', () => undefined);
    child.on('error', () => reject(new Error('Credential helper unavailable')));
    child.on('close', code => code === 0 ? resolve(Buffer.from(output.trim(), 'base64').toString('utf8')) : reject(new Error('System credential operation failed')));
    child.stdin.end(Buffer.from(value).toString('base64'));
  });
  let compiling: Promise<void> | undefined;
  const ensureHelper = async () => {
    if (process.platform !== 'darwin') return;
    try { await access(helper); return; } catch { /* build the local system-keychain helper */ }
    compiling ??= new Promise<void>((resolve, reject) => {
      const child = spawn('xcrun', ['swiftc', '-O', path.join(root, 'native', 'keychain.swift'), '-o', helper], { timeout: 60_000, windowsHide: true, stdio: 'ignore' });
      child.once('error', () => reject(new Error('Could not build the macOS Keychain helper')));
      child.once('close', code => code === 0 ? resolve() : reject(new Error('Could not build the macOS Keychain helper')));
    });
    await compiling;
  };
  return {
    get: async id => { await ensureHelper(); return invoke('get', id); },
    set: async (id, value) => { await ensureHelper(); await invoke('set', id, value); },
    delete: async id => { await ensureHelper(); await invoke('delete', id); },
  };
}
