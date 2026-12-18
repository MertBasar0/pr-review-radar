@echo off
setlocal
set "HUD_DIR=%~dp0"
if "%HUD_DIR:~-1%"=="\" set "HUD_DIR=%HUD_DIR:~0,-1%"
pushd "%HUD_DIR%"

set "LIVE_DB=%HUD_DIR%\state\odak-sahnesi.sqlite"
set "LIVE_SOURCE=%HUD_DIR%"
if not exist "%HUD_DIR%\bin\odak-sahnesi\OdakSahnesiHost.exe" (
  echo Run Build-OdakSahnesi.ps1 first.
  exit /b 1
)
start "" "%HUD_DIR%\bin\odak-sahnesi\OdakSahnesiHost.exe" --hud-root "%HUD_DIR%" --db "%LIVE_DB%" --sync-source "%LIVE_SOURCE%" --no-seed-demo --live-mutations --robo-available false --mode wide --topmost true
popd
