import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DirectoryListing } from '../shared/directoryBrowser.js';

/** Windows 返回存在的盘符根目录，其他平台返回文件系统根目录。 */
export function directoryRoots(): string[] {
  if (process.platform !== 'win32') return ['/'];
  return Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:\\`).filter(root => existsSync(root));
}

/** 列出服务器本机上指定目录的直接子目录（默认用户主目录）。 */
export async function listDirectory(inputPath?: string): Promise<DirectoryListing> {
  const resolved = path.resolve(inputPath?.trim() || os.homedir());
  const entries = await readdir(resolved, { withFileTypes: true });
  const directories = entries
    .filter(entry => entry.isDirectory())
    .map(entry => ({ name: entry.name, path: path.join(resolved, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const parent = path.dirname(resolved);
  return { path: resolved, parent: parent === resolved ? null : parent, directories, roots: directoryRoots() };
}
