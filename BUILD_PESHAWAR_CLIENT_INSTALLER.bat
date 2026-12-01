@echo off
setlocal
cd /d "%~dp0"
echo Building IBCC Peshawar CLIENT installer (no PostgreSQL, no local backend service).
where node >nul 2>&1
if errorlevel 1 goto missing
where npm >nul 2>&1
if errorlevel 1 goto missing
node scripts\peshawar-client-build-preflight.js
if errorlevel 1 goto failed
set "PUPPETEER_SKIP_DOWNLOAD=true"
call npm ci --no-audit --no-fund
if errorlevel 1 goto failed
call npm ci --prefix backend --omit=dev --no-audit --no-fund
if errorlevel 1 goto failed
call npm ci --prefix frontend --no-audit --no-fund
if errorlevel 1 goto failed
set "GENERATE_SOURCEMAP=false"
call npm run dist:client
if errorlevel 1 goto failed
echo BUILD FINISHED. Client installer is in dist-installer-client.
echo Artifact: HitzQMS-IBCC-Peshawar-Client-*-x64.exe
echo Install on a separate Counter/Display/Reception PC — not the Main Server PC.
pause
exit /b 0
:missing
echo Node.js and npm are required on the development PC.
pause
exit /b 1
:failed
echo CLIENT BUILD FAILED. Do not deploy an incomplete installer.
echo Share the first error shown above for review.
pause
exit /b 1
