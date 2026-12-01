@echo off
setlocal EnableExtensions
cd /d "%~dp0"
chcp 65001 >nul 2>&1

set "PS1=%~dp0HitzQMS_Database_Repair.ps1"
set "PS_EXE=powershell.exe"

where %PS_EXE% >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [FAIL] PowerShell is required but was not found on this PC.
  echo.
  pause
  exit /b 1
)

if not exist "%PS1%" (
  echo.
  echo  [FAIL] Missing engine script:
  echo         %PS1%
  echo.
  pause
  exit /b 1
)

REM Direct action passthrough examples:
REM   HitzQMS_Database_Repair.bat AutoRepair
REM   HitzQMS_Database_Repair.bat Detect
REM   HitzQMS_Database_Repair.bat RepairMainServerDb
if not "%~1"=="" (
  if /i "%~1"=="-Menu" goto :MENU
  if /i "%~1"=="/Menu" goto :MENU
  if /i "%~1"=="-NonInteractive" (
    %PS_EXE% -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Action AutoRepair -NonInteractive
    set "EXITCODE=%ERRORLEVEL%"
    goto :DONE
  )
  %PS_EXE% -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Action %~1
  set "EXITCODE=%ERRORLEVEL%"
  goto :DONE
)

:MENU
cls
echo.
echo ================================================================
echo   HITZQMS UNIVERSAL DATABASE REPAIR
echo ================================================================
echo.
echo   1.  Automatically Detect QMS Installation
echo   2.  Check Installation Mode and Device Role
echo   3.  Diagnose PostgreSQL
echo   4.  Repair Main Server Database Connection
echo   5.  Check Remote Main Server Connection
echo   6.  Verify Database and Express Health
echo   7.  Check Socket.IO
echo   8.  Repair Detected Configuration
echo   9.  Generate Diagnostic Report
echo   10. Exit
echo.
echo   A.  Auto Repair (recommended)
echo.
set /p CHOICE=Select option: 

if /i "%CHOICE%"=="1" set "ACTION=Detect" & goto :RUN
if /i "%CHOICE%"=="2" set "ACTION=CheckModeRole" & goto :RUN
if /i "%CHOICE%"=="3" set "ACTION=DiagnosePostgres" & goto :RUN
if /i "%CHOICE%"=="4" set "ACTION=RepairMainServerDb" & goto :RUN
if /i "%CHOICE%"=="5" set "ACTION=CheckRemoteMainServer" & goto :RUN
if /i "%CHOICE%"=="6" set "ACTION=VerifyHealth" & goto :RUN
if /i "%CHOICE%"=="7" set "ACTION=CheckSocketIo" & goto :RUN
if /i "%CHOICE%"=="8" set "ACTION=RepairConfig" & goto :RUN
if /i "%CHOICE%"=="9" set "ACTION=DiagnosticReport" & goto :RUN
if /i "%CHOICE%"=="A" set "ACTION=AutoRepair" & goto :RUN
if /i "%CHOICE%"=="10" set "EXITCODE=0" & goto :DONE
echo.
echo  [WARN] Invalid selection.
timeout /t 2 >nul
goto :MENU

:RUN
echo.
%PS_EXE% -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Action %ACTION%
set "EXITCODE=%ERRORLEVEL%"
echo.
pause
goto :MENU

:DONE
exit /b %EXITCODE%
