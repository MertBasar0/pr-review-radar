$ErrorActionPreference = "Stop"
$HudRoot = $PSScriptRoot
$IconPath = Join-Path $HudRoot "pr-radar.ico"
if (-not (Test-Path $IconPath)) {
  & pwsh -NoProfile -File (Join-Path $HudRoot "scripts\generate-icon.ps1") | Out-Null
}

$ProjPath = Join-Path $HudRoot "launcher\PrRadarLauncher.csproj"
$PubDir = Join-Path $HudRoot "launcher\bin\publish"
& dotnet publish $ProjPath -c Release -r win-x64 -o $PubDir --nologo | Out-Null
if ($LASTEXITCODE -ne 0) { throw "PrRadarLauncher dotnet publish failed." }

$BuiltExe = Join-Path $PubDir "PrRadarLauncher.exe"
$BinDir = Join-Path $HudRoot "bin"
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
Copy-Item -LiteralPath $BuiltExe -Destination (Join-Path $BinDir "pr-radar.exe") -Force
Copy-Item -LiteralPath $BuiltExe -Destination (Join-Path $BinDir "odak-sahnesi.exe") -Force
Write-Output "BUILT: bin/pr-radar.exe & bin/odak-sahnesi.exe (OdakSahnesiHost launchers)"
