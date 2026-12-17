import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (() => {
  try { const url = import.meta.url; if (url) return path.dirname(fileURLToPath(url)); } catch { /* bundled cjs */ }
  return process.cwd();
})();
const repoRootDir = path.join(here, '../..');

type SeaModule = { isSea(): boolean; getAsset(key: string): ArrayBuffer | string };

let seaModule: SeaModule | undefined;
function sea(): SeaModule {
  if (seaModule) return seaModule;
  let url: string = path.join(here, 'index.js');
  try { const value = import.meta.url; if (value) url = value; } catch { /* bundled cjs */ }
  seaModule = createRequire(url)('node:sea') as SeaModule;
  return seaModule;
}

/** 打包为单文件二进制（Node SEA）时资源来自内嵌；普通运行时回退读取仓库文件。 */
export function isSeaMode() {
  try { return sea().isSea(); } catch { return false; }
}

export async function assetBuffer(key: string): Promise<Buffer | undefined> {
  if (isSeaMode()) {
    try {
      const value = sea().getAsset(key);
      return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(new Uint8Array(value));
    } catch { return undefined; }
  }
  const target = key.startsWith('web/')
    ? path.join(repoRootDir, 'public-build', key.slice('web/'.length))
    : key.startsWith('native/')
      ? path.join(repoRootDir, 'native', key.slice('native/'.length))
      : path.join(repoRootDir, key);
  try { return await readFile(target); } catch { return undefined; }
}
