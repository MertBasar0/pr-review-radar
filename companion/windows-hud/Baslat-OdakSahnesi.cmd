@echo off
setlocal
set "HUD_DIR=%~dp0"
if "%HUD_DIR:~-1%"=="\" set "HUD_DIR=%HUD_DIR:~0,-1%"
pushd "%HUD_DIR%"

set "TRIAL_DB=%HUD_DIR%\state\odak-trial.sqlite"
set "LIVE_HUD=E:\pr-review-radar-hud"

if /I "%~1"=="--reset" (
  if exist "%TRIAL_DB%" del /f /q "%TRIAL_DB%" >nul 2>&1
  if exist "%TRIAL_DB%-wal" del /f /q "%TRIAL_DB%-wal" >nul 2>&1
  if exist "%TRIAL_DB%-shm" del /f /q "%TRIAL_DB%-shm" >nul 2>&1
)

if not exist "%TRIAL_DB%" (
  if exist "%LIVE_HUD%\state" (
    node --input-type=module -e "import { WorkCaseStore } from './core/index.ts'; const s = new WorkCaseStore(process.argv[1]); await s.importFromLegacyHudRoot(process.argv[2]); s.close();" "%TRIAL_DB%" "%LIVE_HUD%"
  )
)

start "" "%HUD_DIR%\bin\odak-sahnesi\OdakSahnesiHost.exe" --hud-root "%HUD_DIR%" --db "%TRIAL_DB%" --no-import-legacy --mode wide --topmost true
popd
