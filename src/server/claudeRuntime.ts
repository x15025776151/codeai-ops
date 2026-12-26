import { access, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

const gunzipAsync = promisify(gunzip);

/** 同一 target + digest 的并发释放共享一次执行，避免并行诊断同时写同一临时文件。 */
const inflightExtraction = new Map<string, Promise<string | undefined>>();
function dedupeExtraction(key: string, extract: () => Promise<string | undefined>): Promise<string | undefined> {
  const running = inflightExtraction.get(key);
  if (running) return running;
  const task = extract().finally(() => { inflightExtraction.delete(key); });
  inflightExtraction.set(key, task);
  return task;
}

/** 将内嵌的 Claude CLI 释放到数据目录；内容摘要变化时覆盖旧文件，保证单文件升级后切换新版。 */
export async function ensureExtractedClaudeCli(
  dataDir: string,
  expectedDigest: string,
  loadContent: () => Promise<Buffer | undefined>,
): Promise<string | undefined> {
  const runtimeDir = path.join(dataDir, 'runtime');
  const target = path.join(runtimeDir, process.platform === 'win32' ? 'claude.exe' : 'claude');
  return dedupeExtraction(`${target}:${expectedDigest}`, async () => {
    const marker = `${target}.sha256`;
    try {
      if ((await readFile(marker, 'utf8')).trim() === expectedDigest) {
        await access(target);
        return target;
      }
    } catch { /* stale or missing, re-extract below */ }
    const content = await loadContent();
    if (!content) return undefined;
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, content, { mode: 0o755 });
    if (process.platform !== 'win32') await chmod(temp, 0o755);
    await rename(temp, target);
    await writeFile(marker, expectedDigest);
    return target;
  });
}

/**
 * 将内嵌的 JS 版 Claude Code CLI 与 Node 运行时释放到数据目录：`claude-node`、`claude-cli.js`
 * 与启动二者的 `claude` 包装脚本；内容摘要变化时整体覆盖。
 */
export async function ensureExtractedClaudeJsCli(
  dataDir: string,
  expectedDigest: string,
  loadNodeGz: () => Promise<Buffer | undefined>,
  loadCliGz: () => Promise<Buffer | undefined>,
): Promise<string | undefined> {
  const runtimeDir = path.join(dataDir, 'runtime');
  const target = path.join(runtimeDir, 'claude');
  return dedupeExtraction(`${target}:${expectedDigest}`, async () => {
    const marker = `${target}.sha256`;
    const nodePath = path.join(runtimeDir, 'claude-node');
    const cliPath = path.join(runtimeDir, 'claude-cli.js');
    try {
      if ((await readFile(marker, 'utf8')).trim() === expectedDigest) {
        await access(target);
        await access(nodePath);
        await access(cliPath);
        return target;
      }
    } catch { /* stale or missing, re-extract below */ }
    const [nodeGz, cliGz] = await Promise.all([loadNodeGz(), loadCliGz()]);
    if (!nodeGz || !cliGz) return undefined;
    const [node, cli] = await Promise.all([gunzipAsync(nodeGz), gunzipAsync(cliGz)]);
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const writeAtomic = async (file: string, data: Buffer | string, mode: number) => {
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, data, { mode });
      await chmod(temp, mode);
      await rename(temp, file);
    };
    await writeAtomic(nodePath, node, 0o755);
    await writeAtomic(cliPath, cli, 0o644);
    await writeAtomic(target, '#!/bin/sh\nexec "$(dirname "$0")/claude-node" "$(dirname "$0")/claude-cli.js" "$@"\n', 0o755);
    await writeFile(marker, expectedDigest);
    return target;
  });
}
