@echo off
setlocal
rem start.cmd - start APEX PACKAGE on Windows. Runs setup.cmd first when needed.
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install it from https://nodejs.org and run start.cmd again.
  exit /b 1
)

if not exist .env (
  call setup.cmd
  if errorlevel 1 exit /b 1
)

echo Starting APEX PACKAGE... Press Ctrl+C to stop.
echo Dashboard: http://localhost:8787/  ^(change APEX_PORT in .env^)
node bin\apex-package.js serve
exit /b %errorlevel%
