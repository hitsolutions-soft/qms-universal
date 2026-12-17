# =====================================================================
# HitzQMS Companion Rollback Script (rollback_update.ps1)
# Verifies backup integrity before restore, deletes added files,
# restores original files, verifies restored hashes, and performs
# role-appropriate runtime verification.
# =====================================================================
[CmdletBinding()]
param (
    [string]$InstallPath = 'C:\Program Files\Hospital-QMS',
    [string]$DataPath = 'C:\ProgramData\HospitalQMS',
    [string]$BackupDir = '',
    [ValidateSet('Auto', 'Server', 'Kiosk')]
    [string]$Role = 'Auto',
    [int]$HealthCheckTimeoutSec = 35,
    [int]$BackendPort = 5000,
    [switch]$SkipProcessRestart
)

$ErrorActionPreference = 'Stop'

# Configure persistent redacted logging
$LogDir = Join-Path $DataPath 'logs'
if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
}
$timestamp = (Get-Date).ToString('yyyyMMdd_HHmmss')
$LogFile = Join-Path $LogDir "rollback_$timestamp.log"

function Write-Log([string]$msg, [string]$level = 'INFO') {
    $now = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    $prefix = "[$now] [$level]"

    # Redact sensitive values
    $redacted = $msg -replace '(?i)(password\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]' `
                     -replace '(?i)(token\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]' `
                     -replace '(?i)(bearer\s+)[a-zA-Z0-9\-_.]+', '$1[REDACTED]'

    switch ($level) {
        'ERROR' { Write-Host "$prefix $redacted" -ForegroundColor Red }
        'WARN'  { Write-Host "$prefix $redacted" -ForegroundColor Yellow }
        'OK'    { Write-Host "$prefix $redacted" -ForegroundColor Green }
        default { Write-Host "$prefix $redacted" -ForegroundColor Cyan }
    }

    try {
        Add-Content -Path $LogFile -Value "$prefix $redacted" -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {}
}

function Stop-TargetProcesses([string]$targetDir) {
    if ([string]::IsNullOrWhiteSpace($targetDir) -or (-not (Test-Path $targetDir))) {
        return
    }
    $normTarget = [System.IO.Path]::GetFullPath($targetDir).TrimEnd('\')
    $processNames = @('Hospital-QMS', 'electron', 'node')
    $procs = Get-Process -Name $processNames -ErrorAction SilentlyContinue

    foreach ($p in $procs) {
        $exePath = $null
        try {
            $exePath = $p.Path
        } catch {}

        if ([string]::IsNullOrWhiteSpace($exePath)) {
            try {
                $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.Id)" -ErrorAction SilentlyContinue
                if ($cim -and $cim.ExecutablePath) {
                    $exePath = $cim.ExecutablePath
                }
            } catch {}
        }

        # Defect 3: Require exact verified executable path under target install.
        # Unknown/unreadable paths must FAIL CLOSED (leave untouched).
        if ([string]::IsNullOrWhiteSpace($exePath)) {
            Write-Log "Process PID $($p.Id) ($($p.ProcessName)) path unreadable or inaccessible. Leaving untouched (fail closed)." 'WARN'
            continue
        }

        $normExe = [System.IO.Path]::GetFullPath($exePath)
        if ($normExe.StartsWith($normTarget + '\', [System.StringComparison]::OrdinalIgnoreCase) -or ($normExe -eq $normTarget)) {
            Write-Log "Terminating verified installation process PID $($p.Id) ($($p.ProcessName)) at '$normExe'" 'INFO'
            try {
                Stop-Process -Id $p.Id -Force -ErrorAction Stop
            } catch {
                Write-Log "Unable to terminate PID $($p.Id): $_" 'WARN'
            }
        } else {
            Write-Log "Process PID $($p.Id) ($($p.ProcessName)) at '$normExe' is outside target. Leaving untouched." 'INFO'
        }
    }
    Start-Sleep -Seconds 2

    # Verification: Abort if a verified target process cannot be stopped!
    $postProcs = Get-Process -Name $processNames -ErrorAction SilentlyContinue
    $unstoppableCount = 0
    foreach ($pp in $postProcs) {
        $pPath = $null
        try { $pPath = $pp.Path } catch {}
        if ([string]::IsNullOrWhiteSpace($pPath)) {
            try {
                $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $($pp.Id)" -ErrorAction SilentlyContinue
                if ($cim -and $cim.ExecutablePath) { $pPath = $cim.ExecutablePath }
            } catch {}
        }
        if (-not [string]::IsNullOrWhiteSpace($pPath)) {
            $normP = [System.IO.Path]::GetFullPath($pPath)
            if ($normP.StartsWith($normTarget + '\', [System.StringComparison]::OrdinalIgnoreCase) -or ($normP -eq $normTarget)) {
                Write-Log "[FATAL] Target process PID $($pp.Id) ($($pp.ProcessName)) at '$normP' is still running and could not be stopped. Aborting rollback before mutation." 'ERROR'
                $unstoppableCount++
            }
        }
    }
    if ($unstoppableCount -gt 0) {
        exit 1
    }
}

Write-Host "=====================================================================" -ForegroundColor Yellow
Write-Host "             HITZQMS UPDATE ROLLBACK SCRIPT" -ForegroundColor Yellow
Write-Host "=====================================================================" -ForegroundColor Yellow
Write-Log "Initiating rollback process."
Write-Log "Persistent log file: $LogFile"

$appRoot = Join-Path $InstallPath 'resources\app'
if (-not (Test-Path $appRoot)) {
    Write-Log "Target application directory not found: $appRoot" 'ERROR'
    exit 1
}

# Resolve backup directory
if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    $latestPointer = Join-Path $DataPath 'backups\latest_update_backup.txt'
    if (Test-Path $latestPointer) {
        $BackupDir = (Get-Content -Path $latestPointer -Raw -ErrorAction SilentlyContinue).Trim()
    }
}

if ([string]::IsNullOrWhiteSpace($BackupDir) -or (-not (Test-Path $BackupDir))) {
    Write-Log "No valid backup directory found at: '$BackupDir'" 'ERROR'
    Write-Log "Please specify backup path explicitly: -BackupDir 'C:\ProgramData\HospitalQMS\backups\pre-update-...'" 'ERROR'
    exit 1
}

$backupManifestPath = Join-Path $BackupDir 'backup-manifest.json'
if (-not (Test-Path $backupManifestPath)) {
    Write-Log "Missing backup-manifest.json inside: $BackupDir. Cannot guarantee safe restore." 'ERROR'
    exit 1
}

$backupManifest = Get-Content -Path $backupManifestPath -Raw | ConvertFrom-Json
$effectiveRole = if ($Role -eq 'Auto') {
    if ($backupManifest.role) { $backupManifest.role } else { 'Server' }
} else {
    $Role
}

Write-Log "Restoring from backup created at: $($backupManifest.timestamp)"
Write-Log "Target version before update:     $($backupManifest.sourceVersion)"
Write-Log "Target application root:          $appRoot"
Write-Log "Effective rollback role:          $effectiveRole"

# Defect 2: Step 1 - Validate backup archive completeness and hashes BEFORE touching target files
Write-Log "Preflight: Verifying backup archive integrity and checksums..."
$backupIntegrityFailed = $false
foreach ($item in $backupManifest.backedUpFiles) {
    $backupSrc = Join-Path $BackupDir $item.relative
    if (-not (Test-Path $backupSrc)) {
        Write-Log "Backup archive incomplete: missing required file '$backupSrc'" 'ERROR'
        $backupIntegrityFailed = $true
        continue
    }

    $computedHash = (Get-FileHash -Path $backupSrc -Algorithm SHA256).Hash.ToUpper()
    if ($computedHash -ne $item.hash.ToUpper()) {
        Write-Log "Backup file corrupted: '$backupSrc' (Hash mismatch: expected $($item.hash), found $computedHash)" 'ERROR'
        $backupIntegrityFailed = $true
    }
}

if ($backupIntegrityFailed) {
    Write-Log "[FATAL] Backup validation failed. Target installation was NOT modified. Exiting with error code 1." 'ERROR'
    exit 1
}
Write-Log "All $($backupManifest.backedUpFiles.Count) backup files verified intact." 'OK'

# Schema-aware rollback guard: refuse binary rollback if the local PostgreSQL database has applied
# migrations newer than what the older backup binary supports (e.g. migrations added by the update).
if ($effectiveRole -eq 'Server') {
    $dbHighestNum = 0
    $dbHighestFile = ''
    $dbAppliedFiles = @()
    $credsPath = Join-Path $DataPath 'credentials.json'
    $psqlCandidates = @(
        (Join-Path $InstallPath 'resources\pgsql\bin\psql.exe'),
        'C:\Program Files\HitzQMS\resources\pgsql\bin\psql.exe',
        'C:\Program Files\Hospital-QMS\resources\pgsql\bin\psql.exe'
    )
    $psqlExe = $psqlCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
    if ($psqlExe -and (Test-Path -LiteralPath $credsPath)) {
        $prevPass = $env:PGPASSWORD
        $prevTimeout = $env:PGCONNECT_TIMEOUT
        try {
            $creds = Get-Content -LiteralPath $credsPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $dbHost = if ($creds.host) { [string]$creds.host } else { '127.0.0.1' }
            $dbPort = if ($creds.port) { [int]$creds.port } else { 5435 }
            $dbName = if ($creds.database) { [string]$creds.database } else { 'hospital_qms' }
            $dbUser = if ($creds.user) { [string]$creds.user } else { 'qms_app' }
            $env:PGPASSWORD = if ($creds.password) { [string]$creds.password } else { '' }
            $env:PGCONNECT_TIMEOUT = '3'
            $rows = & $psqlExe -q -t -A -h $dbHost -p $dbPort -U $dbUser -d $dbName -c "SELECT filename FROM public.schema_migrations ORDER BY filename;" 2>$null
            if ($LASTEXITCODE -eq 0 -and $rows) {
                foreach ($r in $rows) {
                    $fn = ([string]$r).Trim()
                    if (-not $fn) { continue }
                    $dbAppliedFiles += $fn
                    if ($fn -match '^(\d+)_') {
                        $n = [int]$Matches[1]
                        if ($n -gt $dbHighestNum -or ($n -eq $dbHighestNum -and $fn -gt $dbHighestFile)) {
                            $dbHighestNum = $n
                            $dbHighestFile = $fn
                        }
                    }
                }
            }
        } catch {}
        finally {
            if ($null -eq $prevPass) { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue } else { $env:PGPASSWORD = $prevPass }
            if ($null -eq $prevTimeout) { Remove-Item Env:PGCONNECT_TIMEOUT -ErrorAction SilentlyContinue } else { $env:PGCONNECT_TIMEOUT = $prevTimeout }
        }
    }

    # Compute which migrations would be removed by rollback (addedFiles under backend/db/migrations/)
    $addedMigFiles = @()
    if ($backupManifest.addedFiles) {
        foreach ($af in $backupManifest.addedFiles) {
            $normAf = ([string]$af) -replace '\\', '/'
            if ($normAf -match '^backend/db/migrations/([^/]+\.sql)$') {
                $addedMigFiles += $Matches[1]
            }
        }
    }
    $appliedRemovedMigs = @($addedMigFiles | Where-Object { $dbAppliedFiles -contains $_ })
    $sourceMaxMig = 0
    if ($null -ne $backupManifest.sourceHighestAppliedMigrationNumber) {
        [void][int]::TryParse([string]$backupManifest.sourceHighestAppliedMigrationNumber, [ref]$sourceMaxMig)
    }
    if ($appliedRemovedMigs.Count -gt 0 -or ($sourceMaxMig -gt 0 -and $dbHighestNum -gt $sourceMaxMig)) {
        Write-Log "[FATAL] SCHEMA_ROLLBACK_BLOCKED: Refusing binary rollback to version $($backupManifest.sourceVersion) because the local database already has newer migration(s) applied (highest=#$dbHighestNum $dbHighestFile; update-introduced applied=$($appliedRemovedMigs -join ', ')). Restore a verified pre-upgrade database backup first or stay on the newer binary. Target installation was NOT modified." 'ERROR'
        exit 1
    }
}

# Defect 3: Step 2 - Terminate running processes strictly belonging to target installation
Write-Log "Stopping running processes belonging to target installation: $InstallPath"
Stop-TargetProcesses -targetDir $InstallPath

# Defect 2: Step 3 - Delete newly added files introduced by this update and verify removal
if ($backupManifest.addedFiles) {
    Write-Log "Removing $($backupManifest.addedFiles.Count) newly added file(s) introduced by this update..."
    $removalErrors = 0
    foreach ($addedRel in $backupManifest.addedFiles) {
        $addedDest = Join-Path $appRoot $addedRel
        if (Test-Path $addedDest) {
            try {
                Remove-Item -Path $addedDest -Force -Recurse -ErrorAction Stop
                Write-Log "  [OK] Removed update-introduced file: $addedRel" 'OK'
            } catch {
                Write-Log "  [ERROR] Could not remove file: $addedDest - $_" 'ERROR'
                $removalErrors++
            }
        }
    }

    # Verify all added files are truly removed
    foreach ($addedRel in $backupManifest.addedFiles) {
        $addedDest = Join-Path $appRoot $addedRel
        if (Test-Path $addedDest) {
            Write-Log "FATAL: Update-introduced file still exists after removal: $addedRel" 'ERROR'
            $removalErrors++
        }
    }

    if ($removalErrors -gt 0) {
        Write-Log "Rollback failed to remove update-introduced files ($removalErrors errors)." 'ERROR'
        exit 1
    }
}

# Defect 2: Step 4 - Restore backed-up files
Write-Log "Restoring backed-up original files to: $appRoot"
$restoreErrors = 0
foreach ($item in $backupManifest.backedUpFiles) {
    $srcFile = Join-Path $BackupDir $item.relative
    $destFile = Join-Path $appRoot $item.relative
    try {
        $destDir = Split-Path -Parent $destFile
        if (-not (Test-Path $destDir)) {
            New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        Copy-Item -Path $srcFile -Destination $destFile -Force -ErrorAction Stop
    } catch {
        Write-Log "Failed to restore: $item.relative - $_" 'ERROR'
        $restoreErrors++
    }
}

if ($restoreErrors -gt 0) {
    Write-Log "Rollback copy encountered $restoreErrors file copy error(s)!" 'ERROR'
    exit 1
}

# Defect 2: Step 5 - Post-restore hash verification: confirm every restored file matches pre-update hash
Write-Log "Verifying checksums of restored files..."
$restoredHashErrors = 0
foreach ($item in $backupManifest.backedUpFiles) {
    $restoredFile = Join-Path $appRoot $item.relative
    if (-not (Test-Path $restoredFile)) {
        Write-Log "Restored file missing: $restoredFile" 'ERROR'
        $restoredHashErrors++
        continue
    }

    $restoredHash = (Get-FileHash -Path $restoredFile -Algorithm SHA256).Hash.ToUpper()
    if ($restoredHash -ne $item.hash.ToUpper()) {
        Write-Log "Restored file hash mismatch: $restoredFile (Expected $($item.hash), found $restoredHash)" 'ERROR'
        $restoredHashErrors++
    }
}

if ($restoredHashErrors -gt 0) {
    Write-Log "Restored file verification failed with $restoredHashErrors error(s)!" 'ERROR'
    exit 1
}
Write-Log "All $($backupManifest.backedUpFiles.Count) restored files verified matching pre-update baselines." 'OK'

# Defect 2 & Defect 1: Step 6 - Role-appropriate runtime health checks
if (-not $SkipProcessRestart) {
    $exePath = Join-Path $InstallPath 'Hospital-QMS.exe'

    if ($effectiveRole -eq 'Kiosk') {
        Write-Log "====================================================================="
        Write-Log " [KIOSK MODE] Remote kiosk rollback completed" 'OK'
        Write-Log " - Local backend service: NOT started" 'OK'
        Write-Log " - PostgreSQL database:   NOT started or altered" 'OK'
        Write-Log " - Remote server config:  Preserved" 'OK'
        Write-Log "====================================================================="

        if (Test-Path $exePath) {
            Write-Log "Relaunching Hospital-QMS Kiosk interface via: $exePath"
            Start-Process -FilePath $exePath
            Write-Log "Kiosk application launched." 'OK'
        }
    } else {
        # SERVER MODE
        $startBat = Join-Path $DataPath 'start-backend-service.bat'
        if (Test-Path $startBat) {
            Write-Log "Restarting backend service via: $startBat"
            Start-Process -FilePath 'cmd.exe' -ArgumentList "/c `"$startBat`"" -WindowStyle Hidden
        } elseif (Test-Path $exePath) {
            Write-Log "Restarting application via: $exePath"
            Start-Process -FilePath $exePath
        }

        Write-Log "Waiting for restored backend service to respond (timeout: ${HealthCheckTimeoutSec}s)..."
        $healthOk = $false
        $deadline = (Get-Date).AddSeconds($HealthCheckTimeoutSec)

        while ((Get-Date) -lt $deadline) {
            # Reset validation flags on EACH attempt
            $isQmsConfirmed = $false
            $dbConnectedConfirmed = $false

            try {
                $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$BackendPort/api/health" -TimeoutSec 3 -ErrorAction SilentlyContinue
                if ($resp -and ($resp.status -eq 'ok' -or $resp.serverStatus -eq 'ONLINE')) {
                    if (($resp.service -and $resp.service -eq 'HitzQMS') -or
                        ($resp.app -and $resp.app -eq 'hospital-qms') -or
                        ($resp.productName -and $resp.productName -eq 'HitzQMS') -or
                        ($resp.queueManagementSystem -eq $true)) {
                        $isQmsConfirmed = $true
                    }

                    # Require exact database CONNECTED status. Reject explicit disconnected/error states!
                    $rawDbStatus = if ($resp.databaseStatus) { $resp.databaseStatus } else { $resp.database }
                    $isExplicitDisconnected = ($rawDbStatus -match '(?i)disconnect|error|failed|degraded|down') -or
                                              ($resp.db -and $resp.db.connected -eq $false) -or
                                              ($resp.localDatabase -and $resp.localDatabase.connected -eq $false)

                    $isExactConnected = (-not $isExplicitDisconnected) -and (
                        ($rawDbStatus -eq 'CONNECTED') -or
                        ($rawDbStatus -eq 'Connected') -or
                        ($resp.db -and $resp.db.connected -eq $true) -or
                        ($resp.localDatabase -and $resp.localDatabase.connected -eq $true)
                    )

                    if ($isExactConnected) {
                        $dbConnectedConfirmed = $true
                    }

                    if ($isQmsConfirmed -and $dbConnectedConfirmed) {
                        Write-Log "Restored backend health confirmed: status=$($resp.status), service=$($resp.service), app=$($resp.app), database=$rawDbStatus" 'OK'
                        $healthOk = $true
                        break
                    }
                }
            } catch {}
            Start-Sleep -Seconds 2
        }

        if (-not $healthOk) {
            Write-Log "Restored backend service failed health check within ${HealthCheckTimeoutSec}s!" 'ERROR'
            exit 1
        }

        # Enforce port listener ownership on restored runtime
        $portListenerPid = $null
        try {
            $tcpConn = Get-NetTCPConnection -LocalPort $BackendPort -State Listen -ErrorAction SilentlyContinue
            if ($tcpConn) { $portListenerPid = $tcpConn[0].OwningProcess }
        } catch {}
        if (-not $portListenerPid) {
            $netstatOut = netstat -ano | findstr ":$BackendPort" | findstr "LISTENING"
            if ($netstatOut) {
                $parts = (-split $netstatOut[0].Trim())
                $portListenerPid = [int]$parts[-1]
            }
        }
        if ($portListenerPid) {
            $listenerExe = $null
            $listenerCmd = $null
            try { $listenerExe = (Get-Process -Id $portListenerPid -ErrorAction SilentlyContinue).Path } catch {}
            try {
                $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $portListenerPid" -ErrorAction SilentlyContinue
                if ($cim) {
                    if (-not $listenerExe) { $listenerExe = $cim.ExecutablePath }
                    $listenerCmd = $cim.CommandLine
                }
            } catch {}
            $normInstall = [System.IO.Path]::GetFullPath($InstallPath).TrimEnd('\')
            $normData = [System.IO.Path]::GetFullPath($DataPath).TrimEnd('\')
            $isOwned = $false
            if ($listenerExe) {
                $normExe = [System.IO.Path]::GetFullPath($listenerExe)
                if ($normExe.StartsWith($normInstall + '\', [System.StringComparison]::OrdinalIgnoreCase) -or ($normExe -eq $normInstall)) {
                    $isOwned = $true
                }
                if (-not $isOwned -and $listenerCmd) {
                    if ($listenerCmd.IndexOf($normInstall, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                        $listenerCmd.IndexOf($normData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                        $isOwned = $true
                    }
                }
            }
            if (-not $isOwned) {
                Write-Log "FATAL: Restored port $BackendPort listener (PID $portListenerPid, '$listenerExe') is NOT owned by target installation '$InstallPath'!" 'ERROR'
                exit 1
            }
            Write-Log "Restored port $BackendPort listener ownership verified (PID $portListenerPid)." 'OK'
        }
    }
}

Write-Host "=====================================================================" -ForegroundColor Green
Write-Host " [SUCCESS] Rollback completed and verified successfully!" -ForegroundColor Green
Write-Host "=====================================================================" -ForegroundColor Green
Write-Log "Original version ($($backupManifest.sourceVersion)) restored cleanly."
Write-Log "Rollback log saved at: $LogFile"
exit 0
