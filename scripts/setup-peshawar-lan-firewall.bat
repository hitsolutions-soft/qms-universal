@echo off
setlocal
REM IBCC Peshawar Branch 2 — Firewall setup wrapper (requests Administrator via PowerShell)
cd /d "%~dp0\.."
echo.
echo  IBCC Peshawar — Setup LAN Firewall (TCP 5100)
echo  Administrator privileges are required.
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-peshawar-lan-firewall.ps1" %*
set EXITCODE=%ERRORLEVEL%
if %EXITCODE% NEQ 0 (
  echo.
  echo  Firewall setup exited with code %EXITCODE%.
  pause
)
exit /b %EXITCODE%
