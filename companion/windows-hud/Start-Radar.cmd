@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "NODE=node.exe"
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
"%NODE%" --version >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 24 or newer, then run Start-Radar.cmd again.
  echo https://nodejs.org/en/download
  pause
  exit /b 1
)
"%NODE%" "scripts\setup-hud.mjs"
if errorlevel 1 (
  pause
  exit /b 1
)
start "" "bin\pr-radar.exe"
