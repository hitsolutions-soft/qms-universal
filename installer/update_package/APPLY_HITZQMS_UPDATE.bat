@echo off
setlocal enabledelayedexpansion
title HitzQMS Software Update

echo =====================================================================
echo                HITZQMS SOFTWARE UPDATE LAUNCHER
echo =====================================================================
echo.

:: Check for Administrator elevation
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo [i] Administrator privileges required.
    echo [i] Requesting UAC elevation...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b %errorLevel%
)

echo Select deployment mode:
echo   [1] Auto-detect (Recommended)
echo   [2] Server (Main server with PostgreSQL + Backend + Frontend)
echo   [3] Kiosk / Remote Display (Displays and dispensers connecting to remote server)
echo.
set "CHOICE=1"
set /p "CHOICE=Enter choice [1-3, default=1]: "

set "ROLE_ARG=Auto"
if "%CHOICE%"=="2" set "ROLE_ARG=Server"
if "%CHOICE%"=="3" set "ROLE_ARG=Kiosk"

echo.
echo Launching update in %ROLE_ARG% mode...
echo.

:: Run companion PowerShell updater
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0apply_update.ps1" -Role %ROLE_ARG%
set "EXIT_CODE=%errorLevel%"

echo.
if %EXIT_CODE% equ 0 (
    echo =====================================================================
    echo [SUCCESS] HitzQMS update applied and verified successfully.
    echo =====================================================================
) else (
    echo =====================================================================
    echo [ERROR] Update process encountered an error (Exit Code: %EXIT_CODE%).
    echo Please review the diagnostic log above.
    echo You can run ROLLBACK_HITZQMS_UPDATE.bat to restore previous files.
    echo =====================================================================
)

echo.
pause
exit /b %EXIT_CODE%
