$ErrorActionPreference = "Stop"
$HudRoot = $PSScriptRoot

$IconPath = Join-Path $HudRoot "pr-radar.ico"
if (-not (Test-Path $IconPath)) {
  & pwsh -NoProfile -File (Join-Path $HudRoot "scripts\generate-icon.ps1") | Out-Null
}

$SceneDir = Join-Path $HudRoot "scene"
Push-Location $SceneDir
try {
  & pnpm run build
  if ($LASTEXITCODE -ne 0) { throw "Odak Sahnesi web build failed." }
} finally {
  Pop-Location
}

$DesktopProj = Join-Path $HudRoot "desktop\OdakSahnesiHost.csproj"
$BinDir = Join-Path $HudRoot "bin\odak-sahnesi"
$TargetHostExe = [System.IO.Path]::GetFullPath((Join-Path $BinDir "OdakSahnesiHost.exe"))
Get-Process -Name "OdakSahnesiHost" -ErrorAction SilentlyContinue | Where-Object {
  try {
    $_.Path -and ([string]::Equals([System.IO.Path]::GetFullPath($_.Path), $TargetHostExe, [System.StringComparison]::OrdinalIgnoreCase))
  } catch {
    $false
  }
} | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 200
& dotnet publish $DesktopProj -c Release -r win-x64 --self-contained false -o $BinDir --nologo
if ($LASTEXITCODE -ne 0) { throw "OdakSahnesiHost dotnet publish failed." }

Write-Output "BUILT: scene/dist & bin/odak-sahnesi/OdakSahnesiHost.exe"
