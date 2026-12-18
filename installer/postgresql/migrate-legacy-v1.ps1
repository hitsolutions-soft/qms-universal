# ==============================================================================
# HitzQMS v2 -- In-place upgrade of a v1 (1.0.x "HitzQMS-IBCC-Peshawar") Main Server
#
# v1 kept everything in C:\ProgramData\HospitalQMS (service HospitalQMS-PostgreSQL, task
# HospitalQMS-Backend, DB port 5433..5445, migrations 001-036). v2 reads only
# C:\ProgramData\HitzQMS. Before v2.0.3 the v2 installer treated a v1 server as "unrelated":
# Upgrade refused ("no pgdata") and Fresh created a second, EMPTY database beside the v1 one.
#
# This script moves a v1 server to the v2 layout WITHOUT modifying the v1 data:
#   1. checks the v1 cluster (PostgreSQL 15) and that the v2 folder holds no database
#   2. takes a VERIFIED backup of the v1 database (pg_dump, or a verified file copy)
#   3. stops the v1 backend task and the v1 PostgreSQL service and disables both
#   4. copies the whole v1 folder (pgdata, credentials, vault, uploads, media, settings) into the
#      v2 folder and verifies every pgdata file by SHA-256
#   5. labels the v1 folder (MIGRATED_TO_HITZQMS_V2.txt) - it is left in place as a rollback copy
# install-pg.ps1 then registers HitzQMS-PostgreSQL for the copied cluster and applies only the
# missing migrations (037-055). The orchestrator removes the disabled v1 service/task only after
# the whole v2 installation has succeeded.
#
# Exit codes: 0 ok, 35 refused/failed before anything changed, 36 failed after the v1 service
# was stopped (the v1 PostgreSQL service is put back as it was; the partial v2 copy is labelled).
#
# The v1 backend task is NOT restarted on failure: v1 and v2 install into the same program folder
# and NSIS has already replaced the v1 files, so the v1 task would start the v2 launcher. The v1
# data is never modified; recovery is "fix the cause, run Setup again".
# ==============================================================================
[CmdletBinding()]
param(
    [string]$LegacyDir = "C:\ProgramData\HospitalQMS",
    [string]$TargetDir = "C:\ProgramData\HitzQMS",
    [string]$PgBinDir = "",
    [string]$BackupRoot = "",
    [string]$LegacyServiceName = "HospitalQMS-PostgreSQL",
    [string]$LegacyTaskName = "HospitalQMS-Backend",
    [string]$InstallerVersion = "",
    [string]$ReportPath = ""
)

$ErrorActionPreference = "Stop"
$runStamp = Get-Date -Format "yyyyMMdd-HHmmss"
if (-not $BackupRoot) { $BackupRoot = Join-Path $TargetDir "upgrade-backups\v1-migration-$runStamp" }
New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
$logPath = Join-Path $BackupRoot "legacy-migration.log"
$testMode = ($env:QMS_TEST_MODE -eq '1')

function Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Write-Host $line
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
}
function Write-NoBom([string]$Path, [string]$Content) {
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding $false))
}
function Get-HashWithRetry([string]$Path) {
    # Antivirus and the search indexer open freshly copied files briefly; retry sharing violations.
    for ($i = 1; $i -le 6; $i++) {
        try { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash }
        catch { if ($i -eq 6) { Log "WARN: could not hash $Path after $i attempts: $($_.Exception.Message)"; return $null }; Start-Sleep -Milliseconds (500 * $i) }
    }
}
function Test-TcpOpen([int]$Port) {
    $c = New-Object System.Net.Sockets.TcpClient
    try { $iar = $c.BeginConnect('127.0.0.1', $Port, $null, $null); if (-not $iar.AsyncWaitHandle.WaitOne(1500)) { return $false }; $c.EndConnect($iar); return $true } catch { return $false } finally { $c.Close() }
}

$legacyData = Join-Path $LegacyDir "pgdata"
$targetData = Join-Path $TargetDir "pgdata"
$report = [ordered]@{ ok = $false; legacyDir = $LegacyDir; targetDir = $TargetDir; backupRoot = $BackupRoot; startedAt = (Get-Date).ToString("o") }
$legacyStopped = $false
$copyStarted = $false
$svcStartMode = $null
$taskWasEnabled = $false

function Finish([int]$Code, [string]$Message) {
    $report.ok = ($Code -eq 0)
    $report.exitCode = $Code
    $report.message = $Message
    $report.finishedAt = (Get-Date).ToString("o")
    $json = $report | ConvertTo-Json -Depth 6
    try { Write-NoBom -Path (Join-Path $BackupRoot "legacy-migration.json") -Content $json } catch {}
    if ($ReportPath) { try { Write-NoBom -Path $ReportPath -Content $json } catch {} }
    if ($Code -eq 0) { Log $Message; Write-Output "LEGACY_MIGRATION_OK|$TargetDir|backup=$BackupRoot" }
    else { Log "ERROR: $Message"; Write-Output "LEGACY_MIGRATION_FAILED|code=$Code|$Message" }
    exit $Code
}

function Restore-LegacyService {
    # Used only when the copy failed: put the v1 PostgreSQL service back as it was, so the v1
    # database stays available exactly as before. The v1 backend task stays disabled (see header).
    try {
        if ($svcStartMode) { & sc.exe config $LegacyServiceName start= $svcStartMode | Out-Null }
        $s = Get-Service -Name $LegacyServiceName -ErrorAction SilentlyContinue
        if ($s) { Start-Service -Name $LegacyServiceName -ErrorAction SilentlyContinue; Log "Restarted v1 service $LegacyServiceName." }
        elseif ($testMode -and $script:legacyCtlArgs) {
            # Start-Process (shell execute): postgres must not inherit this script's output pipes,
            # or whoever reads them would wait for as long as PostgreSQL runs.
            $pr = Start-Process -FilePath (Join-Path $PgBinDir "pg_ctl.exe") -ArgumentList $script:legacyCtlArgs -WindowStyle Hidden -PassThru
            if (-not $pr.WaitForExit(90000)) { Log "WARN: pg_ctl start of the v1 cluster did not return within 90 s." }
            else { Log "Restarted the v1 cluster with pg_ctl (exit $($pr.ExitCode))." }
        }
        if ($taskWasEnabled) { Log "The v1 backend task $LegacyTaskName stays disabled: the program folder now holds HitzQMS v2, which the v1 task would start." }
    } catch { Log "WARN: could not fully restore the v1 service: $($_.Exception.Message)" }
}

try {
    # ---------------------------------------------------------------- 1. checks
    Log "v1 -> v2 migration starting. v1 folder: $LegacyDir  v2 folder: $TargetDir  installer $InstallerVersion"
    if (-not (Test-Path -LiteralPath (Join-Path $legacyData "PG_VERSION"))) { Finish 35 "No v1 database found at $legacyData (no PG_VERSION). Nothing was changed." }
    $pgMajor = ((Get-Content -LiteralPath (Join-Path $legacyData "PG_VERSION") -TotalCount 1) -as [string]).Trim()
    if ($pgMajor -ne '15') { Finish 35 "The v1 database is PostgreSQL $pgMajor; this installer ships PostgreSQL 15 and cannot open it. Nothing was changed. Contact support for a dump/restore upgrade." }
    if (Test-Path -LiteralPath (Join-Path $targetData "PG_VERSION")) { Finish 35 "$targetData already holds a database. Refusing to place the v1 database over it, which would leave two databases on this PC. Nothing was changed." }
    if ((Test-Path -LiteralPath $targetData) -and @(Get-ChildItem -LiteralPath $targetData -Force -ErrorAction SilentlyContinue).Count -gt 0) {
        Finish 35 "$targetData exists and is not empty but is not a database. Move it aside, then run Setup again. Nothing was changed."
    }
    $legacyCreds = $null
    try { $legacyCreds = Get-Content -LiteralPath (Join-Path $LegacyDir "credentials.json") -Raw | ConvertFrom-Json } catch {}
    $legacyPort = if ($legacyCreds -and $legacyCreds.port) { [int]$legacyCreds.port } else { 0 }
    $report.legacyPort = $legacyPort
    $report.pgMajorVersion = $pgMajor

    # Disk: verified backup (<= database size) + full copy of the v1 folder on the v2 drive.
    $legacyBytes = [long]((Get-ChildItem -LiteralPath $LegacyDir -Recurse -File -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch '\\(upgrade-backups|version-check-backups|InstallerLogs)\\' } | Measure-Object -Property Length -Sum).Sum)
    $pgBytes = [long]((Get-ChildItem -LiteralPath $legacyData -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum)
    $needBytes = $legacyBytes + $pgBytes + 512MB
    $qual = (Split-Path -Qualifier ([System.IO.Path]::GetFullPath($TargetDir))).TrimEnd(':')
    $drv = Get-PSDrive -Name $qual -ErrorAction SilentlyContinue
    if ($drv -and $drv.Free -lt $needBytes -and -not ($testMode -and $env:QMS_TEST_SKIP_DISK_CHECK -eq '1')) {
        Finish 35 ("Not enough free space on {0}: the v1 upgrade needs {1:N0} MB (copy {2:N0} MB + backup {3:N0} MB + 512 MB), {4:N0} MB is free. Nothing was changed." -f $qual, ($needBytes / 1MB), ($legacyBytes / 1MB), ($pgBytes / 1MB), ($drv.Free / 1MB))
    }

    # ---------------------------------------------------------------- 2. verified backup
    $backupScript = Join-Path $PSScriptRoot "backup-before-upgrade.ps1"
    if (-not (Test-Path -LiteralPath $backupScript)) { Finish 35 "backup-before-upgrade.ps1 is missing next to this script. Nothing was changed." }
    Log "Taking a verified backup of the v1 database (service $LegacyServiceName, port $legacyPort)..."
    $bkOut = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $backupScript -ProgramDataDir $LegacyDir -BackupRoot (Join-Path $BackupRoot "v1-backup") -PgBinDir $PgBinDir -InstallerVersion $InstallerVersion -ServiceName $LegacyServiceName 2>&1
    $bkCode = $LASTEXITCODE
    foreach ($l in @($bkOut)) { if ("$l".Trim()) { Log "  backup| $l" } }
    $manifestPath = Join-Path $BackupRoot "v1-backup\manifest.json"
    $bm = $null
    try { $bm = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json } catch {}
    $backupOk = $bkCode -eq 0 -and $bm -and $bm.verified -eq $true -and ($bm.backupCompleteness -eq 'complete' -or $bm.backupCompleteness -eq 'complete-file-level')
    if ($backupOk -and $bm.backupCompleteness -eq 'complete') {
        $dumpPath = Join-Path (Join-Path $BackupRoot "v1-backup") ([string]$bm.dumpFile)
        $backupOk = (Test-Path -LiteralPath $dumpPath) -and ((Get-FileHash -LiteralPath $dumpPath -Algorithm SHA256).Hash.ToLowerInvariant() -eq ([string]$bm.dumpSha256).ToLowerInvariant())
    }
    if (-not $backupOk) {
        Finish 35 "The v1 database could not be backed up and verified (backup exit $bkCode, completeness $($bm.backupCompleteness), reason: $($bm.failureReason)). The upgrade stopped before changing anything. Backup log: $(Join-Path $BackupRoot 'v1-backup\backup.log')"
    }
    $report.backup = [ordered]@{ completeness = $bm.backupCompleteness; dumpFile = $bm.dumpFile; dumpSha256 = $bm.dumpSha256; highestMigration = $bm.highestAppliedMigrationNumber }
    $report.beforeRowCounts = $bm.tableRowCounts
    Log "Verified v1 backup ($($bm.backupCompleteness)); highest v1 migration #$($bm.highestAppliedMigrationNumber)."

    # ---------------------------------------------------------------- 3. stop + disable v1 runtime
    $task = Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
    if ($task) {
        $taskWasEnabled = ($task.State -ne 'Disabled')
        Stop-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
        Disable-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue | Out-Null
        Log "Stopped and disabled v1 task $LegacyTaskName."
    }
    $svc = Get-CimInstance Win32_Service -Filter "Name='$LegacyServiceName'" -ErrorAction SilentlyContinue
    if ($svc) {
        $svcStartMode = switch ($svc.StartMode) { 'Auto' { 'auto' } 'Manual' { 'demand' } 'Disabled' { 'disabled' } default { 'auto' } }
        if ($svc.State -ne 'Stopped') { Stop-Service -Name $LegacyServiceName -Force -ErrorAction Stop }
        & sc.exe config $LegacyServiceName start= disabled | Out-Null
        Log "Stopped and disabled v1 service $LegacyServiceName (start mode was $svcStartMode)."
    } else {
        # No service (v1 service already removed, or sandbox test): stop a running cluster directly.
        $pgCtl = Join-Path $PgBinDir "pg_ctl.exe"
        if ((Test-Path -LiteralPath (Join-Path $legacyData "postmaster.pid")) -and (Test-Path -LiteralPath $pgCtl)) {
            & $pgCtl stop -D "$legacyData" -m fast -w -t 60 2>&1 | Out-Null
            $script:legacyCtlArgs = @("start", "-D", "`"$legacyData`"", "-w", "-t", "60", "-l", "`"$(Join-Path $BackupRoot "v1-restart.log")`"")
            Log "Stopped the v1 cluster with pg_ctl (no $LegacyServiceName service registered)."
        }
    }
    $legacyStopped = $true
    $deadline = (Get-Date).AddSeconds(60)
    while ((Test-Path -LiteralPath (Join-Path $legacyData "postmaster.pid")) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
    if (Test-Path -LiteralPath (Join-Path $legacyData "postmaster.pid")) {
        Restore-LegacyService
        Finish 35 "The v1 PostgreSQL did not shut down cleanly within 60 s ($legacyData\postmaster.pid still present). The v1 service was restarted; nothing was copied."
    }

    # ---------------------------------------------------------------- 4. copy + verify
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    # Files a failed v2 attempt may have left in the v2 folder are moved aside (labelled), never
    # merged with the v1 database's own credentials/vault.
    $aside = Join-Path $TargetDir "pre-v1-migration-$runStamp"
    foreach ($name in @('credentials.json', 'qms-runtime.json', 'vault', '.env', 'branch-identity.json', 'qms-config.json')) {
        $p = Join-Path $TargetDir $name
        if ((Test-Path -LiteralPath $p) -and (Test-Path -LiteralPath (Join-Path $LegacyDir $name))) {
            New-Item -ItemType Directory -Force -Path $aside | Out-Null
            Move-Item -LiteralPath $p -Destination (Join-Path $aside $name) -Force
            Log "Moved leftover $p aside to $aside (it did not belong to the v1 database)."
        }
    }
    $copyStarted = $true
    $roboLog = Join-Path $BackupRoot "robocopy.log"
    # 1) everything except the database folder, old backups and the v1 service logs
    Log "Copying $LegacyDir to $TargetDir (v1 logs and old backups excluded; robocopy log: $roboLog)..."
    & robocopy.exe "$LegacyDir" "$TargetDir" /E /COPY:DAT /DCOPY:T /R:5 /W:2 /NP /NFL /NDL /XD "$legacyData" "upgrade-backups" "version-check-backups" "InstallerLogs" /XF "*.log" "MIGRATED_TO_HITZQMS_V2.txt" "/LOG+:$roboLog" | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy of the v1 folder failed with exit $LASTEXITCODE (details: $roboLog)" }
    # 2) the database folder in full - nothing excluded, every file is verified below
    & robocopy.exe "$legacyData" "$targetData" /E /COPY:DAT /DCOPY:T /R:5 /W:2 /NP /NFL /NDL "/LOG+:$roboLog" | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy of the v1 database folder failed with exit $LASTEXITCODE (details: $roboLog)" }
    $srcFull = (Resolve-Path -LiteralPath $legacyData).Path.TrimEnd('\')
    $srcFiles = @(Get-ChildItem -LiteralPath $srcFull -Recurse -File -Force)
    $bad = New-Object System.Collections.Generic.List[string]
    foreach ($sf in $srcFiles) {
        $rel = $sf.FullName.Substring($srcFull.Length).TrimStart('\')
        $df = Join-Path $targetData $rel
        if (-not (Test-Path -LiteralPath $df)) { $bad.Add("$rel (missing)"); continue }
        $h1 = Get-HashWithRetry $sf.FullName
        $h2 = Get-HashWithRetry $df
        if (-not $h1 -or -not $h2 -or $h1 -ne $h2) { $bad.Add("$rel (different)") }
    }
    if ($bad.Count -gt 0) { throw "pgdata copy verification failed for $($bad.Count) of $($srcFiles.Count) file(s): $((@($bad | Select-Object -First 5)) -join ', ')" }
    Log "Verified copy of v1 pgdata: $($srcFiles.Count) files, every file SHA-256 identical."
    # Fingerprint of the stopped v1 cluster. PostgreSQL rewrites global\pg_control at every start
    # and checkpoint, so a later Setup run can tell whether v1 was run again after this copy.
    $pgControl = Get-Item -LiteralPath (Join-Path $legacyData "global\pg_control") -Force
    $pgControlStamp = $pgControl.LastWriteTimeUtc.ToString("o")
    $pgControlSha = (Get-FileHash -LiteralPath $pgControl.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $report.legacyPgControl = [ordered]@{ lastWriteTimeUtc = $pgControlStamp; sha256 = $pgControlSha }

    # v1 runtime -> v2 runtime: keep every v1 setting, mark the origin. install-pg.ps1 rewrites
    # ports/version for the v2 services afterwards.
    $rtPath = Join-Path $TargetDir "qms-runtime.json"
    $rt = [ordered]@{}
    if (Test-Path -LiteralPath $rtPath) {
        try { (Get-Content -LiteralPath $rtPath -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $rt[$_.Name] = $_.Value } } catch {}
    }
    $rt['role'] = 'server'
    $rt['migratedFromLegacy'] = [ordered]@{ product = 'HitzQMS-IBCC-Peshawar v1'; sourceDir = $LegacyDir; migratedAt = (Get-Date).ToString("o"); backupRoot = $BackupRoot; legacyPgControlSha256 = $pgControlSha; legacyPgControlWriteTimeUtc = $pgControlStamp }
    if ($legacyPort) { $rt['databasePort'] = $legacyPort }
    # v1 Express listened on 5000-5015; v2 uses 5200-5215 (the v2 launcher refuses 5000/5100).
    # install-backend-service.ps1 confirms the final port; clients find it by discovery.
    $legacyHttp = 0; [void][int]::TryParse([string]$rt['serverPort'], [ref]$legacyHttp)
    if (($legacyHttp -ge 5000 -and $legacyHttp -le 5015) -or $legacyHttp -eq 5100) {
        $v2Http = if ($legacyHttp -eq 5100) { 5200 } else { 5200 + ($legacyHttp - 5000) }
        $rt['serverPort'] = $v2Http
        foreach ($k in @('serverUrl', 'lanUrl')) {
            if ($rt.Contains($k) -and $rt[$k]) { $rt[$k] = ([string]$rt[$k]) -replace (':{0}(?=/|$)' -f $legacyHttp), (':{0}' -f $v2Http) }
        }
        $rt['migratedFromLegacy']['legacyServerPort'] = $legacyHttp
        $report.httpPort = [ordered]@{ v1 = $legacyHttp; v2 = $v2Http }
        Log "v1 backend port $legacyHttp -> v2 port $v2Http (clients still on v1 must be upgraded too; v2 clients map 5000 to 5200)."
    }
    Write-NoBom -Path $rtPath -Content ($rt | ConvertTo-Json -Depth 6)
    Set-Content -LiteralPath (Join-Path $TargetDir "installation-mode.txt") -Value 'server' -Encoding ASCII -Force

    # ---------------------------------------------------------------- 5. label v1 folder
    $label = @(
        "This HitzQMS v1 data folder was copied to $TargetDir by HitzQMS Setup $InstallerVersion on $((Get-Date).ToString('yyyy-MM-dd HH:mm'))."
        "HitzQMS v2 now uses $TargetDir. This folder was NOT modified and is kept as a rollback copy."
        "Verified backup of the v1 database: $BackupRoot\v1-backup"
        "Do not start the old service '$LegacyServiceName' while HitzQMS v2 is running."
    ) -join "`r`n"
    Write-NoBom -Path (Join-Path $LegacyDir "MIGRATED_TO_HITZQMS_V2.txt") -Content $label
    $report.legacyServiceDisabled = [bool]$svc
    $report.legacyTaskDisabled = [bool]$task
    Finish 0 "v1 server data copied to $TargetDir and verified; v1 service and task stopped and disabled (removed after the v2 installation succeeds)."
}
catch {
    $msg = $_.Exception.Message
    Log "ERROR: $msg"
    if ($copyStarted) {
        # Only what this run copied is touched: the partial v2 copy is renamed, never deleted.
        if (Test-Path -LiteralPath $targetData) {
            $failedName = "pgdata.v1-migration-incomplete-$runStamp"
            for ($i = 1; $i -le 5; $i++) {
                try { Rename-Item -LiteralPath $targetData -NewName $failedName -ErrorAction Stop; Log "Renamed the incomplete copy to $failedName."; break }
                catch {
                    if ($i -lt 5) { Start-Sleep -Seconds (2 * $i); continue }
                    Log "WARN: could not rename incomplete copy $($targetData): $($_.Exception.Message)"
                    # The partial copy must never be taken for a database by a later run.
                    try { Rename-Item -LiteralPath (Join-Path $targetData "PG_VERSION") -NewName "PG_VERSION.v1-migration-incomplete" -ErrorAction Stop; Log "Disabled the incomplete copy (PG_VERSION renamed); it is NOT a usable database - delete it before running Setup again." } catch {}
                }
            }
        }
        foreach ($name in @('credentials.json', 'qms-runtime.json')) {
            $p = Join-Path $TargetDir $name
            if (Test-Path -LiteralPath $p) { try { Move-Item -LiteralPath $p -Destination "$p.v1-migration-incomplete-$runStamp" -Force } catch {} }
        }
    }
    if ($legacyStopped) { Restore-LegacyService }
    $code = if ($legacyStopped) { 36 } else { 35 }
    Finish $code "v1 migration failed: $msg. The v1 data in $LegacyDir was not modified$(if ($legacyStopped) { ' and the v1 database service was put back as it was' }). Log: $logPath"
}
