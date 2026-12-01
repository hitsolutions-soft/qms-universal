@echo off
setlocal EnableExtensions EnableDelayedExpansion
title HitzQMS - Fix Local PostgreSQL (ECONNREFUSED 5433)
color 0A

REM ============================================================================
REM  Fixes: Connection Error: connect ECONNREFUSED 127.0.0.1:5433
REM  Action: start HospitalQMS-PostgreSQL, clear stale PID, wait for port 5433
REM  Safe: does NOT delete pgdata, credentials, or hospital_qms data
REM ============================================================================

net session >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [INFO] Administrator rights required to start the database service.
  echo         Requesting elevation...
  echo.
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "SERVICE=HospitalQMS-PostgreSQL"
set "PGDATA=C:\ProgramData\HospitalQMS\pgdata"
set "PG_BIN=C:\Program Files\Hospital-QMS\resources\pgsql\bin"
set "PG_CTL=%PG_BIN%\pg_ctl.exe"
set "PG_ISREADY=%PG_BIN%\pg_isready.exe"
set "PORT=5433"
set "LOG=C:\ProgramData\HospitalQMS\fix-econnrefused-5433.log"

echo.
echo ================================================================
echo   HitzQMS - Fix Local Database Connection (port %PORT%)
echo ================================================================
echo.
echo  [%date% %time%] Repair started >> "%LOG%"

if not exist "%PGDATA%\PG_VERSION" (
  echo  [FAIL] Database cluster not found:
  echo         %PGDATA%
  echo         Re-run the Main Server installer on this PC.
  echo  [%date% %time%] FAIL missing PGDATA >> "%LOG%"
  goto :END_FAIL
)

echo  [1/5] Checking Windows service "%SERVICE%"...
sc.exe query "%SERVICE%" >nul 2>&1
if errorlevel 1 (
  echo  [WARN] Service is not registered. Trying pg_ctl register...
  if not exist "%PG_CTL%" (
    echo  [FAIL] pg_ctl.exe missing at:
    echo         %PG_CTL%
    echo  [%date% %time%] FAIL missing pg_ctl >> "%LOG%"
    goto :END_FAIL
  )
  "%PG_CTL%" register -N "%SERVICE%" -D "%PGDATA%" -S auto -w -o "-p %PORT%" >> "%LOG%" 2>&1
  sc.exe query "%SERVICE%" >nul 2>&1
  if errorlevel 1 (
    echo  [FAIL] Could not register "%SERVICE%".
    echo  [%date% %time%] FAIL register service >> "%LOG%"
    goto :END_FAIL
  )
)

sc.exe config "%SERVICE%" start= auto >nul 2>&1
sc.exe failure "%SERVICE%" reset= 86400 actions= restart/5000/restart/10000/restart/60000 >nul 2>&1

echo  [2/5] Clearing stale postmaster.pid if PostgreSQL is not running...
if exist "%PGDATA%\postmaster.pid" (
  set "OLD_PID="
  set /p OLD_PID=<"%PGDATA%\postmaster.pid"
  if defined OLD_PID (
    tasklist /FI "PID eq !OLD_PID!" 2>nul | findstr /I /C:"!OLD_PID!" >nul
    if errorlevel 1 (
      echo         Removing stale PID file ^(old PID !OLD_PID!^)...
      del /f /q "%PGDATA%\postmaster.pid" >nul 2>&1
      echo  [%date% %time%] Removed stale postmaster.pid !OLD_PID! >> "%LOG%"
    )
  )
)

echo  [3/5] Starting "%SERVICE%"...
sc.exe query "%SERVICE%" | findstr /I "RUNNING" >nul
if errorlevel 1 (
  net start "%SERVICE%" >> "%LOG%" 2>&1
  if errorlevel 1 (
    echo  [WARN] net start failed. Trying pg_ctl start...
    if exist "%PG_CTL%" (
      "%PG_CTL%" start -D "%PGDATA%" -w -o "-p %PORT%" -l "C:\ProgramData\HospitalQMS\postgres-daemon.log" >> "%LOG%" 2>&1
    )
  )
) else (
  echo         Service already RUNNING.
)

echo  [4/5] Waiting for PostgreSQL on 127.0.0.1:%PORT% ...
set "READY=0"
for /L %%I in (1,1,40) do (
  if "!READY!"=="0" (
    if exist "%PG_ISREADY%" (
      "%PG_ISREADY%" -h 127.0.0.1 -p %PORT% >nul 2>&1
      if not errorlevel 1 set "READY=1"
    ) else (
      powershell -NoProfile -Command ^
        "$c=New-Object Net.Sockets.TcpClient; try { $iar=$c.BeginConnect('127.0.0.1',%PORT%,$null,$null); if(-not $iar.AsyncWaitHandle.WaitOne(700,$false)){exit 1}; $c.EndConnect($iar); exit 0 } catch { exit 1 } finally { $c.Close() }" >nul 2>&1
      if not errorlevel 1 set "READY=1"
    )
    if "!READY!"=="0" (
      <nul set /p =.
      timeout /t 1 /nobreak >nul
    )
  )
)
echo.

if "!READY!"=="0" (
  echo  [FAIL] Port %PORT% still refused connections after waiting.
  echo         Check log: %LOG%
  echo         And: C:\ProgramData\HospitalQMS\postgres-daemon.log
  echo  [%date% %time%] FAIL port not ready >> "%LOG%"
  goto :END_FAIL
)

echo  [5/5] Verifying service state...
sc.exe query "%SERVICE%" | findstr /I "STATE"
echo.
echo ================================================================
echo   SUCCESS - Local PostgreSQL is accepting connections on %PORT%
echo ================================================================
echo.
echo   Next step in the HitzQMS window:
echo     1. Click  "Retry Connection"
echo     or
echo     2. Click  "Launch Local / Offline Mode"
echo.
echo  [%date% %time%] SUCCESS port %PORT% ready >> "%LOG%"
echo.
pause
exit /b 0

:END_FAIL
echo.
echo ================================================================
echo   FAILED - Database is still not reachable on port %PORT%
echo ================================================================
echo.
echo   Common causes:
echo   - HospitalQMS-PostgreSQL service crashed after boot
echo   - Stale lock / permission issue under %PGDATA%
echo   - Install path missing: %PG_BIN%
echo.
echo   Log written to:
echo   %LOG%
echo.
pause
exit /b 1
