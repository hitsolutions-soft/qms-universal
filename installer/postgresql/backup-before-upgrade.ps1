# ==============================================================================
# HitzQMS -- Pre-upgrade backup (non-destructive, verified)
# Copies runtime/config markers, DPAPI vault, and produces a verified complete
# PostgreSQL backup (including public.qms_supervisor_override_* via superuser).
# Never deletes sources. Never describes a partial dump as a complete backup.
# Exits non-zero (13) on failed or unverified backups unless -SkipPgDump or
# explicit -AllowUnverifiedBackup (or QMS_ALLOW_UNVERIFIED_BACKUP=1) is given.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$ProgramDataDir = "C:\ProgramData\HitzQMS",
    [string]$BackupRoot = "",
    [string]$PgBinDir = "",
    [string]$InstallerVersion = "",
    [string]$SuperuserName = "postgres",
    [string]$SuperuserPassword = "",
    [string]$ServiceName = "HitzQMS-PostgreSQL",
    [switch]$SkipPgDump,
    [switch]$AllowUnverifiedBackup
)

$ErrorActionPreference = "Continue"

if (-not $BackupRoot) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $BackupRoot = Join-Path $ProgramDataDir "upgrade-backups\pre-upgrade-$stamp"
}

New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
$logPath = Join-Path $BackupRoot "backup.log"

function Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Write-Host $line
    Add-Content -Path $logPath -Value $line -ErrorAction SilentlyContinue
}

Log "Pre-upgrade backup starting. Target=$BackupRoot InstallerVersion=$InstallerVersion"

$fileSha256 = [ordered]@{}
$preserveNames = @(
    ".env",
    "qms-runtime.json",
    "qms-config.json",
    "branch-identity.json",
    "credentials.json",
    "installation-mode.txt",
    "setup-operator.txt",
    "pg-credentials.json"
)

foreach ($name in $preserveNames) {
    $src = Join-Path $ProgramDataDir $name
    if (Test-Path -LiteralPath $src) {
        try {
            $dst = Join-Path $BackupRoot $name
            Copy-Item -LiteralPath $src -Destination $dst -Force
            $fileSha256[$name] = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLowerInvariant()
            Log "Copied $name"
        } catch {
            Log "WARN: could not copy ${name}: $($_.Exception.Message)"
        }
    } else {
        Log "Skip missing $name"
    }
}

# Non-destructive copy of DPAPI vault file if present (never alters or removes live vault)
$vaultSrc = Join-Path $ProgramDataDir "vault\branch_installation.dpapi"
if (Test-Path -LiteralPath $vaultSrc) {
    try {
        $vaultBackupDir = Join-Path $BackupRoot "vault"
        New-Item -ItemType Directory -Force -Path $vaultBackupDir | Out-Null
        $vaultDst = Join-Path $vaultBackupDir "branch_installation.dpapi"
        Copy-Item -LiteralPath $vaultSrc -Destination $vaultDst -Force
        $fileSha256["vault/branch_installation.dpapi"] = (Get-FileHash -LiteralPath $vaultDst -Algorithm SHA256).Hash.ToLowerInvariant()
        $isElevatedAdmin = $false
        try {
            $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
            $isElevatedAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        } catch {}
        if ($isElevatedAdmin) {
            & icacls.exe "$vaultBackupDir" /inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 2>&1 | Out-Null
        }
        Log "Copied DPAPI vault backup (live vault untouched)"
    } catch {
        Log "WARN: DPAPI vault backup copy failed (live vault untouched): $($_.Exception.Message)"
    }
}

# Snapshot PG_VERSION marker only (never copy full pgdata here -- too large; dump is preferred)
$pgVersion = Join-Path $ProgramDataDir "pgdata\PG_VERSION"
$pgMajorVersion = $null
if (Test-Path -LiteralPath $pgVersion) {
    try {
        New-Item -ItemType Directory -Force -Path (Join-Path $BackupRoot "pgdata-marker") | Out-Null
        $pgVerDst = Join-Path $BackupRoot "pgdata-marker\PG_VERSION"
        Copy-Item -LiteralPath $pgVersion -Destination $pgVerDst -Force
        $pgMajorVersion = (Get-Content -LiteralPath $pgVerDst -Raw -ErrorAction SilentlyContinue).Trim()
        $fileSha256["pgdata-marker/PG_VERSION"] = (Get-FileHash -LiteralPath $pgVerDst -Algorithm SHA256).Hash.ToLowerInvariant()
        Log "Copied pgdata/PG_VERSION marker ($pgMajorVersion)"
    } catch {
        Log "WARN: PG_VERSION copy failed: $($_.Exception.Message)"
    }
}

function Test-PgPort([string]$HostName, [int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(2000)) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

# Returns $null when PostgreSQL accepts connections, otherwise the exact reason it does not.
function Ensure-PgReachableForBackup([string]$HostName, [int]$Port) {
    if (Test-PgPort $HostName $Port) {
        Log "PostgreSQL is accepting connections on ${HostName}:$Port."
        return $null
    }
    $dataDir = Join-Path $ProgramDataDir "pgdata"
    Log "PostgreSQL is not accepting connections on ${HostName}:$Port. Starting service '$ServiceName' for the pre-upgrade backup (data directory $dataDir is used as-is; nothing is deleted)."
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if (-not $svc) {
        $pgCtl = Join-Path $PgBinDir "pg_ctl.exe"
        if (-not (Test-Path -LiteralPath $pgCtl)) {
            return "PostgreSQL is not running on ${HostName}:$Port, service '$ServiceName' is not registered and pg_ctl.exe is missing at '$pgCtl'"
        }
        Log "Service '$ServiceName' is not registered. Registering it: pg_ctl register -N $ServiceName -D $dataDir -S auto -w -o ""-p $Port"""
        $regOut = & $pgCtl register -N $ServiceName -D $dataDir -S auto -w -o "-p $Port" 2>&1
        Log "pg_ctl register exit=$LASTEXITCODE output: $(($regOut | Out-String).Trim())"
        $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if (-not $svc) {
            return "PostgreSQL is not running on ${HostName}:$Port and service '$ServiceName' could not be registered (pg_ctl register exit=$LASTEXITCODE)"
        }
    }
    if ($svc.Status -ne 'Running') {
        try {
            Start-Service -Name $ServiceName -ErrorAction Stop
        } catch {
            return "PostgreSQL service '$ServiceName' failed to start for the pre-upgrade backup: $($_.Exception.Message). Check $dataDir\log for the server error"
        }
    }
    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline) {
        if (Test-PgPort $HostName $Port) {
            Log "PostgreSQL service '$ServiceName' is running and accepting connections on ${HostName}:$Port."
            return $null
        }
        Start-Sleep -Seconds 2
    }
    $status = (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue).Status
    return "PostgreSQL service '$ServiceName' (status=$status) did not accept connections on ${HostName}:$Port within 90 seconds. Check $dataDir\log for the server error"
}

$dumpOk = $false
$verified = $false
$failureReason = $null
$backupCompleteness = if ($SkipPgDump) { "skipped" } else { "failed" }
$dumpFileName = $null
$dumpSha256 = $null
$dumpSizeBytes = 0
$dumpFooterVerified = $false
$coreTablesVerified = $false
$dumpUser = $null
$databaseName = $null
$databasePort = $null
$excludedTables = @()
$supervisorOverrideTablesInDb = @()
$supervisorOverrideTablesIncluded = @()
$tableRowCounts = [ordered]@{}
$appliedMigrations = @()
$highestAppliedMigration = $null
$highestAppliedMigrationNumber = 0
$syncProtocolState = $null

if (-not $SkipPgDump) {
    $pgDump = if ($PgBinDir) { Join-Path $PgBinDir "pg_dump.exe" } else { "" }
    $psqlExe = if ($PgBinDir) { Join-Path $PgBinDir "psql.exe" } else { "" }
    $credsPath = Join-Path $ProgramDataDir "credentials.json"
    $pgCredsPath = Join-Path $ProgramDataDir "pg-credentials.json"

    if (-not $PgBinDir -or -not (Test-Path -LiteralPath $pgDump)) {
        $backupCompleteness = "failed"
        $failureReason = "pg_dump.exe missing at '$pgDump'"
        Log "ERROR: $failureReason"
    } elseif (-not (Test-Path -LiteralPath $credsPath)) {
        $backupCompleteness = "failed"
        $failureReason = "credentials.json missing at '$credsPath'"
        Log "ERROR: $failureReason"
    } else {
        $pgReachableError = $null
        try {
            $creds = Get-Content -LiteralPath $credsPath -Raw | ConvertFrom-Json
            $hostName = if ($creds.host) { [string]$creds.host } else { "127.0.0.1" }
            $port = if ($creds.port) { [int]$creds.port } else { 5435 }
            $db = if ($creds.database) { [string]$creds.database } else { "hospital_qms" }
            $appUser = if ($creds.user) { [string]$creds.user } else { "qms_app" }
            $appPass = [string]$creds.password
            $databaseName = $db
            $databasePort = $port

            # Resolve superuser password: explicit param -> pg-credentials.json -> install-pg default (same as appPass)
            $suPass = $SuperuserPassword
            if (-not $suPass -and (Test-Path -LiteralPath $pgCredsPath)) {
                try {
                    $pgCreds = Get-Content -LiteralPath $pgCredsPath -Raw | ConvertFrom-Json
                    if ($pgCreds.superuserPassword) { $suPass = [string]$pgCreds.superuserPassword }
                    elseif ($pgCreds.postgresPassword) { $suPass = [string]$pgCreds.postgresPassword }
                } catch {}
            }
            if (-not $suPass) {
                $suPass = $appPass
            }

            # During an upgrade the previously installed version's uninstaller stops and unregisters
            # the database service before files are replaced, so pg_dump used to find nothing listening
            # and the upgrade failed with exit 13. Bring the existing cluster back first, registered
            # exactly as install-pg.ps1 registers it (same bin dir, data dir and port).
            $pgReachableError = Ensure-PgReachableForBackup -HostName $hostName -Port $port
            if ($pgReachableError) { throw $pgReachableError }

            $outSqlComplete = Join-Path $BackupRoot "hospital_qms.pre-upgrade.sql"
            $outSqlPartial = Join-Path $BackupRoot "hospital_qms.pre-upgrade.partial.sql"

            # 1. Attempt COMPLETE backup as PostgreSQL superuser (includes public.qms_supervisor_override_*)
            $env:PGPASSWORD = $suPass
            Log "Attempting COMPLETE pg_dump of $db on ${hostName}:$port as superuser '$SuperuserName' (password redacted)"
            # pg_dump's stderr goes through Log (UTF-8). "2>> $logPath" made Windows PowerShell append
            # UTF-16 text to the UTF-8 log, which is why earlier backup.log files read "p g _ d u m p".
            $dumpErr = & $pgDump -h $hostName -p $port -U $SuperuserName -d $db -F p -f $outSqlComplete 2>&1
            $dumpExit = $LASTEXITCODE
            foreach ($el in @($dumpErr)) { if ("$el".Trim()) { Log "pg_dump: $(("$el").Trim())" } }
            if ($dumpExit -eq 0 -and (Test-Path -LiteralPath $outSqlComplete) -and ((Get-Item -LiteralPath $outSqlComplete).Length -gt 0)) {
                $dumpSizeBytes = (Get-Item -LiteralPath $outSqlComplete).Length
                $allTablesVerified = $true
                if (Test-Path -LiteralPath $psqlExe) {
                    $countSql = @"
DO `$`$
DECLARE r RECORD; c BIGINT;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename LOOP
    EXECUTE format('SELECT COUNT(*) FROM public.%I', r.tablename) INTO c;
    RAISE NOTICE 'TABLE_COUNT|%|%', r.tablename, c;
  END LOOP;
END `$`$;
"@
                    $countLines = & $psqlExe -h $hostName -p $port -U $SuperuserName -d $db -v ON_ERROR_STOP=1 -c $countSql 2>&1
                    foreach ($line in $countLines) {
                        $s = [string]$line
                        if ($s -match 'TABLE_COUNT\|([^|]+)\|(\d+)') {
                            $tbl = $Matches[1].Trim()
                            $cnt = [int64]$Matches[2]
                            $tableRowCounts["public.$tbl"] = $cnt
                            if ($tbl -like 'qms_supervisor_override_*') {
                                $supervisorOverrideTablesInDb += "public.$tbl"
                            }
                        }
                    }

                    # Capture applied schema_migrations list for restore & downgrade verification
                    $migRows = & $psqlExe -q -t -A -h $hostName -p $port -U $SuperuserName -d $db -c "SELECT filename FROM public.schema_migrations ORDER BY filename;" 2>$null
                    if ($LASTEXITCODE -eq 0 -and $migRows) {
                        foreach ($mr in $migRows) {
                            $mf = ([string]$mr).Trim()
                            if (-not $mf) { continue }
                            $appliedMigrations += $mf
                            if ($mf -match '^(\d+)_') {
                                $mn = [int]$Matches[1]
                                if ($mn -gt $highestAppliedMigrationNumber -or ($mn -eq $highestAppliedMigrationNumber -and $mf -gt $highestAppliedMigration)) {
                                    $highestAppliedMigrationNumber = $mn
                                    $highestAppliedMigration = $mf
                                }
                            }
                        }
                    }

                    # Capture Head Office sync protocol state (non-fatal if pre-055)
                    $syncSql = @"
DO `$`$
DECLARE
  v_has_v2 BOOLEAN := FALSE;
  v_proto INT := 1;
  v_req INT := 1;
  v_wm TEXT := '';
  v_last BIGINT := 0;
BEGIN
  IF to_regclass('public.head_office_sync_progress') IS NOT NULL THEN
    SELECT COALESCE(MAX(last_delivered_outbox_id), 0) INTO v_last FROM public.head_office_sync_progress;
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = 'public.head_office_sync_progress'::regclass
         AND attname = 'sync_protocol_version' AND NOT attisdropped
    ) INTO v_has_v2;
    IF v_has_v2 THEN
      EXECUTE 'SELECT COALESCE(MAX(sync_protocol_version), 1), COALESCE(MAX(required_protocol_version), 1), COALESCE(MAX(watermarks_reconciled_at)::text, '''') FROM public.head_office_sync_progress'
        INTO v_proto, v_req, v_wm;
    END IF;
    RAISE NOTICE 'SYNC_STATE|%|%|%|%', v_proto, v_req, v_wm, v_last;
  END IF;
END `$`$;
"@
                    $syncLines = & $psqlExe -h $hostName -p $port -U $SuperuserName -d $db -c $syncSql 2>&1
                    foreach ($sl in $syncLines) {
                        $ss = [string]$sl
                        if ($ss -match 'SYNC_STATE\|(\d+)\|(\d+)\|([^|]*)\|(\d+)') {
                            $syncProtocolState = [ordered]@{
                                syncProtocolVersion     = [int]$Matches[1]
                                requiredProtocolVersion = [int]$Matches[2]
                                watermarksReconciledAt  = if ($Matches[3].Trim()) { $Matches[3].Trim() } else { $null }
                                lastDeliveredOutboxId   = [int64]$Matches[4]
                            }
                        }
                    }
                }

                # Structural + cryptographic verification of the SQL dump
                $dumpContent = [System.IO.File]::ReadAllText($outSqlComplete, [System.Text.Encoding]::UTF8)
                $dumpFooterVerified = ($dumpContent -match '-- PostgreSQL database dump complete')
                $hasSchemaMigDef = ($dumpContent -match 'CREATE TABLE\s+(?:public\.)?schema_migrations\b')
                $hasOutboxDef = ($dumpContent -match 'CREATE TABLE\s+(?:public\.)?sync_outbox\b')
                $coreTablesVerified = ($tableRowCounts.Count -eq 0) -or ($hasSchemaMigDef -and $hasOutboxDef)

                $missingOverrideTables = @()
                foreach ($ovTbl in $supervisorOverrideTablesInDb) {
                    $escapedTbl = [regex]::Escape($ovTbl)
                    if ($dumpContent -match ("CREATE TABLE\s+" + $escapedTbl + "\b")) {
                        $supervisorOverrideTablesIncluded += $ovTbl
                    } else {
                        $missingOverrideTables += $ovTbl
                        $allTablesVerified = $false
                    }
                }

                $dumpSha256 = (Get-FileHash -LiteralPath $outSqlComplete -Algorithm SHA256).Hash.ToLowerInvariant()
                $dumpOk = $true
                $dumpUser = $SuperuserName
                $dumpFileName = "hospital_qms.pre-upgrade.sql"
                $fileSha256[$dumpFileName] = $dumpSha256

                if (-not $dumpFooterVerified) {
                    $backupCompleteness = "corrupt_truncated_dump"
                    $failureReason = "pg_dump output is missing '-- PostgreSQL database dump complete' footer (truncated dump)"
                    Log "ERROR: $failureReason"
                } elseif (-not $coreTablesVerified) {
                    $backupCompleteness = "incomplete_missing_core_tables"
                    $failureReason = "pg_dump output is missing core table definitions (schema_migrations/sync_outbox)"
                    Log "ERROR: $failureReason"
                } elseif (-not $allTablesVerified) {
                    $backupCompleteness = "partial_missing_override_tables"
                    $excludedTables = $missingOverrideTables
                    $failureReason = "pg_dump completed but missing override table definitions: $($missingOverrideTables -join ', ')"
                    Log "ERROR: $failureReason"
                } else {
                    $backupCompleteness = "complete"
                    $excludedTables = @()
                    $verified = $true
                    Log "COMPLETE pg_dump verified: $outSqlComplete (sha256=$dumpSha256, bytes=$dumpSizeBytes, tables=$($tableRowCounts.Count), overrideTables=$($supervisorOverrideTablesIncluded.Count), highestMigration=#$highestAppliedMigrationNumber)"
                }
            } else {
                # Clean up any empty/truncated complete dump file before partial fallback
                if (Test-Path -LiteralPath $outSqlComplete) {
                    Remove-Item -LiteralPath $outSqlComplete -Force -ErrorAction SilentlyContinue
                }
                Log "WARN: Superuser pg_dump as '$SuperuserName' failed (exit=$dumpExit). Attempting fallback partial dump as '$appUser' excluding superuser-only public.qms_supervisor_override_* tables."

                $env:PGPASSWORD = $appPass
                $knownOverrideTables = @(
                    "public.qms_supervisor_override_authorizations",
                    "public.qms_supervisor_override_keys",
                    "public.qms_supervisor_override_nonces",
                    "public.qms_supervisor_override_active_overrides"
                )
                $dumpErr = & $pgDump -h $hostName -p $port -U $appUser -d $db -F p --exclude-table="public.qms_supervisor_override_*" -f $outSqlPartial 2>&1
                $dumpExit = $LASTEXITCODE
                foreach ($el in @($dumpErr)) { if ("$el".Trim()) { Log "pg_dump: $(("$el").Trim())" } }
                if ($dumpExit -eq 0 -and (Test-Path -LiteralPath $outSqlPartial) -and ((Get-Item -LiteralPath $outSqlPartial).Length -gt 0)) {
                    $dumpOk = $true
                    $dumpUser = $appUser
                    $dumpFileName = "hospital_qms.pre-upgrade.partial.sql"
                    $dumpSizeBytes = (Get-Item -LiteralPath $outSqlPartial).Length
                    $dumpSha256 = (Get-FileHash -LiteralPath $outSqlPartial -Algorithm SHA256).Hash.ToLowerInvariant()
                    $fileSha256[$dumpFileName] = $dumpSha256
                    $backupCompleteness = "partial_excluding_superuser_override_tables"
                    $excludedTables = $knownOverrideTables
                    $failureReason = "Only a partial pg_dump excluding superuser-only override tables could be created"
                    Log "WARN: PARTIAL pg_dump written to $outSqlPartial (sha256=$dumpSha256). NOT A COMPLETE BACKUP -- excluded tables: $($excludedTables -join ', ')"
                } else {
                    if (Test-Path -LiteralPath $outSqlPartial) {
                        Remove-Item -LiteralPath $outSqlPartial -Force -ErrorAction SilentlyContinue
                    }
                    $backupCompleteness = "failed"
                    $failureReason = "pg_dump failed for both superuser '$SuperuserName' and app role '$appUser' (exit=$dumpExit)"
                    Log "ERROR: $failureReason (config backup retained; DB dump unavailable)"
                }
            }
        } catch {
            $backupCompleteness = "failed"
            $failureReason = if ($pgReachableError) { $pgReachableError } else { "pg_dump exception: $($_.Exception.Message)" }
            Log "ERROR: $failureReason"
        } finally {
            Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
        }
    }
}

# Fallback: verified FILE-LEVEL copy of a cleanly stopped cluster. Used when pg_dump is impossible
# (cluster will not start, unknown superuser password, v1 data with missing credentials). Only taken
# when no postmaster.pid exists, i.e. PostgreSQL is not running and the files are consistent.
$fileCopy = $null
# Only when PostgreSQL could not be reached at all. If it answered but the dump failed or was
# partial (authentication, permissions), that is a real problem to report, not to paper over.
$pgUnreachable = [bool]$pgReachableError -and -not ($databasePort -and (Test-PgPort "127.0.0.1" ([int]$databasePort)))
if (-not $SkipPgDump -and -not $verified -and $pgUnreachable) {
    $srcData = Join-Path $ProgramDataDir "pgdata"
    $pidFile = Join-Path $srcData "postmaster.pid"
    # A cold copy is only consistent when PostgreSQL itself recorded a clean shutdown. pg_controldata
    # reads global/pg_control; anything other than "shut down" (crash, in production, unreadable or
    # not a real cluster) means the copy could not be restored reliably, so no fallback is taken.
    $clusterState = $null
    $controlData = if ($PgBinDir) { Join-Path $PgBinDir "pg_controldata.exe" } else { "" }
    if ((Test-Path -LiteralPath (Join-Path $srcData "PG_VERSION")) -and -not (Test-Path -LiteralPath $pidFile) -and $controlData -and (Test-Path -LiteralPath $controlData)) {
        try {
            $cdOut = & $controlData -D "$srcData" 2>&1 | ForEach-Object { "$_" }
            if ($LASTEXITCODE -eq 0) {
                $stateLine = @($cdOut | Where-Object { $_ -match '^Database cluster state:' }) | Select-Object -First 1
                if ($stateLine) { $clusterState = ($stateLine -replace '^Database cluster state:\s*', '').Trim() }
            } else {
                Log "No file-level fallback: pg_controldata could not read $srcData (exit $LASTEXITCODE): $((@($cdOut) | Select-Object -First 3) -join ' | ')"
            }
        } catch {
            Log "No file-level fallback: pg_controldata failed: $($_.Exception.Message)"
        }
        if ($clusterState -and $clusterState -ne 'shut down') {
            Log "No file-level fallback: PostgreSQL reports cluster state '$clusterState' (not a clean shutdown), so a file copy would not be consistent."
        }
    }
    if ($clusterState -eq 'shut down') {
        Log "pg_dump unavailable ($failureReason). pg_controldata reports the cluster was shut down cleanly: taking a verified file-level copy of $srcData."
        try {
            $srcFull = (Resolve-Path -LiteralPath $srcData).Path.TrimEnd('\')
            $srcFiles = @(Get-ChildItem -LiteralPath $srcFull -Recurse -File -Force -ErrorAction Stop)
            $srcBytes = [long](($srcFiles | Measure-Object -Property Length -Sum).Sum)
            $qual = (Split-Path -Qualifier ([System.IO.Path]::GetFullPath($BackupRoot))).TrimEnd(':')
            $drv = Get-PSDrive -Name $qual -ErrorAction SilentlyContinue
            if ($drv -and $drv.Free -lt ($srcBytes + 256MB)) {
                throw ("not enough free space on {0}: for a file-level copy of {1:N0} MB, need {2:N0} MB, have {3:N0} MB" -f $qual, ($srcBytes / 1MB), (($srcBytes + 256MB) / 1MB), ($drv.Free / 1MB))
            }
            $dst = Join-Path $BackupRoot "pgdata-filecopy"
            & robocopy.exe "$srcFull" "$dst" /E /COPY:DAT /DCOPY:T /R:1 /W:1 /NP /NFL /NDL /NJH /NJS | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "robocopy failed (exit $LASTEXITCODE)" }
            $hashLines = New-Object System.Collections.Generic.List[string]
            $bad = @()
            foreach ($sf in $srcFiles) {
                $rel = $sf.FullName.Substring($srcFull.Length).TrimStart('\')
                $df = Join-Path $dst $rel
                if (-not (Test-Path -LiteralPath $df)) { $bad += $rel; continue }
                $h1 = (Get-FileHash -LiteralPath $sf.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                $h2 = (Get-FileHash -LiteralPath $df -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($h1 -ne $h2) { $bad += $rel } else { $hashLines.Add("$h1  $rel") }
            }
            if ($bad.Count -gt 0) { throw "copy verification failed for $($bad.Count) file(s): $((@($bad | Select-Object -First 5)) -join ', ')" }
            if (Test-Path -LiteralPath $pidFile) { throw "PostgreSQL was started during the copy, so the copy is not consistent" }
            $listPath = Join-Path $BackupRoot "pgdata-filecopy.sha256"
            [System.IO.File]::WriteAllLines($listPath, $hashLines, (New-Object System.Text.UTF8Encoding($false)))
            $fileCopy = [ordered]@{
                directory  = "pgdata-filecopy"
                fileCount  = $srcFiles.Count
                totalBytes = $srcBytes
                listFile   = "pgdata-filecopy.sha256"
                listSha256 = (Get-FileHash -LiteralPath $listPath -Algorithm SHA256).Hash.ToLowerInvariant()
            }
            $verified = $true
            $backupCompleteness = "complete-file-level"
            Log ("Verified file-level copy: {0} files, {1:N0} MB, every file SHA-256 identical to the source. Restore = stop the service and copy pgdata-filecopy back to pgdata." -f $srcFiles.Count, ($srcBytes / 1MB))
        } catch {
            $failureReason = "$failureReason; file-level copy also failed: $($_.Exception.Message)"
            Log "ERROR: $failureReason"
        }
    } elseif (Test-Path -LiteralPath $pidFile) {
        Log "No file-level fallback: $pidFile exists (PostgreSQL is running or was not shut down cleanly), so a file copy would not be consistent."
    }
}

$restoreInstructionsPath = Join-Path $BackupRoot "RESTORE_INSTRUCTIONS.txt"
$restoreDumpName = if ($dumpFileName) { $dumpFileName } else { "hospital_qms.pre-upgrade.sql" }
$restoreDumpFullPath = Join-Path $BackupRoot $restoreDumpName
$restoreLines = @(
    "HitzQMS Pre-Upgrade Backup & Restore Instructions",
    "=================================================",
    "Created At          : $((Get-Date).ToString('o'))",
    "Installer Version   : $InstallerVersion",
    "Verified Complete   : $verified",
    "Backup Completeness : $backupCompleteness",
    "Highest Migration   : #$highestAppliedMigrationNumber ($highestAppliedMigration)",
    "Dump File           : $(if ($dumpFileName) { $dumpFileName } else { 'NONE' })",
    "Dump User           : $(if ($dumpUser) { $dumpUser } else { 'NONE' })",
    "Dump SHA-256        : $(if ($dumpSha256) { $dumpSha256 } else { 'NONE' })",
    "Excluded Tables     : $(if ($excludedTables.Count -gt 0) { $excludedTables -join ', ' } else { 'None (all public tables included)' })",
    "",
    "1. Recommended Verified Safe Restore (schema-checked, staged verification before cutover):",
    "   & `"installer\postgresql\restore-verified-backup.ps1`" -BackupRoot `"$BackupRoot`" -PgBinDir `"$PgBinDir`" -ProgramDataDir `"$ProgramDataDir`" -VerifyOnly",
    "   To perform staged cutover after verification succeeds, replace -VerifyOnly with -ApplyCutover.",
    "",
    "2. Manual Database Restore (run as PostgreSQL superuser 'postgres' into a clean target database):",
    "   `$env:PGPASSWORD = '<postgres_password>'",
    "   & `"$PgBinDir\psql.exe`" -h 127.0.0.1 -p <port> -U postgres -d postgres -v ON_ERROR_STOP=1 -c `"CREATE DATABASE hospital_qms_restored OWNER qms_app;`"",
    "   & `"$PgBinDir\psql.exe`" -h 127.0.0.1 -p <port> -U postgres -d hospital_qms_restored -v ON_ERROR_STOP=1 -f `"$restoreDumpFullPath`"",
    "   After verifying row counts in hospital_qms_restored, stop HitzQMS-Backend and swap databases via ALTER DATABASE ... RENAME TO.",
    "",
    "3. Configuration & DPAPI Vault Preservation:",
    "   Live files under $ProgramDataDir (.env, credentials.json, qms-runtime.json, vault\branch_installation.dpapi) were NOT modified by this backup.",
    "   Note: vault\branch_installation.dpapi is protected with Windows CurrentUser DPAPI under NT AUTHORITY\SYSTEM on this machine."
)
if ($fileCopy) {
    $restoreLines += @(
        "",
        "FILE-LEVEL BACKUP (pg_dump was not possible):",
        "   $BackupRoot\pgdata-filecopy is a verified copy of the stopped cluster ($($fileCopy.fileCount) files; SHA-256 list in pgdata-filecopy.sha256).",
        "   To restore: stop the HitzQMS-PostgreSQL service, rename the current pgdata folder, copy pgdata-filecopy to $ProgramDataDir\pgdata, start the service."
    )
}
if ($excludedTables.Count -gt 0) {
    $restoreLines += @(
        "",
        "WARNING -- PARTIAL BACKUP:",
        "   This dump excluded superuser-only tables: $($excludedTables -join ', ')."
    )
}
[System.IO.File]::WriteAllText($restoreInstructionsPath, ($restoreLines -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))

$manifest = [ordered]@{
    schemaVersion                    = "2.0"
    createdAt                        = (Get-Date).ToString("o")
    installerVersion                 = $InstallerVersion
    programDataDir                   = $ProgramDataDir
    backupRoot                       = $BackupRoot
    databaseName                     = $databaseName
    databasePort                     = $databasePort
    pgMajorVersion                   = $pgMajorVersion
    pgDumpSucceeded                  = $dumpOk
    verified                         = $verified
    backupCompleteness               = $backupCompleteness
    failureReason                    = $failureReason
    dumpFile                         = $dumpFileName
    dumpSizeBytes                    = $dumpSizeBytes
    dumpFooterVerified               = $dumpFooterVerified
    coreTablesVerified               = $coreTablesVerified
    dumpUser                         = $dumpUser
    dumpSha256                       = $dumpSha256
    excludedTables                   = @($excludedTables)
    supervisorOverrideTablesInDb     = @($supervisorOverrideTablesInDb)
    supervisorOverrideTablesIncluded = @($supervisorOverrideTablesIncluded)
    tableCount                       = $tableRowCounts.Count
    tableRowCounts                   = $tableRowCounts
    appliedMigrationsCount           = $appliedMigrations.Count
    appliedMigrations                = @($appliedMigrations)
    highestAppliedMigration          = $highestAppliedMigration
    highestAppliedMigrationNumber    = $highestAppliedMigrationNumber
    syncProtocolState                = $syncProtocolState
    fileSha256                       = $fileSha256
    fileLevelCopy                    = $fileCopy
    restoreInstructionsPath          = $restoreInstructionsPath
    note                             = "Non-destructive backup. Source ProgramData was not deleted or relocated. Partial or unverified backups are explicitly labeled and block upgrades unless explicitly authorized."
}
$manifestJson = $manifest | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText((Join-Path $BackupRoot "manifest.json"), $manifestJson, (New-Object System.Text.UTF8Encoding($false)))
Log "Backup finished. dumpOk=$dumpOk verified=$verified completeness=$backupCompleteness"

if ($verified) {
    Write-Output "BACKUP_OK|$BackupRoot|dump=$dumpOk|completeness=$backupCompleteness|verified=True"
    exit 0
}

if ($SkipPgDump) {
    Write-Output "BACKUP_OK|$BackupRoot|dump=False|completeness=skipped|verified=False"
    exit 0
}

$explicitOverride = $AllowUnverifiedBackup -or ($env:QMS_ALLOW_UNVERIFIED_BACKUP -eq '1')
if ($explicitOverride) {
    Log "WARN: Backup verification did not succeed (completeness=$backupCompleteness, reason=$failureReason), but explicit -AllowUnverifiedBackup / QMS_ALLOW_UNVERIFIED_BACKUP=1 override was authorized."
    Write-Output "BACKUP_OVERRIDE_ACCEPTED|$BackupRoot|dump=$dumpOk|completeness=$backupCompleteness|verified=False"
    exit 0
}

Log "ERROR: Blocking upgrade because pre-upgrade backup failed or could not be verified (completeness=$backupCompleteness, reason=$failureReason)."
Write-Output "BACKUP_FAILED|$BackupRoot|dump=$dumpOk|completeness=$backupCompleteness|verified=False|reason=$failureReason"
exit 13
