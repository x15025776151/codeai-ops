import path from 'node:path';
import { spawn } from 'node:child_process';

const KEYCHAIN_SERVICE = 'com.codeai.ops-prototype';
const KEYCHAIN_HELPER = 'ops-keychain';
const WIN_TARGET_PREFIX = 'CodeAI Ops/';

function run(file: string, args: string[], timeout = 5000): Promise<{ code: number | null; stdout: string }> {
  return new Promise(resolve => {
    const child = spawn(file, args, { timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString('ascii'); });
    child.once('error', () => resolve({ code: null, stdout: '' }));
    child.once('close', code => resolve({ code, stdout }));
  });
}

const WIN_READ_SCRIPT = `Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OpsCredentials {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct Credential {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint BlobSize;
    public IntPtr Blob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr pointer);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr pointer);
  public static string Get(string target) {
    IntPtr pointer;
    if (!CredRead(target, 1, 0, out pointer)) return "";
    try {
      var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
      var bytes = new byte[credential.BlobSize];
      Marshal.Copy(credential.Blob, bytes, 0, bytes.Length);
      return Convert.ToBase64String(bytes);
    } finally { CredFree(pointer); }
  }
}
'@
$value = [OpsCredentials]::Get('__TARGET__');
if ($value) { [Console]::Write($value) }`;

async function readMac(dataDir: string, id: string): Promise<string | undefined> {
  const helper = path.join(dataDir, KEYCHAIN_HELPER);
  const viaHelper = await run(helper, ['get', id]);
  if (viaHelper.code === 0 && viaHelper.stdout.trim()) return Buffer.from(viaHelper.stdout.trim(), 'base64').toString('utf8');
  const viaSecurity = await run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', id, '-w']);
  if (viaSecurity.code === 0 && viaSecurity.stdout.trim()) return viaSecurity.stdout.replace(/\r?\n$/, '');
  return undefined;
}

async function readWindows(id: string): Promise<string | undefined> {
  const target = `${WIN_TARGET_PREFIX}${id}`.replace(/'/g, "''");
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_READ_SCRIPT.replace('__TARGET__', target)]);
  if (result.code === 0 && result.stdout.trim()) return Buffer.from(result.stdout.trim(), 'base64').toString('utf8');
  return undefined;
}

/** 旧版本把凭据存于系统钥匙串（macOS）或凭据管理器（Windows）；新版本只读数据目录加密存储，缺失时用此处一次性找回。 */
export async function readLegacySystemSecret(dataDir: string, id: string): Promise<string | undefined> {
  if (process.platform === 'darwin') return readMac(dataDir, id);
  if (process.platform === 'win32') return readWindows(id);
  return undefined;
}
