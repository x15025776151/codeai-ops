import { access, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** 将内嵌的 Claude CLI 释放到数据目录；内容摘要变化时覆盖旧文件，保证单文件升级后切换新版。 */
export async function ensureExtractedClaudeCli(
  dataDir: string,
  expectedDigest: string,
  loadContent: () => Promise<Buffer | undefined>,
): Promise<string | undefined> {
  const runtimeDir = path.join(dataDir, 'runtime');
  const target = path.join(runtimeDir, process.platform === 'win32' ? 'claude.exe' : 'claude');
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
}
