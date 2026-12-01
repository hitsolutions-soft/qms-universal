@echo off
setlocal
cd /d "%~dp0"
echo Building IBCC Peshawar QMS. This BAT does not install or start QMS.
where node >nul 2>&1
if errorlevel 1 goto missing
where npm >nul 2>&1
if errorlevel 1 goto missing
node scripts\peshawar-build-preflight.js
if errorlevel 1 goto failed
set "PUPPETEER_SKIP_DOWNLOAD=true"
call npm ci --no-audit --no-fund
if errorlevel 1 goto failed
call npm ci --prefix backend --omit=dev --no-audit --no-fund
if errorlevel 1 goto failed
call npm ci --prefix frontend --no-audit --no-fund
if errorlevel 1 goto failed
set "GENERATE_SOURCEMAP=false"
call npm run dist
if errorlevel 1 goto failed
echo BUILD FINISHED. Installer is in dist-installer.
echo Test on a fresh Windows VM or PC before organization deployment.
pause
exit /b 0
:missing
echo Node.js and npm are required on the development PC.
pause
exit /b 1
:failed
echo BUILD FAILED. Do not deploy an older installer from dist-installer.
echo Share the first error shown above for review.
pause
exit /b 1
