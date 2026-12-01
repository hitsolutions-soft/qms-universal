@echo off
setlocal
REM IBCC Peshawar Branch 2 — LAN diagnostics wrapper (no secrets printed)
cd /d "%~dp0\.."
echo.
echo  IBCC Peshawar — LAN Connectivity Diagnostics
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0diagnose-peshawar-lan.ps1" %*
set EXITCODE=%ERRORLEVEL%
echo.
pause
exit /b %EXITCODE%
