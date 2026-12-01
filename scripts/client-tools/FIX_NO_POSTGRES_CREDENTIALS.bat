@echo off
setlocal EnableExtensions EnableDelayedExpansion
title HitzQMS - Fix Missing PostgreSQL Credentials
color 0A

REM ============================================================================
REM  Fixes: Connection Error: No PostgreSQL credentials found
REM  UI:    Database Connection Required / LOCAL DATABASE Disconnected
REM
REM  Safe actions only:
REM    - restore credentials.json from HospitalQMS backups if missing
REM    - repair ACL so the logged-in user can read credentials.json
REM    - start HospitalQMS-PostgreSQL and wait for the configured port
REM  Never deletes pgdata, never invents a new password, never enables cloud sync
REM ============================================================================

net session >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [INFO] Administrator rights required.
  echo         Requesting elevation...
  echo.
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "PD=C:\ProgramData\HospitalQMS"
set "CREDS=%PD%\credentials.json"
set "RUNTIME=%PD%\qms-runtime.json"
set "PGDATA=%PD%\pgdata"
set "SERVICE=HospitalQMS-PostgreSQL"
set "LOG=%PD%\fix-no-postgres-credentials.log"
set "PG_BIN=C:\Program Files\Hospital-QMS\resources\pgsql\bin"
set "PG_ISREADY=%PG_BIN%\pg_isready.exe"
set "PG_CTL=%PG_BIN%\pg_ctl.exe"
set "PORT=5433"

echo.
echo ================================================================
echo   HitzQMS - Fix "No PostgreSQL credentials found"
echo ================================================================
echo.
echo  [%date% %time%] Repair started >> "%LOG%"

if not exist "%PD%" (
  echo  [FAIL] Folder not found: %PD%
  echo         This PC does not have a HitzQMS Main Server / Combined install.
  echo         On a pure Client workstation, use Search Network / Main Server IP
  echo         instead of local PostgreSQL credentials.
  echo  [%date% %time%] FAIL missing ProgramData >> "%LOG%"
  goto :END_FAIL
)

if exist "%PD%\installation-mode.txt" (
  set /p MODE=<"%PD%\installation-mode.txt"
  echo  [INFO] installation-mode: !MODE!
  echo  [%date% %time%] mode=!MODE! >> "%LOG%"
)

REM Resolve port from credentials / runtime (do not hardcode when known)
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p=5433; foreach($f in @('%CREDS%','%RUNTIME%')){ if(Test-Path -LiteralPath $f){ try{ $j=Get-Content -LiteralPath $f -Raw -ErrorAction Stop ^| ConvertFrom-Json; if($j.port){$p=[int]$j.port} elseif($j.databasePort){$p=[int]$j.databasePort} } catch{} } }; Set-Content -LiteralPath '%TEMP%\hitzqms_db_port.txt' -Value $p -NoNewline"
if exist "%TEMP%\hitzqms_db_port.txt" (
  set /p PORT=<"%TEMP%\hitzqms_db_port.txt"
  del /f /q "%TEMP%\hitzqms_db_port.txt" >nul 2>&1
)
echo  [INFO] Database port: %PORT%

echo.
echo  [1/5] Checking credentials.json ...
set "CREDS_OK=0"
if exist "%CREDS%" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "try { $j=Get-Content -LiteralPath '%CREDS%' -Raw -ErrorAction Stop ^| ConvertFrom-Json; if($j.database -and $j.user -and $j.password -and ($j.host -or $j.port)){ exit 0 } else { exit 2 } } catch { exit 1 }"
  if not errorlevel 1 (
    set "CREDS_OK=1"
    echo         Present and readable.
  ) else (
    echo         Present but invalid / unreadable — will try backup restore.
    echo  [%date% %time%] credentials invalid/unreadable >> "%LOG%"
  )
) else (
  echo         MISSING — searching backups...
  echo  [%date% %time%] credentials missing >> "%LOG%"
)

if "!CREDS_OK!"=="0" (
  echo  [2/5] Restoring credentials.json from backup (if available)...
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$ErrorActionPreference='Stop'; $dest='%CREDS%'; $pd='%PD%'; $cands=@(); foreach($root in @((Join-Path $pd 'upgrade-backups'),(Join-Path $pd 'backups'),(Join-Path $pd 'version-check-backups'))){ if(Test-Path $root){ $cands += Get-ChildItem -LiteralPath $root -Recurse -Filter 'credentials.json' -File -ErrorAction SilentlyContinue } }; $cands = $cands ^| Sort-Object LastWriteTime -Descending; $picked=$null; foreach($c in $cands){ try{ $j=Get-Content -LiteralPath $c.FullName -Raw ^| ConvertFrom-Json; if($j.database -and $j.user -and $j.password -and ($j.host -or $j.port)){ $picked=$c; break } } catch{} }; if(-not $picked){ Write-Host '         [FAIL] No valid credentials.json backup found.'; exit 3 }; if(Test-Path -LiteralPath $dest){ $bak=Join-Path $pd ('credentials.json.broken_' + (Get-Date -Format 'yyyyMMdd_HHmmss')); Copy-Item -LiteralPath $dest -Destination $bak -Force; Write-Host ('         Backed up broken file to ' + $bak) }; Copy-Item -LiteralPath $picked.FullName -Destination $dest -Force; Write-Host ('         Restored from: ' + $picked.FullName); exit 0"
  if errorlevel 1 (
    echo.
    echo  [FAIL] Cannot recreate credentials without a hospital backup.
    echo         Restore "%CREDS%" from your backup, then re-run this file.
    echo         Do NOT re-init PostgreSQL — that would risk hospital data.
    echo  [%date% %time%] FAIL no backup to restore >> "%LOG%"
    goto :END_FAIL
  )
  set "CREDS_OK=1"
) else (
  echo  [2/5] Credentials already valid — skip restore.
)

echo  [3/5] Repairing credentials.json ACL for the logged-in user...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$path='%CREDS%'; $users=@(); try{ $ex=Get-CimInstance Win32_Process -Filter \"Name = 'explorer.exe'\" -ErrorAction SilentlyContinue ^| Select-Object -First 1; if($ex){ $o=Invoke-CimMethod -InputObject $ex -MethodName GetOwner -ErrorAction SilentlyContinue; if($o -and $o.User){ if($o.Domain){ $users += ($o.Domain + '\' + $o.User) } else { $users += $o.User } } } } catch{}; try{ $cu=(Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName; if($cu){ $users += $cu } } catch{}; if($env:USERNAME){ $users += $env:USERNAME }; $users = $users ^| Where-Object { $_ -and $_ -notmatch '(?i)^(SYSTEM|Administrators)$' } ^| Select-Object -Unique; icacls.exe $path /inheritance:r ^| Out-Null; icacls.exe $path /grant:r \"SYSTEM:(F)\" \"Administrators:(F)\" ^| Out-Null; foreach($u in $users){ icacls.exe $path /grant:r ($u + ':(R)') ^| Out-Null; Write-Host ('         Granted read to: ' + $u) }; if(-not $users){ Write-Host '         [WARN] Could not detect interactive user; SYSTEM/Administrators only.' }"
echo  [%date% %time%] ACL repaired >> "%LOG%"

echo  [4/5] Ensuring PostgreSQL cluster / service...
if not exist "%PGDATA%\PG_VERSION" (
  echo  [FAIL] Database cluster not found: %PGDATA%
  echo         Re-run Main Server / Combined installer on this PC.
  echo         Pure Client PCs do not host local PostgreSQL.
  echo  [%date% %time%] FAIL missing pgdata >> "%LOG%"
  goto :END_FAIL
)

sc.exe query "%SERVICE%" >nul 2>&1
if errorlevel 1 (
  echo         Service not registered — trying pg_ctl register...
  if exist "%PG_CTL%" (
    "%PG_CTL%" register -N "%SERVICE%" -D "%PGDATA%" -S auto -w -o "-p %PORT%" >> "%LOG%" 2>&1
  )
)

sc.exe config "%SERVICE%" start= auto >nul 2>&1
sc.exe failure "%SERVICE%" reset= 86400 actions= restart/5000/restart/10000/restart/60000 >nul 2>&1

if exist "%PGDATA%\postmaster.pid" (
  set "OLD_PID="
  set /p OLD_PID=<"%PGDATA%\postmaster.pid"
  if defined OLD_PID (
    tasklist /FI "PID eq !OLD_PID!" 2>nul | findstr /I /C:"!OLD_PID!" >nul
    if errorlevel 1 (
      echo         Removing stale postmaster.pid...
      del /f /q "%PGDATA%\postmaster.pid" >nul 2>&1
    )
  )
)

sc.exe query "%SERVICE%" | findstr /I "RUNNING" >nul
if errorlevel 1 (
  net start "%SERVICE%" >> "%LOG%" 2>&1
  if errorlevel 1 (
    if exist "%PG_CTL%" (
      "%PG_CTL%" start -D "%PGDATA%" -w -o "-p %PORT%" -l "%PD%\postgres-daemon.log" >> "%LOG%" 2>&1
    )
  )
) else (
  echo         Service already RUNNING.
)

echo  [5/5] Waiting for PostgreSQL on 127.0.0.1:%PORT% ...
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
  echo  [FAIL] Port %PORT% still not accepting connections.
  echo         Log: %LOG%
  echo  [%date% %time%] FAIL port not ready >> "%LOG%"
  goto :END_FAIL
)

echo.
echo ================================================================
echo   SUCCESS - credentials available and PostgreSQL listening
echo ================================================================
echo.
echo   Next steps on this PC:
echo     1. Close HitzQMS if it is still open
echo     2. Start HitzQMS again
echo     3. Click  "Retry Connection"
echo        (or "Launch Local / Offline Mode")
echo.
echo  [%date% %time%] SUCCESS port=%PORT% >> "%LOG%"
echo.
pause
exit /b 0

:END_FAIL
echo.
echo ================================================================
echo   FAILED - "No PostgreSQL credentials found" not fully fixed
echo ================================================================
echo.
echo   Check:
echo     - %CREDS%
echo     - backups under %PD%\upgrade-backups and %PD%\backups
echo     - service %SERVICE%
echo     - log %LOG%
echo.
pause
exit /b 1
