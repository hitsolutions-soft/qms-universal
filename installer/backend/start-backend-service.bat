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
set "QMS_LAHORE_PRODUCT="
set "QMS_ALLOW_ENV_DB="
set "QMS_LAHORE_ALLOW_ENV_DB="
rem Do NOT set or override QMS_DISABLE_CLOUD_SYNC here:
rem - Explicit Windows machine/service env overrides are preserved.
rem - Persisted C:\ProgramData\HitzQMS\.env (e.g. QMS_DISABLE_CLOUD_SYNC=0) is loaded by backend\server.js.
set "LOCAL_PG_HOST="
set "LOCAL_PG_PORT="
set "LOCAL_PG_DATABASE="
set "LOCAL_PG_USER="
set "LOCAL_PG_PASSWORD="
set "PGHOST="
set "PGPORT="
set "PGDATABASE="
set "PGUSER="
set "PGPASSWORD="
set "PGSSLMODE="
set "PGOPTIONS="
set "DATABASE_URL="

rem Installation identity. The scheduled task passes the Fresh Isolated Environment id
rem (iso-YYYYMMDD-hex) as the first argument; no argument = the default installation.
rem QMS_INSTANCE_ID is always set explicitly so backend\server.js never follows the
rem machine-wide active-instance pointer onto another installation's data.
set "QMS_INSTANCE_ARG=%~1"
set "QMS_INSTANCE_ID=default"
if defined ALLUSERSPROFILE (
    set "INSTANCES_ROOT=%ALLUSERSPROFILE%\HitzQMS-Instances"
) else (
    set "INSTANCES_ROOT=C:\ProgramData\HitzQMS-Instances"
)
if not defined QMS_INSTANCE_ARG goto instance_default
rem Validate inside PowerShell from the environment (no command-line interpolation of the value).
set "QMS_INSTANCE_OK="
for /f "usebackq delims=" %%A in (`powershell.exe -NoProfile -NonInteractive -Command "if ($env:QMS_INSTANCE_ARG -cmatch '^iso-[0-9]{8}-[0-9a-f]{6,12}$') { 'ok' }" 2^>nul`) do set "QMS_INSTANCE_OK=%%A"
if not "!QMS_INSTANCE_OK!"=="ok" (
    if not exist "!INSTANCES_ROOT!" mkdir "!INSTANCES_ROOT!"
    echo [!date! !time!] ERROR: invalid HitzQMS instance id argument. Backend not started. >> "!INSTANCES_ROOT!\backend-launch-errors.log"
    exit /b 2
)
set "QMS_INSTANCE_ID=!QMS_INSTANCE_ARG!"
set "PROGRAMDATA_DIR=!INSTANCES_ROOT!\!QMS_INSTANCE_ARG!"
set "PG_SERVICE=HitzQMS-PostgreSQL-!QMS_INSTANCE_ARG!"
if not exist "!PROGRAMDATA_DIR!\credentials.json" (
    echo [!date! !time!] ERROR: instance !QMS_INSTANCE_ARG! has no credentials.json. Backend not started. >> "!INSTANCES_ROOT!\backend-launch-errors.log"
    exit /b 3
)
goto instance_resolved

:instance_default
rem HitzQMS Universal ProgramData root
if defined QMS_PROGRAMDATA_DIR (
    set "PROGRAMDATA_DIR=%QMS_PROGRAMDATA_DIR%"
) else (
    set "PROGRAMDATA_DIR=C:\ProgramData\HitzQMS"
)
if defined QMS_PG_SERVICE_NAME (
    set "PG_SERVICE=%QMS_PG_SERVICE_NAME%"
) else (
    set "PG_SERVICE=HitzQMS-PostgreSQL"
)

:instance_resolved
set "RUNTIME_JSON=%PROGRAMDATA_DIR%\qms-runtime.json"
set "CREDS_JSON=%PROGRAMDATA_DIR%\credentials.json"
set "LOG_FILE=%PROGRAMDATA_DIR%\backend-service.log"
set "PORT=5200"

if not exist "%PROGRAMDATA_DIR%" mkdir "%PROGRAMDATA_DIR%"

set "CFG_PORT="
if exist "%RUNTIME_JSON%" (
    for /f "usebackq delims=" %%A in (`powershell.exe -NoProfile -NonInteractive -Command "try { $r = Get-Content -LiteralPath $env:RUNTIME_JSON -Raw | ConvertFrom-Json; $p = [int]$r.serverPort; if ($p -ge 1024 -and $p -le 65535 -and $p -ne 5000 -and $p -ne 5100) { $p } } catch {}" 2^>nul`) do (
        set "CFG_PORT=%%A"
    )
)
if defined CFG_PORT (
    set "NON_NUM="
    for /f "delims=0123456789" %%X in ("!CFG_PORT!") do set "NON_NUM=%%X"
    if defined NON_NUM set "CFG_PORT="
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
    echo [!date! !time!] ERROR: Hospital-QMS.exe not found at "!EXE!". HitzQMS backend was not started. >> "!LOG_FILE!"
    exit /b 1
)

if not exist "%SERVER_JS%" (
    echo [!date! !time!] ERROR: backend\server.js not found at "!SERVER_JS!". >> "!LOG_FILE!"
    exit /b 1
)

if not exist "%ROOT_DIR%v8_context_snapshot.bin" (
    echo [!date! !time!] ERROR: v8_context_snapshot.bin missing beside Hospital-QMS.exe at "!ROOT_DIR!". >> "!LOG_FILE!"
    exit /b 1
)
if not exist "%ROOT_DIR%snapshot_blob.bin" (
    echo [!date! !time!] ERROR: snapshot_blob.bin missing beside Hospital-QMS.exe at "!ROOT_DIR!". >> "!LOG_FILE!"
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

rem IMPORTANT: inside a parenthesised block, cmd expands %VAR% while PARSING the block, so a
rem ")" in a value - or an unescaped ")" in echo text - closes the block early. cmd then prints
rem "... was unexpected at this time." and the whole launcher exits with 255 before writing a
rem single log line (the v2.0.2 Stage 9 failure). Inside blocks use only !VAR! (expanded after
rem parsing) and keep literal parentheses out of echo text. tests\installerFailureInjection.test.js
rem runs this launcher under cmd.exe to prove it parses.
if exist "%ENSURE%" (
    if not defined QMS_LAUNCHER_DRYRUN echo [!date! !time!] Ensuring HitzQMS PostgreSQL service !PG_SERVICE! at !PROGRAMDATA_DIR! is ready before starting Express on port !PORT!. >> "!LOG_FILE!"
    if not defined QMS_LAUNCHER_DRYRUN (
        powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "!ENSURE!" -QmsEndpointHttpPort !PORT! -QmsEndpointRuntimePath "!RUNTIME_JSON!" -QmsEndpointCredentialsPath "!CREDS_JSON!" -QmsEndpointServiceName "!PG_SERVICE!" -QmsEndpointLogPath "!LOG_FILE!" -QmsEndpointMaxWaitSeconds 15 >> "!LOG_FILE!" 2>&1
        if errorlevel 1 (
            echo [!date! !time!] WARN: HitzQMS PostgreSQL is not yet accepting connections after 15s pre-check. Express will start and continue bounded startup retries. Log: !LOG_FILE! and !PROGRAMDATA_DIR!\pg-install.log >> "!LOG_FILE!"
        )
    )
)

rem Dry run (install-backend-service.ps1 runs this before registering the scheduled task):
rem every block above has been parsed and every file check passed; stop before starting Express.
if defined QMS_LAUNCHER_DRYRUN (
    echo QMS_LAUNCHER_DRYRUN_OK port=!PORT! programData=!PROGRAMDATA_DIR! exe=!EXE!
    exit /b 0
)

echo [%date% %time%] Starting HitzQMS backend on port %PORT%. ProgramData=%PROGRAMDATA_DIR% >> "%LOG_FILE%"
"%EXE%" "%SERVER_JS%" >> "%LOG_FILE%" 2>&1
echo [%date% %time%] Backend process exited with code %errorlevel%. Next attempt in !DELAY! seconds. >> "%LOG_FILE%"
timeout /t !DELAY! /nobreak >nul
if !DELAY! LSS 30 set /a DELAY=!DELAY!+5
goto run_loop
