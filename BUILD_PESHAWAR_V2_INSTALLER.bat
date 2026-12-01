@echo off
setlocal
cd /d "%~dp0"
echo Building IBCC Peshawar HitzQMS Version 2.0.0 UNIVERSAL installer.
echo Output: dist-installer-v2\HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe
echo This BAT does not install or start QMS and does not touch Branch 1 / HospitalQMS production data.
where node >nul 2>&1
if errorlevel 1 goto missing
where npm >nul 2>&1
if errorlevel 1 goto missing
set "PUPPETEER_SKIP_DOWNLOAD=true"
set "GENERATE_SOURCEMAP=false"
call npm ci --no-audit --no-fund
if errorlevel 1 goto failed
call npm ci --prefix backend --omit=dev --no-audit --no-fund
if errorlevel 1 goto failed
call npm ci --prefix frontend --no-audit --no-fund
if errorlevel 1 goto failed
node scripts\peshawar-build-v2.js
if errorlevel 1 goto failed
echo BUILD FINISHED.
echo Deliverable: dist-installer-v2\HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe
echo Test on a fresh Windows VM or PC before organization deployment.
pause
exit /b 0
:missing
echo Node.js and npm are required on the development PC.
pause
exit /b 1
:failed
echo BUILD FAILED. Do not deploy an incomplete installer from dist-installer-v2.
echo Share the first error shown above for review.
pause
exit /b 1
