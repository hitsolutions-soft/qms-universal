@echo off
setlocal enabledelayedexpansion
set "ELECTRON_RUN_AS_NODE=1"
set "NODE_ENV=production"
set "HOST=0.0.0.0"
set "QMS_UNIVERSAL_PRODUCT=1"
set "QMS_DEV="
set "QMS_LAHORE_DEV="
set "QMS_PESHAWAR_DEV="
set "QMS_RUNTIME_ROOT="
rem Do NOT set or override QMS_DISABLE_CLOUD_SYNC here:
rem - Explicit Windows machine/service env overrides are preserved.
rem - Persisted C:\ProgramData\HitzQMS\.env (e.g. QMS_DISABLE_CLOUD_SYNC=0) is loaded by backend\server.js.
set "LOCAL_PG_HOST="
set "LOCAL_PG_PORT="
set "LOCAL_PG_DATABASE="
set "LOCAL_PG_USER="
set "LOCAL_PG_PASSWORD="

rem HitzQMS Universal ProgramData root
set "PROGRAMDATA_DIR=C:\ProgramData\HitzQMS"
set "RUNTIME_JSON=%PROGRAMDATA_DIR%\qms-runtime.json"
set "LOG_FILE=%PROGRAMDATA_DIR%\backend-service.log"
set "PORT=5200"

if not exist "%PROGRAMDATA_DIR%" mkdir "%PROGRAMDATA_DIR%"

if exist "%RUNTIME_JSON%" (
    for /f "tokens=2 delims=:, " %%A in ('type "%RUNTIME_JSON%" 2^>nul ^| findstr /i "\"serverPort\""') do (
        set "CFG_PORT=%%~A"
    )
)
if defined CFG_PORT (
    if "!CFG_PORT!"=="5000" set "CFG_PORT="
    if "!CFG_PORT!"=="5100" set "CFG_PORT="
)
if defined CFG_PORT set "PORT=!CFG_PORT!"

set "SCRIPT_DIR=%~dp0"

if exist "%SCRIPT_DIR%..\..\..\Hospital-QMS.exe" (
    set "ROOT_DIR=%SCRIPT_DIR%..\..\..\"
    set "EXE=%SCRIPT_DIR%..\..\..\Hospital-QMS.exe"
    set "SERVER_JS=%SCRIPT_DIR%..\..\..\resources\app\backend\server.js"
) else if exist "%CD%\Hospital-QMS.exe" (
    set "ROOT_DIR=%CD%\"
    set "EXE=%CD%\Hospital-QMS.exe"
    set "SERVER_JS=%CD%\resources\app\backend\server.js"
) else if exist "C:\Program Files\HitzQMS\Hospital-QMS.exe" (
    set "ROOT_DIR=C:\Program Files\HitzQMS\"
    set "EXE=C:\Program Files\HitzQMS\Hospital-QMS.exe"
    set "SERVER_JS=C:\Program Files\HitzQMS\resources\app\backend\server.js"
) else if exist "C:\Program Files\Hospital-QMS\Hospital-QMS.exe" (
    set "ROOT_DIR=C:\Program Files\Hospital-QMS\"
    set "EXE=C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
    set "SERVER_JS=C:\Program Files\Hospital-QMS\resources\app\backend\server.js"
) else if exist "%SCRIPT_DIR%..\..\Hospital-QMS.exe" (
    set "ROOT_DIR=%SCRIPT_DIR%..\..\"
    set "EXE=%SCRIPT_DIR%..\..\Hospital-QMS.exe"
    set "SERVER_JS=%SCRIPT_DIR%..\..\backend\server.js"
) else (
    set "ROOT_DIR=%CD%\"
    set "EXE=%CD%\Hospital-QMS.exe"
    set "SERVER_JS=%CD%\resources\app\backend\server.js"
)

if not exist "%EXE%" (
    echo [%date% %time%] ERROR: Hospital-QMS.exe not found at "%EXE%". HitzQMS backend was not started. >> "%LOG_FILE%"
    exit /b 1
)

if not exist "%SERVER_JS%" (
    echo [%date% %time%] ERROR: backend\server.js not found at "%SERVER_JS%". >> "%LOG_FILE%"
    exit /b 1
)

if not exist "%ROOT_DIR%v8_context_snapshot.bin" (
    echo [%date% %time%] ERROR: v8_context_snapshot.bin missing beside Hospital-QMS.exe at "%ROOT_DIR%". >> "%LOG_FILE%"
    exit /b 1
)
if not exist "%ROOT_DIR%snapshot_blob.bin" (
    echo [%date% %time%] ERROR: snapshot_blob.bin missing beside Hospital-QMS.exe at "%ROOT_DIR%". >> "%LOG_FILE%"
    exit /b 1
)

if exist "%ROOT_DIR%resources\app\backend\node_modules\express\package.json" goto express_ok
if exist "%ROOT_DIR%backend\node_modules\express\package.json" goto express_ok
echo [%date% %time%] ERROR: backend\node_modules\express missing. Refusing to launch with a developer Node.js. >> "%LOG_FILE%"
exit /b 1
:express_ok

if exist "%ROOT_DIR%resources\app\backend" (
    cd /d "%ROOT_DIR%resources\app\backend"
) else if exist "%ROOT_DIR%backend" (
    cd /d "%ROOT_DIR%backend"
)

set "ENSURE=%SCRIPT_DIR%qms-endpoint.ps1"
if not exist "%ENSURE%" set "ENSURE=%ROOT_DIR%resources\installer\backend\qms-endpoint.ps1"

rem Bounded restart delay with PostgreSQL auto-recovery on every boot/restart cycle.
set "DELAY=5"
:run_loop
rem Rotate backend-service.log if larger than 10 MB
if exist "%LOG_FILE%" (
    for %%F in ("%LOG_FILE%") do (
        if %%~zF GTR 10485760 (
            move /y "%LOG_FILE%" "%LOG_FILE%.1" >nul 2>&1
        )
    )
)

if exist "%ENSURE%" (
    echo [%date% %time%] Ensuring HitzQMS PostgreSQL at %PROGRAMDATA_DIR% is ready before starting Express on port %PORT%. >> "%LOG_FILE%"
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%ENSURE%" >> "%LOG_FILE%" 2>&1
    if errorlevel 1 (
        echo [%date% %time%] WARN: HitzQMS PostgreSQL is not yet accepting connections. Express will start and keep reconnecting. Log: %LOG_FILE% and %PROGRAMDATA_DIR%\pg-install.log >> "%LOG_FILE%"
    )
)

echo [%date% %time%] Starting HitzQMS backend on port %PORT%. ProgramData=%PROGRAMDATA_DIR% >> "%LOG_FILE%"
"%EXE%" "%SERVER_JS%" >> "%LOG_FILE%" 2>&1
echo [%date% %time%] Backend process exited with code %errorlevel%. Next attempt in !DELAY! seconds. >> "%LOG_FILE%"
timeout /t !DELAY! /nobreak >nul
if !DELAY! LSS 30 set /a DELAY=!DELAY!+5
goto run_loop
