@echo off
setlocal EnableExtensions
cd /d "%~dp0"
chcp 65001 >nul 2>&1

set "PS1=%~dp0HitzQMS_Workstation_Repair.ps1"
set "PS_EXE=powershell.exe"

where %PS_EXE% >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [FAIL] PowerShell is required but was not found on this PC.
  echo         Install Windows PowerShell 5.1 or use PowerShell 7+.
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

REM Direct action passthrough: HitzQMS_Workstation_Repair.bat Detect
if not "%~1"=="" (
  if /i "%~1"=="-Menu" goto :MENU
  if /i "%~1"=="/Menu" goto :MENU
  %PS_EXE% -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Action %~1
  set "EXITCODE=%ERRORLEVEL%"
  goto :DONE
)

:MENU
cls
echo.
echo ================================================================
echo   HITZQMS WORKSTATION MAINTENANCE
echo ================================================================
echo.
echo   1.  Automatically Detect HitzQMS Installation
echo   2.  Check Installation and Version
echo   3.  Check Main Server Connection
echo   4.  Check HTTP API and Database Health
echo   5.  Check Socket.IO Connectivity
echo   6.  Check Video Processing Availability on Main Server
echo   7.  Repair Client Server Configuration
echo   8.  Repair Workstation Application Configuration
echo   9.  Launch HitzQMS
echo   10. Install/Upgrade Using a Local Universal Installer
echo   11. Generate Diagnostic Report
echo   12. Exit
echo.
set /p CHOICE=Select option (1-12): 

if "%CHOICE%"=="1" set "ACTION=Detect" & goto :RUN
if "%CHOICE%"=="2" set "ACTION=CheckInstall" & goto :RUN
if "%CHOICE%"=="3" set "ACTION=CheckServerConnection" & goto :RUN
if "%CHOICE%"=="4" set "ACTION=CheckApiHealth" & goto :RUN
if "%CHOICE%"=="5" set "ACTION=CheckSocketIo" & goto :RUN
if "%CHOICE%"=="6" set "ACTION=CheckVideoTools" & goto :RUN
if "%CHOICE%"=="7" set "ACTION=RepairServerConfig" & goto :RUN
if "%CHOICE%"=="8" set "ACTION=RepairAppConfig" & goto :RUN
if "%CHOICE%"=="9" set "ACTION=LaunchApp" & goto :RUN
if "%CHOICE%"=="10" set "ACTION=InstallUpgrade" & goto :RUN
if "%CHOICE%"=="11" set "ACTION=DiagnosticReport" & goto :RUN
if "%CHOICE%"=="12" set "EXITCODE=0" & goto :DONE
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
