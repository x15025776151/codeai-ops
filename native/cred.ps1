param([string]$Action, [string]$Id)
$ErrorActionPreference = 'Stop'
Add-Type @'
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
    private static extern bool CredWrite(ref Credential credential, uint flags);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr pointer);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, uint type, uint flags);
    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr pointer);
    public static void Set(string target, byte[] bytes) {
        if (bytes.Length > 2560) throw new ArgumentException("Credential exceeds system limit");
        IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
        try {
            Marshal.Copy(bytes, 0, blob, bytes.Length);
            var credential = new Credential { Type = 1, TargetName = target, Persist = 2,
                BlobSize = (uint)bytes.Length, Blob = blob, UserName = "CodeAI Ops" };
            if (!CredWrite(ref credential, 0)) throw new System.ComponentModel.Win32Exception();
        } finally { Marshal.FreeHGlobal(blob); }
    }
    public static string Get(string target) {
        IntPtr pointer;
        if (!CredRead(target, 1, 0, out pointer)) throw new System.ComponentModel.Win32Exception();
        try {
            var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
            var bytes = new byte[credential.BlobSize];
            Marshal.Copy(credential.Blob, bytes, 0, bytes.Length);
            return Convert.ToBase64String(bytes);
        } finally { CredFree(pointer); }
    }
    public static void Delete(string target) {
        if (!CredDelete(target, 1, 0) && Marshal.GetLastWin32Error() != 1168)
            throw new System.ComponentModel.Win32Exception();
    }
}
'@
$target = "CodeAI Ops/$Id"
switch ($Action) {
  'get' { [Console]::WriteLine([OpsCredentials]::Get($target)) }
  'set' { [OpsCredentials]::Set($target, [Convert]::FromBase64String([Console]::In.ReadToEnd())) }
  'delete' { [OpsCredentials]::Delete($target) }
  default { exit 1 }
}
