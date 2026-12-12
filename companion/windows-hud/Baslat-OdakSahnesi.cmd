@echo off
setlocal
set "HUD_DIR=%~dp0"
if "%HUD_DIR:~-1%"=="\" set "HUD_DIR=%HUD_DIR:~0,-1%"
pushd "%HUD_DIR%"

set "LIVE_DB=%HUD_DIR%\state\odak-sahnesi.sqlite"
set "TRIAL_DB=%HUD_DIR%\state\odak-trial.sqlite"
set "LIVE_SOURCE=E:\pr-review-radar-hud"
if not exist "%LIVE_SOURCE%\state\config.json" set "LIVE_SOURCE=%HUD_DIR%"

REM Close any running trial or previous OdakSahnesiHost instance cleanly before launching live mode
taskkill /IM OdakSahnesiHost.exe /F >nul 2>&1

REM Remove retired trial DB if present so only canonical live odak-sahnesi.sqlite remains
if exist "%TRIAL_DB%" del /f /q "%TRIAL_DB%" >nul 2>&1
if exist "%TRIAL_DB%-wal" del /f /q "%TRIAL_DB%-wal" >nul 2>&1
if exist "%TRIAL_DB%-shm" del /f /q "%TRIAL_DB%-shm" >nul 2>&1

if /I "%~1"=="--reset" (
  if exist "%LIVE_DB%" del /f /q "%LIVE_DB%" >nul 2>&1
  if exist "%LIVE_DB%-wal" del /f /q "%LIVE_DB%-wal" >nul 2>&1
  if exist "%LIVE_DB%-shm" del /f /q "%LIVE_DB%-shm" >nul 2>&1
)

start "" "%HUD_DIR%\bin\odak-sahnesi\OdakSahnesiHost.exe" --hud-root "%HUD_DIR%" --db "%LIVE_DB%" --sync-source "%LIVE_SOURCE%" --no-seed-demo --live-mutations --robo-available false --mode wide --topmost true
popd
