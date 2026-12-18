@echo off
setlocal EnableExtensions
title HitzQMS - Installation Fix
REM ============================================================================
REM  HitzQMS Installation Fix
REM  Run this if the HitzQMS installer failed or the app will not start after
REM  installing. It reads the installer logs, explains the error and offers the
REM  matching fix. Nothing is changed without your Y.
REM  Never deletes databases, pgdata, credentials or backups.
REM  Keep this file next to HitzQMS_Install_Fix.ps1.
REM ============================================================================

set "PS1=%~dp0HitzQMS_Install_Fix.ps1"
if not exist "%PS1%" (
  echo.
  echo  [ERROR] HitzQMS_Install_Fix.ps1 not found next to this file.
  echo          Copy both files into the same folder and try again.
  echo.
  pause
  exit /b 1
)

net session >nul 2>&1
if errorlevel 1 (
  echo.
  echo  Administrator rights are needed to apply fixes.
  echo  A Windows prompt will ask for permission...
  echo.
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

:menu
cls
echo.
echo  ==============================================================
echo   HitzQMS Installation Fix
echo  ==============================================================
echo.
echo    1. Diagnose and fix   (asks before every change)  [recommended]
echo    2. Diagnose only      (changes nothing)
echo    3. Quick fix          (only safe fixes: start services, restart
echo                           backend, firewall rule, file encoding)
echo    4. Exit
echo.
set "CHOICE="
set /p "CHOICE=  Choose 1-4 and press Enter: "
if "%CHOICE%"=="1" set "ARGS=" & goto run
if "%CHOICE%"=="2" set "ARGS=-DiagnoseOnly" & goto run
if "%CHOICE%"=="3" set "ARGS=-AutoFix" & goto run
if "%CHOICE%"=="4" exit /b 0
goto menu

:run
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %ARGS%
echo.
echo  Finished. A report was saved in the HitzQMS-Fix-Reports folder on your Desktop.
echo.
pause
goto menu
