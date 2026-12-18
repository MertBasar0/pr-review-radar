$ErrorActionPreference = "Stop"
$HudRoot = $PSScriptRoot

$IconPath = Join-Path $HudRoot "pr-radar.ico"
if (-not (Test-Path $IconPath)) {
  & pwsh -NoProfile -File (Join-Path $HudRoot "scripts\generate-icon.ps1") | Out-Null
}

$DesktopProj = Join-Path $HudRoot "desktop\OdakSahnesiHost.csproj"
$BinDir = Join-Path $HudRoot "bin\odak-sahnesi"
$TargetHostExe = [System.IO.Path]::GetFullPath((Join-Path $BinDir "OdakSahnesiHost.exe"))
$running = Get-Process -Name "OdakSahnesiHost" -ErrorAction SilentlyContinue | Where-Object {
  try {
    $_.Path -and ([string]::Equals([System.IO.Path]::GetFullPath($_.Path), $TargetHostExe, [System.StringComparison]::OrdinalIgnoreCase))
  } catch {
    $false
  }
}
if ($running) { throw "Exit this HUD from its tray menu before rebuilding." }

$SceneDir = Join-Path $HudRoot "scene"
Push-Location $SceneDir
try {
  & pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "Cannot install the locked HUD dependencies." }
  & pnpm run typecheck
  if ($LASTEXITCODE -ne 0) { throw "HUD TypeScript check failed." }
  & pnpm run build
  if ($LASTEXITCODE -ne 0) { throw "Odak Sahnesi web build failed." }
} finally {
  Pop-Location
}

& dotnet publish $DesktopProj -c Release -r win-x64 --self-contained false -o $BinDir --nologo
if ($LASTEXITCODE -ne 0) { throw "OdakSahnesiHost dotnet publish failed." }

Write-Output "BUILT: scene/dist & bin/odak-sahnesi/OdakSahnesiHost.exe"
