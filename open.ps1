param(
  [Parameter(Mandatory = $true)][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Path
)

# Open a folder, reveal a file in Explorer, or open a file with its default app.
# A folder goes through Start-Process -FilePath <dir> (ShellExecute); spawning
# explorer.exe directly leaves the new window behind the app so nothing seems to
# happen. Split-Path -LiteralPath does not accept -Parent/-Leaf, so use .NET.
# The window is then pulled to the front: a background child cannot normally take
# the foreground, so the ALT key trick unlocks SetForegroundWindow.

Add-Type -Namespace GhdOpen -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);
'@

function Focus-Window([System.IntPtr]$handle) {
  if ($handle -eq [System.IntPtr]::Zero) { return $false }
  try {
    [void][GhdOpen.Win]::ShowWindow($handle, 9)
    [GhdOpen.Win]::keybd_event(0x12, 0, 0, [System.UIntPtr]::Zero)
    $ok = [GhdOpen.Win]::SetForegroundWindow($handle)
    [GhdOpen.Win]::keybd_event(0x12, 0, 2, [System.UIntPtr]::Zero)
    return $ok
  } catch {
    return $false
  }
}

function Find-WindowHandle([string]$folderPath) {
  try {
    $shell = New-Object -ComObject Shell.Application
    foreach ($win in $shell.Windows()) {
      $folderPath2 = $null
      try { $folderPath2 = $win.Document.Folder.Self.Path } catch { $folderPath2 = $null }
      if ($folderPath2 -eq $folderPath) {
        try { return [System.IntPtr]$win.HWND } catch { return [System.IntPtr]::Zero }
      }
    }
  } catch { }
  return [System.IntPtr]::Zero
}

try {
  if ($Mode -eq 'reveal') {
    $dir = [System.IO.Path]::GetDirectoryName($Path)
    $name = [System.IO.Path]::GetFileName($Path)
    if ([string]::IsNullOrEmpty($dir)) { $dir = $Path; $name = '' }
    Start-Process -FilePath $dir -ErrorAction Stop
    Start-Sleep -Milliseconds 700
    $handle = Find-WindowHandle $dir
    [void](Focus-Window $handle)
    if ($name -ne '') {
      try {
        $shell = New-Object -ComObject Shell.Application
        foreach ($win in $shell.Windows()) {
          $folderPath2 = $null
          try { $folderPath2 = $win.Document.Folder.Self.Path } catch { $folderPath2 = $null }
          if ($folderPath2 -eq $dir) {
            try { [void]$win.Document.SelectItem($win.Document.Folder.ParseName($name), 0) } catch { }
            break
          }
        }
      } catch { }
    }
    Write-Output 'ok'
    exit 0
  }

  Start-Process -FilePath $Path -ErrorAction Stop
  Start-Sleep -Milliseconds 700
  [void](Focus-Window (Find-WindowHandle $Path))
  Write-Output 'ok'
  exit 0
} catch {
  Write-Output ('error: ' + $_.Exception.Message)
  exit 1
}
