param(
  [string]$Path,
  [string]$ListFile
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class StewardRecycleBin
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHFILEOPSTRUCT
    {
        public IntPtr hwnd;
        public uint wFunc;
        [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
        [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
        public ushort fFlags;
        [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;
        public IntPtr hNameMappings;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHFileOperation(ref SHFILEOPSTRUCT lpFileOp);

    public static int MoveToRecycleBin(string path)
    {
        SHFILEOPSTRUCT op = new SHFILEOPSTRUCT();
        op.hwnd = IntPtr.Zero;
        op.wFunc = 3; // FO_DELETE
        op.pFrom = path + "\0";
        op.pTo = null;
        // FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI
        op.fFlags = 0x0004 | 0x0010 | 0x0040 | 0x0400;
        int result = SHFileOperation(ref op);
        if (result != 0) return result;
        if (op.fAnyOperationsAborted) return 0x10000;
        return 0;
    }
}
"@

$paths = @()
if ($ListFile) {
  $rawList = Get-Content -LiteralPath $ListFile -Raw -Encoding UTF8
  $parsedList = $rawList | ConvertFrom-Json
  foreach ($item in @($parsedList)) {
    if ($null -ne $item) {
      $entry = [string]$item
      if ($entry -ne '') { $paths += $entry }
    }
  }
} elseif ($Path) {
  $paths = @($Path)
} else {
  throw 'missing -Path or -ListFile'
}

$results = @()
foreach ($p in $paths) {
  if (-not [System.IO.File]::Exists($p)) {
    $results += @{ path = $p; ok = $false; error = 'file does not exist' }
    continue
  }
  try {
    $code = [StewardRecycleBin]::MoveToRecycleBin($p)
    if ($code -ne 0) { throw ('SHFileOperation failed: ' + $code) }
    if ([System.IO.File]::Exists($p)) { throw 'file is still present after recycle operation' }
    $results += @{ path = $p; ok = $true; error = '' }
  } catch {
    $results += @{ path = $p; ok = $false; error = [string]$_.Exception.Message }
  }
}

if ($ListFile) {
  ConvertTo-Json -InputObject @($results) -Compress
} else {
  $first = $results[0]
  if (-not $first.ok) { throw $first.error }
  Write-Output 'ok'
}
