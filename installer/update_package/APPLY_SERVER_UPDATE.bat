@echo off
setlocal enabledelayedexpansion
title HitzQMS Server Software Update

echo =====================================================================
echo           HITZQMS SERVER SOFTWARE UPDATE LAUNCHER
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

:: Run companion PowerShell updater in SERVER mode
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0apply_update.ps1" -Role Server
set "EXIT_CODE=%errorLevel%"

echo.
if %EXIT_CODE% equ 0 (
    echo =====================================================================
    echo [SUCCESS] HitzQMS Server update applied and verified successfully.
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
