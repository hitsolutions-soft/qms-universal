@echo off
setlocal enabledelayedexpansion
title HitzQMS Kiosk / Display Software Update

echo =====================================================================
echo       HITZQMS KIOSK / DISPLAY SOFTWARE UPDATE LAUNCHER
echo =====================================================================
echo.
echo [i] This updater applies client/kiosk updates (frontend + Electron).
echo [i] It does NOT start local database or backend services.
echo [i] Remote server connections and display settings are preserved.
echo.

:: Check for Administrator elevation
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo [i] Administrator privileges required.
    echo [i] Requesting UAC elevation...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b %errorLevel%
)

:: Run companion PowerShell updater in KIOSK mode
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0apply_update.ps1" -Role Kiosk
set "EXIT_CODE=%errorLevel%"

echo.
if %EXIT_CODE% equ 0 (
    echo =====================================================================
    echo [SUCCESS] HitzQMS Kiosk update applied and verified successfully.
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
