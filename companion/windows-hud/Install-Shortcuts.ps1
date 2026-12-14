param(
  [switch]$EnableStartup,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not ("EnvBroadcastWin32" -as [type])) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class EnvBroadcastWin32 {
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
  public static extern IntPtr SendMessageTimeout(
    IntPtr hWnd,
    uint Msg,
    UIntPtr wParam,
    string lParam,
    uint fuFlags,
    uint uTimeout,
    out UIntPtr lpdwResult
  );

  public static void BroadcastEnvironmentChange() {
    UIntPtr result;
    SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "Environment", 0x0002, 2000, out result);
  }
}
"@
}

$HudRoot = $PSScriptRoot
$BinDir = Join-Path $HudRoot "bin"
$PrRadarExe = Join-Path $BinDir "pr-radar.exe"
$OdakSahnesiExe = Join-Path $BinDir "odak-sahnesi.exe"
$IconPath = Join-Path $HudRoot "pr-radar.ico"

$StartMenuDir = [Environment]::GetFolderPath("Programs")
$StartupDir = [Environment]::GetFolderPath("Startup")
$NewShortcutName = "PR Review Radar (Odak Sahnesi).lnk"
$LegacyShortcutNames = @("PR Radar Notu.lnk", "PR Review Radar.lnk", $NewShortcutName)
$AppPathKeys = @(
  "HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\pr-radar.exe",
  "HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\odak-sahnesi.exe"
)

function Normalize-PathEntry([string]$Entry) {
  return $Entry.Trim().TrimEnd('\', '/').ToLowerInvariant()
}

# Always purge legacy shortcuts ("PR Radar Notu.lnk")
foreach ($lnkName in $LegacyShortcutNames) {
  $sm = Join-Path $StartMenuDir $lnkName
  $su = Join-Path $StartupDir $lnkName
  if (Test-Path -LiteralPath $sm) { Remove-Item -LiteralPath $sm -Force }
  if (Test-Path -LiteralPath $su) { Remove-Item -LiteralPath $su -Force }
}

if ($Uninstall) {
  foreach ($k in $AppPathKeys) {
    if (Test-Path -LiteralPath $k) { Remove-Item -LiteralPath $k -Recurse -Force }
  }
  $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($currentUserPath) {
    $targetNorm = Normalize-PathEntry $BinDir
    $kept = @(
      $currentUserPath -split ';' |
      Where-Object { $_ -and (Normalize-PathEntry $_) -ne $targetNorm }
    )
    [Environment]::SetEnvironmentVariable("Path", ($kept -join ';'), "User")
    [EnvBroadcastWin32]::BroadcastEnvironmentChange()
  }
  Write-Output "Odak Sahnesi kisayollari ve pr-radar / odak-sahnesi komutlari kaldirildi."
  exit 0
}

# 1. Start Menu shortcut with Ctrl+Alt+R global shortcut
$StartMenuLnk = Join-Path $StartMenuDir $NewShortcutName
$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($StartMenuLnk)
$sc.TargetPath = $PrRadarExe
$sc.WorkingDirectory = $HudRoot
$sc.Description = "PR Review Radar · Odak Sahnesi (Win+R -> pr-radar veya odak-sahnesi)"
$sc.Hotkey = "Ctrl+Alt+R"
if (Test-Path -LiteralPath $IconPath) {
  $sc.IconLocation = "$IconPath,0"
}
$sc.Save()

if ($EnableStartup) {
  $StartupLnk = Join-Path $StartupDir $NewShortcutName
  $scStart = $wsh.CreateShortcut($StartupLnk)
  $scStart.TargetPath = $PrRadarExe
  $scStart.Arguments = "-StartHidden"
  $scStart.WorkingDirectory = $HudRoot
  $scStart.Description = "PR Review Radar · Odak Sahnesi (Sistem Tepsisi)"
  if (Test-Path -LiteralPath $IconPath) {
    $scStart.IconLocation = "$IconPath,0"
  }
  $scStart.Save()
}

# 2. Win+R App Paths registration for BOTH `pr-radar` and `odak-sahnesi`
foreach ($pair in @(
  @{ Key = $AppPathKeys[0]; Exe = $PrRadarExe },
  @{ Key = $AppPathKeys[1]; Exe = $OdakSahnesiExe }
)) {
  New-Item -Path $pair.Key -Force | Out-Null
  Set-ItemProperty -LiteralPath $pair.Key -Name "(default)" -Value $pair.Exe
  Set-ItemProperty -LiteralPath $pair.Key -Name "Path" -Value $HudRoot
}

# 3. User PATH registration
$currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$entries = if ($currentUserPath) { @($currentUserPath -split ';' | Where-Object { $_ }) } else { @() }
$targetNorm = Normalize-PathEntry $BinDir
$alreadyPresent = $false
foreach ($e in $entries) {
  if ((Normalize-PathEntry $e) -eq $targetNorm) {
    $alreadyPresent = $true
    break
  }
}
if (-not $alreadyPresent) {
  $newUserPath = (@($entries) + @($BinDir)) -join ';'
  [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
}
[EnvBroadcastWin32]::BroadcastEnvironmentChange()

[pscustomobject]@{
  StartMenuShortcut = (Test-Path -LiteralPath $StartMenuLnk)
  PrRadarAppPath = (Test-Path -LiteralPath $AppPathKeys[0])
  OdakSahnesiAppPath = (Test-Path -LiteralPath $AppPathKeys[1])
  UserPathAdded = $true
} | ConvertTo-Json -Compress
