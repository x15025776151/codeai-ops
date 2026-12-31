#!/usr/bin/env node
/**
 * 构建并打包 @codeai/ops-desk 嵌入式依赖包（codeai-ops-desk-<version>.tgz），
 * 供 codeai-web-cc 通过 vendor/ops-desk/ 单向同步消费，彻底避免源码分叉。
 *
 * 用法：
 *   node scripts/pack-embed.mjs [--out-dir <dir>]
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const outDirIdx = args.indexOf('--out-dir');
const outDir = outDirIdx >= 0 && args[outDirIdx + 1]
  ? path.resolve(args[outDirIdx + 1])
  : path.join(ROOT, 'release');

const rootPkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
const version = rootPkg.version || '1.0.0';

// 1. 清理并编译 dist-embed（含 .js 与 .d.ts）
const distEmbed = path.join(ROOT, 'dist-embed');
await rm(distEmbed, { recursive: true, force: true });
execFileSync('pnpm', ['exec', 'tsc', '-p', 'tsconfig.embed.json'], { cwd: ROOT, stdio: 'inherit' });

// 2. 在临时目录组装干净的 @codeai/ops-desk 发布包（零测试、零 SEA、零 Docker 夹具）
const stage = await mkdtemp(path.join(os.tmpdir(), 'ops-desk-pack-'));
try {
  await cp(distEmbed, path.join(stage, 'dist'), { recursive: true });
  const pkgJson = {
    name: '@codeai/ops-desk',
    version,
    type: 'module',
    description: 'Embeddable Ops Desk kernel & React workspace built from ops-prototype',
    exports: {
      './server': {
        types: './dist/embed/server.d.ts',
        import: './dist/embed/server.js',
      },
      './client': {
        types: './dist/embed/client.d.ts',
        import: './dist/embed/client.js',
      },
      './shared': {
        types: './dist/embed/shared.d.ts',
        import: './dist/embed/shared.js',
      },
      './locales': {
        types: './dist/embed/locales.d.ts',
        import: './dist/embed/locales.js',
      },
    },
    files: ['dist'],
    // 运行时核心依赖全部由宿主（codeai-web-cc）按端（server / client）各自提供，
    // 统一声明为 optional peerDependencies，既避免 client 安装服务端包（如 @codeai/agent-runtime），
    // 也保证宿主单例共享（zod / react / i18next）。
    peerDependencies: {
      '@codeai/agent-core': '*',
      '@codeai/agent-runtime': '*',
      '@dagrejs/dagre': '*',
      '@xyflow/react': '*',
      express: '^5.0.0',
      i18next: '*',
      ioredis: '*',
      kafkajs: '*',
      'lucide-react': '*',
      mysql2: '*',
      pg: '*',
      react: '^19.0.0',
      'react-dom': '^19.0.0',
      'react-i18next': '*',
      'react-markdown': '*',
      'remark-gfm': '*',
      ssh2: '*',
      zod: '^4.0.0',
    },
    peerDependenciesMeta: Object.fromEntries(
      [
        '@codeai/agent-core',
        '@codeai/agent-runtime',
        '@dagrejs/dagre',
        '@xyflow/react',
        'express',
        'i18next',
        'ioredis',
        'kafkajs',
        'lucide-react',
        'mysql2',
        'pg',
        'react',
        'react-dom',
        'react-i18next',
        'react-markdown',
        'remark-gfm',
        'ssh2',
        'zod',
      ].map(name => [name, { optional: true }]),
    ),
  };
  await writeFile(path.join(stage, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf8');

  await mkdir(outDir, { recursive: true });
  execFileSync('pnpm', ['pack', '--pack-destination', outDir], { cwd: stage, stdio: 'inherit' });
  const packedFile = path.join(outDir, `codeai-ops-desk-${version}.tgz`);
  console.log(`\nPacked @codeai/ops-desk -> ${packedFile}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
