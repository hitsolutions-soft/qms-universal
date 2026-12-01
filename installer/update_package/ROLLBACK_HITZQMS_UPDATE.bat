@echo off
setlocal enabledelayedexpansion
title HitzQMS Software Update Rollback

echo =====================================================================
echo                HITZQMS UPDATE ROLLBACK LAUNCHER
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

:: Run companion PowerShell rollback script
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rollback_update.ps1"
set "EXIT_CODE=%errorLevel%"

echo.
if %EXIT_CODE% equ 0 (
    echo =====================================================================
    echo [SUCCESS] Rollback completed and original files restored.
    echo =====================================================================
) else (
    echo =====================================================================
    echo [ERROR] Rollback encountered an error (Exit Code: %EXIT_CODE%).
    echo Please review the diagnostic log above.
    echo =====================================================================
)

echo.
pause
exit /b %EXIT_CODE%
