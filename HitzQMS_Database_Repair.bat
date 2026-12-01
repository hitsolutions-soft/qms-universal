@echo off
setlocal EnableExtensions
REM Thin launcher — keeps technician copy next to source / Desktop in sync with engine.
set "ENGINE=%~dp0scripts\client-tools\HitzQMS_Database_Repair.bat"
if not exist "%ENGINE%" (
  echo [FAIL] Engine not found: %ENGINE%
  pause
  exit /b 1
)
call "%ENGINE%" %*
exit /b %ERRORLEVEL%
