# HitzQMS - Fix "No PostgreSQL credentials found"
# Safe: restore credentials from backup, fix ACL, start PG service.
# Never deletes pgdata, never invents passwords, never enables cloud sync.

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$global:HitzQmsFixLogLines = New-Object System.Collections.Generic.List[string]

function Log([string]$Message) {
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    [void]$global:HitzQmsFixLogLines.Add($line)
    Write-Host $Message
}

function Save-Log([int]$Code) {
    $text = $global:HitzQmsFixLogLines -join [Environment]::NewLine
    $desktop = Join-Path $env:USERPROFILE 'Desktop\HitzQMS_Credentials_Fix_Log.txt'
    try {
        $dir = 'C:\ProgramData\HospitalQMS'
        if (-not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
        }
        Set-Content -LiteralPath (Join-Path $dir 'fix-no-postgres-credentials.log') -Value $text -Encoding UTF8
    } catch {}
    try {
        Set-Content -LiteralPath $desktop -Value $text -Encoding UTF8
        Log ('Log saved: ' + $desktop)
    } catch {
        Log ('Could not write Desktop log: ' + $_.Exception.Message)
    }
    return $Code
}

function Test-CredObj($j) {
    return [bool]($j -and $j.database -and $j.user -and $j.password -and ($j.host -or $j.port))
}

$exitCode = 0
try {
    Log '=== HitzQMS credentials repair start ==='
    Log ('Computer: ' + $env:COMPUTERNAME)
    Log ('User: ' + $env:USERNAME)

    $pd = 'C:\ProgramData\HospitalQMS'
    $creds = Join-Path $pd 'credentials.json'
    $runtime = Join-Path $pd 'qms-runtime.json'
    $pgdata = Join-Path $pd 'pgdata'
    $service = 'HospitalQMS-PostgreSQL'
    $pgBin = 'C:\Program Files\Hospital-QMS\resources\pgsql\bin'
    $pgIsReady = Join-Path $pgBin 'pg_isready.exe'
    $pgCtl = Join-Path $pgBin 'pg_ctl.exe'
    $port = 5433

    if (-not (Test-Path -LiteralPath $pd)) {
        Log ('[FAIL] Missing folder: ' + $pd)
        Log 'This looks like a pure Client PC (no local Main Server database).'
        Log 'Local credentials.json is NOT used on pure clients.'
        Log 'In HitzQMS: Search Network OR enter Main Server IP:port, then Test & Save.'
        $exitCode = Save-Log 2
        exit $exitCode
    }

    $modeFile = Join-Path $pd 'installation-mode.txt'
    if (Test-Path -LiteralPath $modeFile) {
        Log ('installation-mode: ' + ((Get-Content -LiteralPath $modeFile -Raw).Trim()))
    }

    foreach ($f in @($creds, $runtime)) {
        if (Test-Path -LiteralPath $f) {
            try {
                $j = Get-Content -LiteralPath $f -Raw -ErrorAction Stop | ConvertFrom-Json
                if ($j.port) { $port = [int]$j.port }
                elseif ($j.databasePort) { $port = [int]$j.databasePort }
            } catch {}
        }
    }
    Log ('Database port: ' + $port)

    $credsOk = $false
    if (Test-Path -LiteralPath $creds) {
        try {
            $cur = Get-Content -LiteralPath $creds -Raw -ErrorAction Stop | ConvertFrom-Json
            if (Test-CredObj $cur) {
                $credsOk = $true
                Log '[1/5] credentials.json present and valid'
            } else {
                Log '[1/5] credentials.json present but INVALID'
            }
        } catch {
            Log '[1/5] credentials.json unreadable'
        }
    } else {
        Log '[1/5] credentials.json MISSING'
    }

    if (-not $credsOk) {
        Log '[2/5] Searching backups for credentials.json...'
        $cands = @()
        foreach ($root in @(
            (Join-Path $pd 'upgrade-backups'),
            (Join-Path $pd 'backups'),
            (Join-Path $pd 'version-check-backups')
        )) {
            if (Test-Path -LiteralPath $root) {
                $cands += Get-ChildItem -LiteralPath $root -Recurse -Filter 'credentials.json' -File -ErrorAction SilentlyContinue
            }
        }
        $cands = @($cands | Sort-Object LastWriteTime -Descending)
        $picked = $null
        foreach ($c in $cands) {
            try {
                $j = Get-Content -LiteralPath $c.FullName -Raw -ErrorAction Stop | ConvertFrom-Json
                if (Test-CredObj $j) { $picked = $c; break }
            } catch {}
        }
        if (-not $picked) {
            Log '[FAIL] No valid credentials backup found on this PC.'
            Log 'Restore credentials.json from hospital backup, then re-run.'
            Log 'Do NOT re-initialize PostgreSQL (hospital data risk).'
            $exitCode = Save-Log 3
            exit $exitCode
        }
        if (Test-Path -LiteralPath $creds) {
            $bak = Join-Path $pd ('credentials.json.broken_' + (Get-Date -Format 'yyyyMMdd_HHmmss'))
            Copy-Item -LiteralPath $creds -Destination $bak -Force
            Log ('Backed up broken file to: ' + $bak)
        }
        Copy-Item -LiteralPath $picked.FullName -Destination $creds -Force
        Log ('Restored credentials from: ' + $picked.FullName)
        $credsOk = $true
    } else {
        Log '[2/5] Skip restore (credentials already valid)'
    }

    Log '[3/5] Repairing ACL on credentials.json...'
    $users = New-Object System.Collections.Generic.List[string]
    try {
        $ex = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($ex) {
            $o = Invoke-CimMethod -InputObject $ex -MethodName GetOwner -ErrorAction SilentlyContinue
            if ($o -and $o.User) {
                if ($o.Domain) { [void]$users.Add(($o.Domain + '\' + $o.User)) }
                else { [void]$users.Add($o.User) }
            }
        }
    } catch {}
    try {
        $cu = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName
        if ($cu) { [void]$users.Add($cu) }
    } catch {}
    if ($env:USERNAME) { [void]$users.Add($env:USERNAME) }

    $uniq = $users | Where-Object { $_ -and $_ -notmatch '(?i)^(SYSTEM|Administrators)$' } | Select-Object -Unique
    cmd /c ('icacls "' + $creds + '" /inheritance:r') | Out-Null
    cmd /c ('icacls "' + $creds + '" /grant:r SYSTEM:(F) Administrators:(F)') | Out-Null
    foreach ($u in $uniq) {
        cmd /c ('icacls "' + $creds + '" /grant:r "' + $u + '":(R)') | Out-Null
        Log ('Granted read to: ' + $u)
    }

    Log '[4/5] Checking PostgreSQL cluster / service...'
    if (-not (Test-Path -LiteralPath (Join-Path $pgdata 'PG_VERSION'))) {
        Log ('[FAIL] Database cluster missing: ' + $pgdata)
        Log 'This PC is not hosting the Main Server database.'
        Log 'On a Client workstation: connect to Main Server IP (Search Network / Test & Save).'
        $exitCode = Save-Log 4
        exit $exitCode
    }

    $svc = Get-Service -Name $service -ErrorAction SilentlyContinue
    if (-not $svc) {
        Log 'Service not registered - trying pg_ctl register...'
        if (Test-Path -LiteralPath $pgCtl) {
            & $pgCtl register -N $service -D $pgdata -S auto -w -o ("-p " + $port) 2>&1 |
                ForEach-Object { Log (($_ | Out-String).Trim()) }
        }
        $svc = Get-Service -Name $service -ErrorAction SilentlyContinue
    }

    if ($svc) {
        try { Set-Service -Name $service -StartupType Automatic -ErrorAction SilentlyContinue } catch {}
        cmd /c ('sc.exe failure ' + $service + ' reset= 86400 actions= restart/5000/restart/10000/restart/60000') | Out-Null

        $pidFile = Join-Path $pgdata 'postmaster.pid'
        if (Test-Path -LiteralPath $pidFile) {
            try {
                $oldPid = (Get-Content -LiteralPath $pidFile -TotalCount 1).Trim()
                $alive = $false
                if ($oldPid) {
                    $alive = [bool](Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue)
                }
                if (-not $alive) {
                    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
                    Log 'Removed stale postmaster.pid'
                }
            } catch {}
        }

        $svc.Refresh()
        if ($svc.Status -ne 'Running') {
            Log 'Starting HospitalQMS-PostgreSQL...'
            try {
                Start-Service -Name $service -ErrorAction Stop
                Log 'Service started'
            } catch {
                Log ('Start-Service failed: ' + $_.Exception.Message)
                if (Test-Path -LiteralPath $pgCtl) {
                    & $pgCtl start -D $pgdata -w -o ("-p " + $port) -l (Join-Path $pd 'postgres-daemon.log') 2>&1 |
                        ForEach-Object { Log (($_ | Out-String).Trim()) }
                }
            }
        } else {
            Log 'Service already RUNNING'
        }
    } else {
        Log '[WARN] Could not register/find HospitalQMS-PostgreSQL service'
    }

    Log ('[5/5] Waiting for PostgreSQL on 127.0.0.1:' + $port + ' ...')
    $ready = $false
    for ($i = 1; $i -le 40; $i++) {
        if (Test-Path -LiteralPath $pgIsReady) {
            & $pgIsReady -h 127.0.0.1 -p $port 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        } else {
            try {
                $tcp = New-Object Net.Sockets.TcpClient
                $iar = $tcp.BeginConnect('127.0.0.1', $port, $null, $null)
                if ($iar.AsyncWaitHandle.WaitOne(700, $false)) {
                    $tcp.EndConnect($iar)
                    $ready = $true
                }
                $tcp.Close()
            } catch {}
            if ($ready) { break }
        }
        Start-Sleep -Seconds 1
    }

    if (-not $ready) {
        Log ('[FAIL] Port ' + $port + ' still not accepting connections')
        $exitCode = Save-Log 5
        exit $exitCode
    }

    Log 'SUCCESS - credentials available and PostgreSQL listening'
    Log 'Next: close HitzQMS, reopen it, click Retry Connection'
    $exitCode = Save-Log 0
} catch {
    Log ('[FATAL] ' + $_.Exception.Message)
    $exitCode = Save-Log 99
}

exit $exitCode

