import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.env.CODEAI_OPS_NODE_BIN || process.execPath;
const nodeVersion = (process.env.CODEAI_OPS_NODE_BIN
  ? execFileSync(nodeBin, ['-p', 'process.versions.node']).toString().trim()
  : process.versions.node);
const nodeMajor = Number(nodeVersion.split('.')[0]);
if (nodeMajor !== 22) {
  throw new Error(`打包要求 Node 22.x（当前 ${nodeVersion}：${nodeBin}）。请切换到 Node 22，或用 CODEAI_OPS_NODE_BIN 指定 Node 22 可执行文件。`);
}
console.log(`[build] using Node v${nodeVersion} (${nodeBin})`);
try {
  execFileSync(nodeBin, ['-e', "require('node:sea')"], { stdio: 'ignore' });
} catch {
  throw new Error(`Building the single-file binary requires a Node 22+ executable with node:sea (got ${nodeBin}). Set CODEAI_OPS_NODE_BIN to a Node 22+ binary.`);
}
const distSea = path.join(root, 'dist-sea');
const releaseDir = path.join(root, 'release');
const binName = process.env.CODEAI_OPS_BINARY_NAME || `ops-desk-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

/**
 * Linux 上 postject 的 wasm 实现处理数百 MB 的 SEA blob 会内存不足中止，这里直接按 Node 的 ELF
 * SEA 约定注入：把 blob 作为名为 NODE_SEA_BLOB 的 PT_NOTE 放进新增的只读 PT_LOAD 段，并打开 sentinel fuse。
 */
function injectSeaBlobElf(targetPath, blobPath) {
  const data = readFileSync(targetPath);
  const blob = readFileSync(blobPath);
  if (data.length < 0x40 || data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 2 || data[5] !== 1) {
    throw new Error('Expected a 64-bit little-endian ELF executable');
  }
  const fuse = Buffer.from(`${SENTINEL}:0`, 'latin1');
  const fuseIndex = data.indexOf(fuse);
  if (fuseIndex < 0) throw new Error(`Sentinel fuse ${SENTINEL} not found in ${targetPath}`);
  data.write(`${SENTINEL}:1`, fuseIndex, 'latin1');

  const phoff = Number(data.readBigUInt64LE(0x20));
  const phentsize = data.readUInt16LE(0x36);
  const phnum = data.readUInt16LE(0x38);
  if (phentsize !== 56) throw new Error(`Unsupported ELF64 program header size: ${phentsize}`);
  const phdrs = Array.from({ length: phnum }, (_, index) => {
    const offset = phoff + index * phentsize;
    return {
      type: data.readUInt32LE(offset),
      flags: data.readUInt32LE(offset + 4),
      offset: Number(data.readBigUInt64LE(offset + 8)),
      vaddr: Number(data.readBigUInt64LE(offset + 16)),
      paddr: Number(data.readBigUInt64LE(offset + 24)),
      filesz: Number(data.readBigUInt64LE(offset + 32)),
      memsz: Number(data.readBigUInt64LE(offset + 40)),
      align: Number(data.readBigUInt64LE(offset + 48)),
    };
  });
  const firstLoad = phdrs.find(phdr => phdr.type === 1);
  if (!firstLoad) throw new Error('ELF has no PT_LOAD segment');
  const base = firstLoad.vaddr - firstLoad.offset;
  const alignUp = (value, alignment) => Math.ceil(value / alignment) * alignment;

  const name = Buffer.from('NODE_SEA_BLOB\0', 'latin1');
  const noteHeader = Buffer.alloc(12);
  noteHeader.writeUInt32LE(name.length, 0);
  noteHeader.writeUInt32LE(blob.length, 4);
  const noteHead = Buffer.concat([noteHeader, name]);
  const note = Buffer.concat([
    noteHead,
    Buffer.alloc(alignUp(noteHead.length, 4) - noteHead.length),
    blob,
    Buffer.alloc(alignUp(blob.length + 4, 4) - blob.length),
  ]);

  const regionOffset = alignUp(data.length, 0x1000);
  const regionVaddr = base + regionOffset;
  const newPhnum = phnum + 2;
  const phdrTableSize = newPhnum * phentsize;
  const noteOffset = regionOffset + alignUp(phdrTableSize, 0x1000);
  const regionSize = noteOffset + note.length - regionOffset;
  for (const phdr of phdrs) {
    if (phdr.type !== 6) continue; // PT_PHDR 指向搬移后的程序头表
    phdr.offset = regionOffset;
    phdr.vaddr = regionVaddr;
    phdr.paddr = regionVaddr;
    phdr.filesz = phdrTableSize;
    phdr.memsz = phdrTableSize;
    phdr.align = 8;
  }
  const noteVaddr = regionVaddr + (noteOffset - regionOffset);
  phdrs.push({ type: 1, flags: 4, offset: regionOffset, vaddr: regionVaddr, paddr: regionVaddr, filesz: regionSize, memsz: regionSize, align: 0x1000 });
  phdrs.push({ type: 4, flags: 4, offset: noteOffset, vaddr: noteVaddr, paddr: noteVaddr, filesz: note.length, memsz: note.length, align: 4 });
  const serialize = phdr => {
    const buffer = Buffer.alloc(phentsize);
    buffer.writeUInt32LE(phdr.type, 0);
    buffer.writeUInt32LE(phdr.flags, 4);
    buffer.writeBigUInt64LE(BigInt(phdr.offset), 8);
    buffer.writeBigUInt64LE(BigInt(phdr.vaddr), 16);
    buffer.writeBigUInt64LE(BigInt(phdr.paddr), 24);
    buffer.writeBigUInt64LE(BigInt(phdr.filesz), 32);
    buffer.writeBigUInt64LE(BigInt(phdr.memsz), 40);
    buffer.writeBigUInt64LE(BigInt(phdr.align), 48);
    return buffer;
  };
  const out = Buffer.concat([
    data,
    Buffer.alloc(regionOffset - data.length),
    ...phdrs.map(serialize),
    Buffer.alloc(noteOffset - (regionOffset + phdrTableSize)),
    note,
  ]);
  out.writeBigUInt64LE(BigInt(regionOffset), 0x20);
  out.writeUInt16LE(newPhnum, 0x38);
  writeFileSync(targetPath, out);
}

rmSync(distSea, { recursive: true, force: true });
mkdirSync(distSea, { recursive: true });
mkdirSync(releaseDir, { recursive: true });

console.log('[1/5] vite build');
execFileSync(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: root, stdio: 'inherit' });

console.log('[2/5] esbuild server bundle');
const bundlePath = path.join(distSea, 'server.cjs');
await build({
  entryPoints: [path.join(root, 'src/server/main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: bundlePath,
  external: ['cpu-features'],
  banner: { js: 'globalThis.__opsImportMetaUrl = require("node:url").pathToFileURL(process.execPath).href;' },
  define: { 'import.meta.url': '__opsImportMetaUrl' },
  logLevel: 'warning',
});

console.log('[3/5] collect SEA assets');
const assets = {};
const addFile = (key, file) => { assets[key] = file; };
const walk = (dir, keyPrefix) => {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const key = `${keyPrefix}/${name}`;
    if (statSync(full).isDirectory()) walk(full, key);
    else addFile(key, full);
  }
};
walk(path.join(root, 'public-build'), 'web');

const sdkPkg = JSON.parse(readFileSync(path.join(root, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8'));
const claudeJsPath = process.env.CODEAI_OPS_CLAUDE_JS;
const claudeNodePath = process.env.CODEAI_OPS_CLAUDE_NODE;
if (claudeJsPath) {
  if (!claudeNodePath) throw new Error('CODEAI_OPS_CLAUDE_JS requires CODEAI_OPS_CLAUDE_NODE');
  const nodeBuf = readFileSync(claudeNodePath);
  const cliBuf = readFileSync(claudeJsPath);
  const digest = createHash('sha256').update(nodeBuf).update(cliBuf).digest('hex');
  const digestPath = path.join(distSea, 'claude.sha256');
  const modePath = path.join(distSea, 'claude-mode');
  const jsDir = path.join(distSea, 'claude-js');
  mkdirSync(jsDir, { recursive: true });
  writeFileSync(path.join(jsDir, 'node.gz'), gzipSync(nodeBuf));
  writeFileSync(path.join(jsDir, 'cli.js.gz'), gzipSync(cliBuf));
  writeFileSync(digestPath, digest);
  writeFileSync(modePath, 'js');
  addFile('sdk/claude-node.gz', path.join(jsDir, 'node.gz'));
  addFile('sdk/claude-cli.js.gz', path.join(jsDir, 'cli.js.gz'));
  addFile('sdk/claude.sha256', digestPath);
  addFile('sdk/claude-mode', modePath);
  console.log(`[3/5] embedded Claude Code JS CLI ${claudeJsPath} with Node runtime ${claudeNodePath}`);
} else {
  const platformPkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const claudeBinary = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const sdkDir = realpathSync(path.join(root, 'node_modules/@anthropic-ai/claude-agent-sdk'));
  const sdkRequire = createRequire(path.join(sdkDir, 'sdk.mjs'));
  const exactEntry = `${platformPkg.replace('/', '+')}@${sdkPkg.version}`;
  const store = path.join(root, 'node_modules/.pnpm');
  const storeCandidates = existsSync(store)
    ? readdirSync(store)
        .filter(entry => entry === exactEntry || entry.startsWith(`${exactEntry}_`))
        .map(entry => path.join(store, entry, 'node_modules', ...platformPkg.split('/'), claudeBinary))
    : [];
  const claudeCandidates = [
    (() => { try { return sdkRequire.resolve(`${platformPkg}/${claudeBinary}`); } catch { return undefined; } })(),
    path.join(root, 'node_modules', ...platformPkg.split('/'), claudeBinary),
    ...storeCandidates,
  ].filter(Boolean);
  const claudePath = claudeCandidates.find(candidate => existsSync(candidate));
  if (!claudePath) {
    throw new Error(`${platformPkg}@${sdkPkg.version} native CLI not found. Run pnpm install without --omit=optional.`);
  }
  const claudeDigest = createHash('sha256').update(readFileSync(claudePath)).digest('hex');
  const digestPath = path.join(distSea, 'claude.sha256');
  writeFileSync(digestPath, claudeDigest);
  addFile('sdk/claude', claudePath);
  addFile('sdk/claude.sha256', digestPath);
  console.log(`[3/5] embedded Claude Code ${sdkPkg.claudeCodeVersion ?? 'unknown'} (SDK ${sdkPkg.version}) from ${path.relative(root, claudePath)}`);
}

const cbmBinary = process.platform === 'win32' ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp';
const cbmPath = path.join(root, 'resources/codebase', cbmBinary);
if (existsSync(cbmPath)) {
  const gzDir = path.join(distSea, 'cbm');
  mkdirSync(gzDir, { recursive: true });
  const gzPath = path.join(gzDir, `${cbmBinary}.gz`);
  writeFileSync(gzPath, gzipSync(readFileSync(cbmPath)));
  addFile(`resources/codebase/${cbmBinary}.gz`, gzPath);
  console.log(`[3/5] embedded CBM binary (${Math.round(statSync(gzPath).size / 1024 / 1024)} MB compressed)`);
} else {
  console.warn('[warn] resources/codebase CBM binary not found; run pnpm prepare-cbm to embed graph indexing');
}

const seaConfigPath = path.join(distSea, 'sea-config.json');
writeFileSync(seaConfigPath, JSON.stringify({
  main: bundlePath,
  output: path.join(distSea, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets,
}, null, 2));

console.log('[4/5] generate SEA blob');
execFileSync(nodeBin, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

console.log('[5/5] inject blob into binary');
const binPath = path.join(releaseDir, binName);
copyFileSync(nodeBin, binPath);
if (process.platform === 'linux') {
  injectSeaBlobElf(binPath, path.join(distSea, 'sea-prep.blob'));
} else {
  if (process.platform === 'darwin') {
    try { execFileSync('codesign', ['--remove-signature', binPath], { stdio: 'ignore' }); } catch { /* unsigned node builds */ }
  }
  execFileSync(nodeBin, [
    path.join(root, 'node_modules/postject/dist/cli.js'),
    binPath, 'NODE_SEA_BLOB', path.join(distSea, 'sea-prep.blob'),
    '--sentinel-fuse', SENTINEL,
    ...(process.platform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : []),
  ], { stdio: 'inherit' });
  if (process.platform === 'darwin') {
    try { execFileSync('codesign', ['--sign', '-', binPath], { stdio: 'inherit' }); } catch { /* ad-hoc signing is best effort */ }
  }
}
if (process.platform !== 'win32') chmodSync(binPath, 0o755);
console.log(`Binary ready: ${binPath}`);
