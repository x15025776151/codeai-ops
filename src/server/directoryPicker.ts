import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * 调起系统目录选择器。用户取消或选择器异常返回 undefined；
 * 选择器缺失（ENOENT）/ 输出过长（ERR_CHILD_PROCESS_STDIO_MAXBUFFER）以带 code 的 Error 抛出，由调用方映射状态码。
 */
export async function pickDirectory(prompt: string): Promise<string | undefined> {
  try {
    let selectedPath = '';
    if (process.platform === 'darwin') {
      const result = await execFileAsync('osascript', ['-e', `POSIX path of (choose folder with prompt "${prompt}")`], { timeout: 120_000, maxBuffer: 16_384 });
      selectedPath = result.stdout.trim().replace(/\/$/, '');
    } else if (process.platform === 'win32') {
      const script = `Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = "${prompt}"; if ($dialog.ShowDialog() -eq "OK") { $dialog.SelectedPath }`;
      const result = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 120_000, maxBuffer: 16_384, windowsHide: true });
      selectedPath = result.stdout.trim();
    } else {
      const result = await execFileAsync('zenity', ['--file-selection', '--directory', `--title=${prompt}`], { timeout: 120_000, maxBuffer: 16_384 });
      selectedPath = result.stdout.trim();
    }
    return selectedPath || undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw Object.assign(new Error('目录选择器返回内容过长'), { code });
    if (code === 'ENOENT') throw Object.assign(new Error('当前系统未安装可用的目录选择器'), { code });
    return undefined;
  }
}
