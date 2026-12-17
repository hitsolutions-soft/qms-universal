# =====================================================================
# HitzQMS Companion Update Script (apply_update.ps1)
# Role-separated, hash-validated, PowerShell 5.1 compatible updater.
# =====================================================================
[CmdletBinding()]
param (
    [string]$InstallPath = 'C:\Program Files\Hospital-QMS',
    [string]$DataPath = 'C:\ProgramData\HospitalQMS',
    [ValidateSet('Auto', 'Server', 'Kiosk')]
    [string]$Role = 'Auto',
    [int]$HealthCheckTimeoutSec = 45,
    [int]$BackendPort = 5000,
    [switch]$SkipProcessRestart
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ManifestPath = Join-Path $ScriptDir 'manifest.json'
$PayloadDir = Join-Path $ScriptDir 'payload'

# Configure persistent redacted logging
$LogDir = Join-Path $DataPath 'logs'
if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
}
$timestamp = (Get-Date).ToString('yyyyMMdd_HHmmss')
$LogFile = Join-Path $LogDir "update_$timestamp.log"

function Write-Log([string]$msg, [string]$level = 'INFO') {
    $now = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    $prefix = "[$now] [$level]"

    # Redact sensitive values (passwords, tokens, database credentials)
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
        # Unknown or unreadable paths must FAIL CLOSED (leave untouched).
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
                Write-Log "[FATAL] Target process PID $($pp.Id) ($($pp.ProcessName)) at '$normP' is still running and could not be stopped. Aborting update before mutation." 'ERROR'
                $unstoppableCount++
            }
        }
    }
    if ($unstoppableCount -gt 0) {
        exit 1
    }
}

Write-Host "=====================================================================" -ForegroundColor Cyan
Write-Host "             HITZQMS AUTOMATED UPDATE SCRIPT" -ForegroundColor Cyan
Write-Host "=====================================================================" -ForegroundColor Cyan
Write-Log "Initializing update package from: $ScriptDir"
Write-Log "Persistent log file: $LogFile"

# 0. TARGET RESOLUTION
$appRoot = Join-Path $InstallPath 'resources\app'
$installedPackageJson = Join-Path $appRoot 'package.json'
$installedMainJs = Join-Path $appRoot 'main.js'

if (-not (Test-Path $installedPackageJson) -or -not (Test-Path $installedMainJs)) {
    Write-Log "Hospital-QMS installation not found at $InstallPath (resources\app\package.json or main.js missing)." 'ERROR'
    Write-Log "Please specify the correct path using -InstallPath parameter." 'ERROR'
    exit 1
}

# 1. ROLE RESOLUTION
# Defect 3: Do not infer Server role merely from backend/server.js existing.
$hasPgService = [bool](Get-Service -Name 'HospitalQMS-PostgreSQL' -ErrorAction SilentlyContinue)
$hasServerBat = [bool](Test-Path (Join-Path $DataPath 'start-backend-service.bat'))
$isServerDetected = $hasPgService -or $hasServerBat

$effectiveRole = if ($Role -eq 'Auto') {
    if ($isServerDetected) { 'Server' } else { 'Kiosk' }
} else {
    $Role
}
$roleKey = $effectiveRole.ToLower()

Write-Log "Target Installation Path: $InstallPath"
Write-Log "Runtime Data Path:        $DataPath"
Write-Log "Deployment Role Mode:     $effectiveRole (Selected: $Role, ServerComponentsDetected: $([bool]$isServerDetected))"

# 2. PREFLIGHT: Manifest and PowerShell 5.1 Verification
if (-not (Test-Path $ManifestPath)) {
    Write-Log "Missing manifest.json at $ManifestPath. Update package is incomplete." 'ERROR'
    exit 1
}

$manifest = Get-Content $ManifestPath -Raw | ConvertFrom-Json
Write-Log "Package: $($manifest.packageName) (Target Version: $($manifest.targetVersion))"

$installedPkg = Get-Content $installedPackageJson -Raw | ConvertFrom-Json
$installedVer = $installedPkg.version
Write-Log "Detected installed version: $installedVer"

# Defect 8: PowerShell 5.1 compatible inspection (do NOT combine -TotalCount and -Raw)
$mainHeaderLines = Get-Content -Path $installedMainJs -TotalCount 60 -ErrorAction SilentlyContinue
$mainHeaderText = $mainHeaderLines -join "`n"
if ($mainHeaderText -notmatch 'Hospital-QMS' -and $mainHeaderText -notmatch 'HospitalQMS' -and $mainHeaderText -notmatch 'qms') {
    Write-Log "Target main.js does not match genuine Hospital-QMS baseline. Rejecting update." 'ERROR'
    exit 1
}

function Get-LocalHighestAppliedMigration([string]$dataDir, [string]$installDir) {
    $bestNum = 0
    $bestFile = ''
    $source = ''

    # 1. Try authoritative PostgreSQL schema_migrations when credentials.json + psql.exe are available.
    $credsPath = Join-Path $dataDir 'credentials.json'
    $psqlCandidates = @(
        (Join-Path $installDir 'resources\pgsql\bin\psql.exe'),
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
                    if ($fn -match '^(\d+)_') {
                        $n = [int]$Matches[1]
                        if ($n -gt $bestNum -or ($n -eq $bestNum -and $fn -gt $bestFile)) {
                            $bestNum = $n
                            $bestFile = $fn
                            $source = 'postgresql:schema_migrations'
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

    # 2. Secondary check via qms-runtime.json when pgdata exists.
    $rtPath = Join-Path $dataDir 'qms-runtime.json'
    $hasPgData = Test-Path -LiteralPath (Join-Path $dataDir 'pgdata\PG_VERSION')
    if ($hasPgData -and (Test-Path -LiteralPath $rtPath)) {
        try {
            $rt = Get-Content -LiteralPath $rtPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $rtNum = 0
            if ($null -ne $rt.highestAppliedMigrationNumber) { [void][int]::TryParse([string]$rt.highestAppliedMigrationNumber, [ref]$rtNum) }
            $rtFile = if ($rt.highestAppliedMigration) { [string]$rt.highestAppliedMigration } else { '' }
            if ($rtNum -gt $bestNum) {
                $bestNum = $rtNum
                $bestFile = $rtFile
                $source = 'runtime-json+pgdata'
            }
        } catch {}
    }

    return [pscustomobject]@{ Number = $bestNum; Filename = $bestFile; Source = $source }
}

if ($manifest.supportedSourceVersions -notcontains $installedVer) {
    Write-Log "Installed version '$installedVer' is not in the supported update list: $($manifest.supportedSourceVersions -join ', ')" 'ERROR'
    exit 1
}

# Schema-aware downgrade protection: reject update packages whose maxSupportedMigration is below the local DB schema.
$currentDbSchema = Get-LocalHighestAppliedMigration -dataDir $DataPath -installDir $InstallPath
if ($manifest.maxSupportedMigration) {
    $pkgMaxMig = [int]$manifest.maxSupportedMigration
    if ($currentDbSchema.Number -gt $pkgMaxMig) {
        Write-Log "[FATAL] SCHEMA_DOWNGRADE_BLOCKED: Update package supports up to migration #$pkgMaxMig, but local database already has migration #$($currentDbSchema.Number) ($($currentDbSchema.Filename)) applied [$($currentDbSchema.Source)]. Aborting before mutation." 'ERROR'
        exit 1
    }
}

# Defect 4: Baseline Hash Validation & Missing Required Baseline Check
Write-Log "Validating installed source-file checksums against approved client baselines..."
if ($manifest.approvedBaselines) {
    $baselineErrors = 0
    foreach ($baselineProp in $manifest.approvedBaselines.PSObject.Properties) {
        $relPath = $baselineProp.Name
        $approvedList = $baselineProp.Value
        $localFilePath = Join-Path $appRoot $relPath

        # Determine if file is required for the effective role
        $isRequired = $false
        if ($relPath -in @('package.json', 'main.js', 'preload.js')) {
            $isRequired = $true
        } elseif ($effectiveRole -eq 'Server' -and $relPath.StartsWith('backend/')) {
            $isRequired = $true
        }

        if (-not (Test-Path $localFilePath)) {
            if ($isRequired) {
                Write-Log "[FATAL] Missing required baseline file before mutation: '$relPath'. Installation is incomplete or invalid." 'ERROR'
                $baselineErrors++
            }
            continue
        }

        $computedHash = (Get-FileHash -Path $localFilePath -Algorithm SHA256).Hash.ToUpper()
        $isApproved = $false
        foreach ($appr in $approvedList) {
            if ($computedHash -eq $appr.ToUpper()) {
                $isApproved = $true
                break
            }
        }

        if (-not $isApproved) {
            Write-Log "[FATAL] Unsupported baseline detected on '$relPath' (SHA-256: $computedHash). File has unexpected local modifications." 'ERROR'
            $baselineErrors++
        } else {
            Write-Log "  [OK] Approved baseline verified: $relPath ($computedHash)" 'OK'
        }
    }

    if ($baselineErrors -gt 0) {
        Write-Log "Baseline validation rejected $baselineErrors required/unsupported file(s). Aborting before mutation to prevent corruption." 'ERROR'
        exit 1
    }
}
Write-Log "Installed software baselines confirmed genuine." 'OK'

# Defect 1: Role Payload Separation
Write-Log "Filtering update payload files for role: $effectiveRole"
$rolePayloadFiles = @()
foreach ($file in $manifest.files) {
    $fileRoles = @($file.roles)
    if ($fileRoles -contains $roleKey) {
        $rolePayloadFiles += $file
    }
}

if ($rolePayloadFiles.Count -eq 0) {
    Write-Log "No payload files assigned to role '$effectiveRole'. Update cannot proceed." 'ERROR'
    exit 1
}
Write-Log "Selected $($rolePayloadFiles.Count) payload file(s) for role '$effectiveRole' (out of $($manifest.files.Count) total package files)." 'OK'

# Verify checksums of selected payload files
Write-Log "Verifying checksums of payload files before deployment..."
$payloadError = $false
foreach ($file in $rolePayloadFiles) {
    $srcFile = Join-Path $PayloadDir $file.payloadRelativePath
    if (-not (Test-Path $srcFile)) {
        Write-Log "Missing payload file: $($file.payloadRelativePath)" 'ERROR'
        $payloadError = $true
        continue
    }
    $computedHash = (Get-FileHash -Path $srcFile -Algorithm SHA256).Hash.ToUpper()
    if ($computedHash -ne $file.sha256.ToUpper()) {
        Write-Log "Corrupted payload file: $($file.payloadRelativePath) (Hash mismatch: expected $($file.sha256), got $computedHash)" 'ERROR'
        $payloadError = $true
    }
}

if ($payloadError) {
    Write-Log "Payload integrity verification failed. No changes were made." 'ERROR'
    exit 1
}
Write-Log "All $($rolePayloadFiles.Count) role payload files verified successfully." 'OK'

# 3. BACKUP PHASE
# Defect 2: Validate backup completeness and record addedFiles
$backupDir = Join-Path $DataPath "backups\pre-update-$timestamp"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
Write-Log "Created backup directory: $backupDir"

$backupRecord = @{
    timestamp = $timestamp
    sourceVersion = $installedVer
    targetVersion = $manifest.targetVersion
    role = $effectiveRole
    sourceHighestAppliedMigrationNumber = $currentDbSchema.Number
    sourceHighestAppliedMigration = $currentDbSchema.Filename
    backedUpFiles = @()
    addedFiles = @()
}

foreach ($file in $rolePayloadFiles) {
    $targetFile = Join-Path $appRoot $file.targetAppRelativePath
    if (Test-Path $targetFile) {
        $backupDest = Join-Path $backupDir $file.targetAppRelativePath
        $backupFileDir = Split-Path -Parent $backupDest
        if (-not (Test-Path $backupFileDir)) {
            New-Item -ItemType Directory -Force -Path $backupFileDir | Out-Null
        }
        Copy-Item -Path $targetFile -Destination $backupDest -Force

        # Verify backup completeness and hash match immediately
        $targetHash = (Get-FileHash -Path $targetFile -Algorithm SHA256).Hash.ToUpper()
        $backupHash = (Get-FileHash -Path $backupDest -Algorithm SHA256).Hash.ToUpper()
        if ($backupHash -ne $targetHash) {
            Write-Log "Backup creation verification failed for $targetFile. Hash mismatch. Aborting update." 'ERROR'
            exit 1
        }

        $backupRecord.backedUpFiles += @{
            relative = $file.targetAppRelativePath
            hash = $backupHash
        }
    } else {
        # File does not exist prior to this update; record as added file for clean rollback
        $backupRecord.addedFiles += $file.targetAppRelativePath
    }
}

$backupManifestPath = Join-Path $backupDir 'backup-manifest.json'
$backupRecord | ConvertTo-Json -Depth 6 | Set-Content -Path $backupManifestPath -Encoding UTF8
$latestPointerPath = Join-Path $DataPath "backups\latest_update_backup.txt"
$backupDir | Set-Content -Path $latestPointerPath -Encoding UTF8
Write-Log "Backup complete: $($backupRecord.backedUpFiles.Count) backed up, $($backupRecord.addedFiles.Count) newly added files tracked." 'OK'

# 4. PROCESS MANAGEMENT
# Defect 3: Restrict process termination strictly to verified install directory
Write-Log "Stopping running processes belonging to target installation: $InstallPath"
Stop-TargetProcesses -targetDir $InstallPath

# 5. DEPLOYMENT PHASE: Copy Role-Specific Patched Files
Write-Log "Applying role payload files to: $appRoot"
$copySuccess = $true
try {
    foreach ($file in $rolePayloadFiles) {
        $srcFile = Join-Path $PayloadDir $file.payloadRelativePath
        $destFile = Join-Path $appRoot $file.targetAppRelativePath
        $destDir = Split-Path -Parent $destFile
        if (-not (Test-Path $destDir)) {
            New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        Copy-Item -Path $srcFile -Destination $destFile -Force
    }
} catch {
    Write-Log "Failed to copy patched files: $_" 'ERROR'
    $copySuccess = $false
}

if (-not $copySuccess) {
    Write-Log "Copy failed. Initiating automatic rollback from: $backupDir" 'ERROR'
    # Delete newly added files
    foreach ($added in $backupRecord.addedFiles) {
        $addedDest = Join-Path $appRoot $added
        if (Test-Path $addedDest) {
            Remove-Item -Path $addedDest -Force -ErrorAction SilentlyContinue
        }
    }
    # Restore backed up files
    foreach ($item in $backupRecord.backedUpFiles) {
        $bakSrc = Join-Path $backupDir $item.relative
        $restoreDest = Join-Path $appRoot $item.relative
        Copy-Item -Path $bakSrc -Destination $restoreDest -Force
    }
    Write-Log "Emergency rollback completed. Exiting with error code 1." 'ERROR'
    exit 1
}

# Verify installed files against manifest hashes
Write-Log "Verifying checksums of newly installed files..."
$installVerificationOk = $true
foreach ($file in $rolePayloadFiles) {
    $destFile = Join-Path $appRoot $file.targetAppRelativePath
    if (-not (Test-Path $destFile)) {
        Write-Log "Verification failed: $destFile not found after copy" 'ERROR'
        $installVerificationOk = $false
        break
    }
    $newHash = (Get-FileHash -Path $destFile -Algorithm SHA256).Hash.ToUpper()
    if ($newHash -ne $file.sha256.ToUpper()) {
        Write-Log "Verification hash mismatch on: $destFile (Expected: $($file.sha256), Found: $newHash)" 'ERROR'
        $installVerificationOk = $false
        break
    }
}

if (-not $installVerificationOk) {
    Write-Log "Installed file hash verification failed! Initiating automatic rollback..." 'ERROR'
    foreach ($added in $backupRecord.addedFiles) {
        $addedDest = Join-Path $appRoot $added
        if (Test-Path $addedDest) {
            Remove-Item -Path $addedDest -Force -ErrorAction SilentlyContinue
        }
    }
    foreach ($item in $backupRecord.backedUpFiles) {
        $bakSrc = Join-Path $backupDir $item.relative
        $restoreDest = Join-Path $appRoot $item.relative
        Copy-Item -Path $bakSrc -Destination $restoreDest -Force
    }
    exit 1
}
Write-Log "All $($rolePayloadFiles.Count) installed files verified matching manifest." 'OK'

# 6. RESTART AND HEALTH VERIFICATION PHASE
# Defect 5: Correct verification & Defect 9: Preserve database services
if (-not $SkipProcessRestart) {
    $exePath = Join-Path $InstallPath 'Hospital-QMS.exe'

    if ($effectiveRole -eq 'Kiosk') {
        Write-Log "====================================================================="
        Write-Log " [KIOSK MODE] Remote display/kiosk update completed" 'OK'
        Write-Log " - Local backend service: NOT started (remote server connection preserved)" 'OK'
        Write-Log " - PostgreSQL database:   NOT altered or restarted" 'OK'
        Write-Log "====================================================================="

        if (Test-Path $exePath) {
            Write-Log "Relaunching Hospital-QMS Kiosk interface via: $exePath"
            Start-Process -FilePath $exePath
            Write-Log "Kiosk application launched successfully." 'OK'
        } else {
            Write-Log "Hospital-QMS.exe not found at $exePath; please launch kiosk display shortcut." 'WARN'
        }
    } else {
        # SERVER MODE
        Write-Log "Preserving PostgreSQL database service (no migration needed, service un-reconfigured)..."
        # Only start if it exists and is currently stopped; never reconfigure or restart running instances
        $pgService = Get-Service -Name 'HospitalQMS-PostgreSQL' -ErrorAction SilentlyContinue
        if ($pgService -and $pgService.Status -ne 'Running') {
            Write-Log "Starting stopped HospitalQMS-PostgreSQL service..."
            Start-Service -Name 'HospitalQMS-PostgreSQL' -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 2
        }

        $startBat = Join-Path $DataPath 'start-backend-service.bat'
        if (Test-Path $startBat) {
            Write-Log "Launching backend service via: $startBat"
            Start-Process -FilePath 'cmd.exe' -ArgumentList "/c `"$startBat`"" -WindowStyle Hidden
        } elseif (Test-Path $exePath) {
            Write-Log "Launching application via: $exePath"
            Start-Process -FilePath $exePath
        }

        Write-Log "Waiting for backend service to become responsive (timeout: ${HealthCheckTimeoutSec}s)..."
        $healthOk = $false
        $deadline = (Get-Date).AddSeconds($HealthCheckTimeoutSec)

        while ((Get-Date) -lt $deadline) {
            # Reset validation flags on EACH attempt
            $qmsIdentityConfirmed = $false
            $dbConnectedConfirmed = $false

            try {
                $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$BackendPort/api/health" -TimeoutSec 3 -ErrorAction SilentlyContinue
                if ($resp -and ($resp.status -eq 'ok' -or $resp.serverStatus -eq 'ONLINE')) {
                    # Require exact QMS identity matching real /api/health fields
                    if (($resp.service -and $resp.service -eq 'HitzQMS') -or
                        ($resp.app -and $resp.app -eq 'hospital-qms') -or
                        ($resp.productName -and $resp.productName -eq 'HitzQMS') -or
                        ($resp.queueManagementSystem -eq $true)) {
                        $qmsIdentityConfirmed = $true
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

                    if ($qmsIdentityConfirmed -and $dbConnectedConfirmed) {
                        Write-Log "Backend health confirmed: status=$($resp.status), service=$($resp.service), app=$($resp.app), database=$rawDbStatus" 'OK'
                        $healthOk = $true
                        break
                    }
                }
            } catch {
                # Service booting up
            }
            Start-Sleep -Seconds 2
        }

        if (-not $healthOk) {
            Write-Log "Backend health check failed or timed out after ${HealthCheckTimeoutSec} seconds!" 'ERROR'
            Write-Log "Identity Confirmed: $qmsIdentityConfirmed, DB Connected: $dbConnectedConfirmed" 'ERROR'
            Write-Log "Review backend logs at: $DataPath\backend-service.log" 'ERROR'
            exit 1
        }

        # Defect 2: Enforce ownership of the actual port listener using executable and script paths
        $portListenerPid = $null
        try {
            $tcpConn = Get-NetTCPConnection -LocalPort $BackendPort -State Listen -ErrorAction SilentlyContinue
            if ($tcpConn) {
                $portListenerPid = $tcpConn[0].OwningProcess
            }
        } catch {}

        if (-not $portListenerPid) {
            $netstatOut = netstat -ano | findstr ":$BackendPort" | findstr "LISTENING"
            if ($netstatOut) {
                $parts = (-split $netstatOut[0].Trim())
                $portListenerPid = [int]$parts[-1]
            }
        }

        if (-not $portListenerPid) {
            Write-Log "FATAL: Unable to identify process listening on port $BackendPort!" 'ERROR'
            exit 1
        }

        $listenerExe = $null
        $listenerCmd = $null
        try {
            $lp = Get-Process -Id $portListenerPid -ErrorAction SilentlyContinue
            $listenerExe = $lp.Path
        } catch {}
        try {
            $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $portListenerPid" -ErrorAction SilentlyContinue
            if ($cim) {
                if (-not $listenerExe) { $listenerExe = $cim.ExecutablePath }
                $listenerCmd = $cim.CommandLine
            }
        } catch {}

        Write-Log "Port $BackendPort listener identified: PID $portListenerPid, Exe: '$listenerExe'" 'INFO'

        $isOwned = $false
        $normInstall = [System.IO.Path]::GetFullPath($InstallPath).TrimEnd('\')
        $normData = [System.IO.Path]::GetFullPath($DataPath).TrimEnd('\')

        if ($listenerExe) {
            $normExe = [System.IO.Path]::GetFullPath($listenerExe)
            # Case A: Packaged Hospital-QMS.exe or executable inside target install
            if ($normExe.StartsWith($normInstall + '\', [System.StringComparison]::OrdinalIgnoreCase) -or ($normExe -eq $normInstall)) {
                $isOwned = $true
            }
            # Case B: node.exe running server.js under InstallPath\resources\app\backend or DataPath
            if (-not $isOwned -and $listenerCmd) {
                if ($listenerCmd.IndexOf($normInstall, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                    $listenerCmd.IndexOf($normData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $isOwned = $true
                }
            }
        }

        if (-not $isOwned) {
            Write-Log "FATAL: Port $BackendPort listener (PID $portListenerPid, '$listenerExe') is NOT owned by target installation '$InstallPath'. Foreign process detected." 'ERROR'
            exit 1
        }
        Write-Log "Port $BackendPort listener ownership verified successfully (PID $portListenerPid)." 'OK'

        # Defect 2: Verify the exact served frontend bundle against the manifest
        try {
            $feResp = Invoke-WebRequest -Uri "http://127.0.0.1:$BackendPort/" -TimeoutSec 5 -UseBasicParsing -ErrorAction Stop
            if ($feResp.StatusCode -ne 200) {
                Write-Log "FATAL: Frontend index returned HTTP $($feResp.StatusCode) (expected 200)" 'ERROR'
                exit 1
            }

            $feHtml = $feResp.Content
            if ($feHtml -notmatch 'static/js/main\.[a-f0-9]+\.js') {
                Write-Log "FATAL: Frontend index does not reference expected bundle pattern." 'ERROR'
                exit 1
            }
            $servedBundleRel = $Matches[0]

            # Find matching file in manifest
            $manifestBundle = $null
            foreach ($f in $manifest.files) {
                $fRel = if ($f.targetAppRelativePath) { $f.targetAppRelativePath } else { $f.payloadRelativePath }
                if (($fRel -replace '\\', '/') -match "frontend/build/$servedBundleRel$") {
                    $manifestBundle = $f
                    break
                }
            }

            if (-not $manifestBundle) {
                Write-Log "FATAL: Served bundle '$servedBundleRel' is not registered in update manifest!" 'ERROR'
                exit 1
            }

            # Fetch served bundle and verify hash matches manifest
            $wc = New-Object System.Net.WebClient
            $bundleBytes = $null
            try {
                $bundleBytes = $wc.DownloadData("http://127.0.0.1:$BackendPort/$servedBundleRel")
            } finally {
                $wc.Dispose()
            }

            $hasher = [System.Security.Cryptography.SHA256]::Create()
            $computedBundleHash = ([System.BitConverter]::ToString($hasher.ComputeHash($bundleBytes))).Replace('-', '').ToUpper()

            if ($computedBundleHash -ne $manifestBundle.sha256.ToUpper()) {
                Write-Log "FATAL: Served bundle hash mismatch! Expected: $($manifestBundle.sha256), Got: $computedBundleHash" 'ERROR'
                exit 1
            }
            Write-Log "Served frontend bundle verified matching manifest ($computedBundleHash)." 'OK'
        } catch {
            Write-Log "FATAL: Frontend bundle verification failed: $_" 'ERROR'
            exit 1
        }

        # Defect 2: Required administrator authorization check
        # An unauthenticated request to /api/receipt-templates/settings MUST return 401 Unauthorized
        try {
            $authCheckUrl = "http://127.0.0.1:$BackendPort/api/receipt-templates/settings"
            $authResp = Invoke-WebRequest -Uri $authCheckUrl -Method GET -TimeoutSec 5 -UseBasicParsing -ErrorAction Stop
            Write-Log "FATAL: Admin settings endpoint responded without authentication (HTTP $($authResp.StatusCode)). Security violation." 'ERROR'
            exit 1
        } catch [System.Net.WebException] {
            $webEx = $_.Exception
            $statusCode = if ($webEx.Response) { [int]$webEx.Response.StatusCode } else { 0 }
            if ($statusCode -eq 401 -or $statusCode -eq 403) {
                Write-Log "Admin authentication gate verified: /api/receipt-templates/settings returned HTTP $statusCode Unauthorized." 'OK'
            } else {
                Write-Log "FATAL: Receipt settings endpoint returned unexpected HTTP status: $statusCode (Expected 401 Unauthorized)." 'ERROR'
                exit 1
            }
        } catch {
            Write-Log "FATAL: Authentication check encountered unexpected error: $_" 'ERROR'
            exit 1
        }
    }
}

Write-Host "=====================================================================" -ForegroundColor Green
Write-Host " [SUCCESS] HitzQMS Update has been applied and verified successfully!" -ForegroundColor Green
Write-Host "=====================================================================" -ForegroundColor Green
Write-Log "Summary of applied improvements:"
Write-Log " 1. Customizable Ticket Receipts (58/80mm, fonts, logo, alignments, live preview, route-based test print)"
Write-Log " 2. Permanent Connection Recovery (v4 Manager events, JWT re-auth, presence preservation)"
Write-Log " 3. Display Identity Resolution (No WAIT-01 default, strict unlinked prompt, department routing preserved)"
Write-Log " 4. Recall Announcements (Fresh event IDs per recall, strict deduplication by announcementId)"
Write-Log " 5. IBCC Terminology (Applicant / Organization naming preserved)"
Write-Log "Role executed: $effectiveRole"
Write-Log "Backup archive stored at: $backupDir"
Write-Log "Update log written to: $LogFile"
exit 0
