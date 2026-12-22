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
const binName = `ops-desk-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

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
if (process.platform !== 'win32') chmodSync(binPath, 0o755);
console.log(`Binary ready: ${binPath}`);
