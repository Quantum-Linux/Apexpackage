@echo off
setlocal
rem setup.cmd - one-command setup for APEX PACKAGE on Windows.
rem
rem Usage:
rem   setup.cmd            prepare .env, signing key and data folders
rem   setup.cmd --serve    prepare and start the dashboard
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install it from https://nodejs.org and run setup.cmd again.
  exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)"
if errorlevel 1 (
  echo Node.js 20 or newer is required.
  node --version
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies ^(optional TypeScript compiler^)...
  call npm install --no-audit --no-fund
  if errorlevel 1 exit /b 1
)

node bin\apex-package.js setup
if errorlevel 1 exit /b 1

if /i "%~1"=="--serve" (
  echo.
  echo Starting APEX PACKAGE... Press Ctrl+C to stop.
  node bin\apex-package.js serve
  exit /b %errorlevel%
)

echo.
echo Setup complete. Next:
echo   start.cmd                         start the dashboard ^(http://localhost:8787/^)
echo   node bin\apex-package.js --help   all commands
exit /b 0
