// 准备当前平台的 codebase-memory-mcp 二进制到 resources/codebase/（默认 gitignore），供开发模式直接复用及打包时内嵌。
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.env.CBM_VERSION || 'v0.13.0';
const base = (process.env.CBM_DOWNLOAD_BASE || 'https://github.com/DeusData/codebase-memory-mcp/releases/download').replace(/\/+$/, '');
const platforms = {
  'darwin-x64': { archive: 'codebase-memory-mcp-darwin-amd64', ext: 'tar.gz', bin: 'codebase-memory-mcp' },
  'darwin-arm64': { archive: 'codebase-memory-mcp-darwin-arm64', ext: 'tar.gz', bin: 'codebase-memory-mcp' },
  'linux-x64': { archive: 'codebase-memory-mcp-linux-amd64', ext: 'tar.gz', bin: 'codebase-memory-mcp' },
  'linux-arm64': { archive: 'codebase-memory-mcp-linux-arm64', ext: 'tar.gz', bin: 'codebase-memory-mcp' },
  'win32-x64': { archive: 'codebase-memory-mcp-windows-amd64', ext: 'zip', bin: 'codebase-memory-mcp.exe' },
};
const spec = platforms[`${process.platform}-${process.arch}`];
if (!spec) {
  console.error(`不支持的平台/架构: ${process.platform}-${process.arch}`);
  process.exit(1);
}
const targetDir = path.join(root, 'resources/codebase');
const target = path.join(targetDir, spec.bin);
if (existsSync(target) && !process.argv.includes('--force')) {
  console.log(`已存在 ${path.relative(root, target)}，跳过（--force 重新下载）`);
  process.exit(0);
}
const variant = process.env.CBM_VARIANT === 'portable' ? '-portable' : '';
const url = `${base}/${version}/${spec.archive}${variant}.${spec.ext}`;
console.log(`下载 ${url}`);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ops-cbm-'));
try {
  const archive = path.join(tmp, `${spec.archive}.${spec.ext}`);
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`下载失败: HTTP ${response.status}`);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  if (spec.ext === 'tar.gz') execFileSync('tar', ['-xzf', archive, '-C', tmp], { stdio: 'inherit' });
  else execFileSync('unzip', ['-o', '-q', archive, '-d', tmp], { stdio: 'inherit' });
  const extracted = path.join(tmp, spec.bin);
  if (!existsSync(extracted)) throw new Error(`压缩包内未找到 ${spec.bin}`);
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(extracted, target);
  if (process.platform !== 'win32') chmodSync(target, 0o755);
  console.log(`已准备 ${path.relative(root, target)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
