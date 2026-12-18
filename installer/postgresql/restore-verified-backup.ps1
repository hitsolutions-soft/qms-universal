#Requires -Version 5.1
# ==============================================================================
# HitzQMS -- Verified Safe Restore Procedure (non-destructive, staged)
#
# Guarantees:
#   1. Verifies backup manifest.json, completeness, dump footer, and SHA-256 of
#      the SQL dump + all preserved config/vault files BEFORE touching PostgreSQL.
#   2. Enforces schema/build compatibility: refuses restoring a backup whose
#      applied migrations exceed -MigrationsDir (target installed build).
#   3. Prevents accidental cloud protocol regression: refuses restoring a pre-055
#      backup onto a branch whose live DB already reconciled v2 watermarks or
#      activated sync protocol v2 (unless explicit -AllowCloudProtocolDowngrade).
#   4. Restores into an isolated temporary verification database first, validates
#      every table's row count against manifest.tableRowCounts, and only swaps
#      into the target database when -ApplyCutover is explicitly passed (retaining
#      the previous live database as <db>_pre_restore_<stamp> and never deleting
#      live DPAPI credentials or ProgramData markers).
#
# Exit codes:
#   0  = Verified (or restored & verified) successfully
#   1  = Argument / execution failure
#   31 = Backup integrity / checksum / completeness verification failed
#   33 = Schema/build incompatibility (backup newer than installed binary)
#   34 = Cloud protocol regression blocked (pre-055 backup onto v2-active DB)
#   35 = Staged restore or row-count verification failed (live DB untouched)
# ==============================================================================
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BackupRoot,
    [Parameter(Mandatory = $true)]
    [string]$PgBinDir,
    [string]$ProgramDataDir = "C:\ProgramData\HitzQMS",
    [string]$MigrationsDir = "",
    [string]$HostName = "",
    [int]$Port = 0,
    [string]$TargetDatabase = "",
    [string]$AppRole = "",
    [string]$SuperuserName = "postgres",
    [string]$SuperuserPassword = "",
    [switch]$VerifyOnly,
    [switch]$ApplyCutover,
    [switch]$AllowPartialRestore,
    [switch]$AllowCloudProtocolDowngrade
)

$ErrorActionPreference = "Stop"

function Log([string]$msg, [string]$level = "INFO") {
    $line = "[{0}] [{1}] {2}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $level, $msg
    Write-Host $line
}

function Fail([int]$code, [string]$tag, [string]$detail) {
    Log "${tag}: $detail" "ERROR"
    Write-Output "${tag}|$detail"
    exit $code
}

function Get-MigrationNum([string]$fn) {
    if ($fn -and $fn.Trim() -match '^(\d+)_') { return [int]$Matches[1] }
    return 0
}

function Quote-PgIdent([string]$ident) {
    if (-not $ident -or $ident -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {
        throw "Unsafe PostgreSQL identifier: '$ident'"
    }
    return '"' + $ident + '"'
}

function Invoke-Psql([string[]]$PsqlArgs) {
    # PowerShell 5.1 turns native stderr (including PostgreSQL RAISE NOTICE) into
    # terminating errors when ErrorActionPreference='Stop' and 2>&1 is used.
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & $psqlExe @PsqlArgs 2>&1
        $code = $LASTEXITCODE
        return [pscustomobject]@{
            ExitCode = $code
            Output   = @($out | ForEach-Object { [string]$_ })
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

if (-not $VerifyOnly -and -not $ApplyCutover) {
    # Safe default: verify only unless cutover is explicitly requested
    $VerifyOnly = $true
}

if (-not (Test-Path -LiteralPath $BackupRoot)) {
    Fail 31 "RESTORE_FAILED_ARCHIVE_MISSING" "Backup directory not found: $BackupRoot"
}

$psqlExe = Join-Path $PgBinDir "psql.exe"
if (-not (Test-Path -LiteralPath $psqlExe)) {
    Fail 1 "RESTORE_FAILED_PSQL_MISSING" "psql.exe not found at: $psqlExe"
}

# ------------------------------------------------------------------------------
# Step 1: Verify manifest.json, completeness, dump footer, and SHA-256 digests
# ------------------------------------------------------------------------------
$manifestPath = Join-Path $BackupRoot "manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath)) {
    Fail 31 "RESTORE_FAILED_MANIFEST_MISSING" "manifest.json is missing in $BackupRoot"
}

try {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    Fail 31 "RESTORE_FAILED_MANIFEST_CORRUPT" "Failed to parse manifest.json: $($_.Exception.Message)"
}

$excludedCount = if ($manifest.excludedTables) { @($manifest.excludedTables).Count } else { 0 }
$completeness = if ($manifest.backupCompleteness) { [string]$manifest.backupCompleteness } else { "unknown" }

if (-not $AllowPartialRestore) {
    if (-not $manifest.pgDumpSucceeded -or $completeness -ne "complete" -or $excludedCount -gt 0) {
        Fail 31 "RESTORE_FAILED_INCOMPLETE_BACKUP" "Backup is not a verified complete PostgreSQL dump (pgDumpSucceeded=$($manifest.pgDumpSucceeded), completeness=$completeness, excludedTables=$excludedCount)."
    }
    if (($null -ne $manifest.verified) -and (-not $manifest.verified)) {
        Fail 31 "RESTORE_FAILED_UNVERIFIED_BACKUP" "Backup manifest explicitly marks verified=false (reason=$($manifest.failureReason))."
    }
}

$dumpFile = if ($manifest.dumpFile) { [string]$manifest.dumpFile } else { "" }
$expectedSha = if ($manifest.dumpSha256) { ([string]$manifest.dumpSha256).Trim().ToLowerInvariant() } else { "" }
if (-not $dumpFile -or -not $expectedSha) {
    Fail 31 "RESTORE_FAILED_METADATA_MISSING" "manifest.json is missing dumpFile or dumpSha256."
}
if ($dumpFile.Contains("..") -or [System.IO.Path]::IsPathRooted($dumpFile) -or $dumpFile.Contains("\") -or $dumpFile.Contains("/")) {
    Fail 31 "RESTORE_FAILED_UNSAFE_PATH" "manifest.json dumpFile '$dumpFile' contains forbidden path characters."
}

$dumpFullPath = Join-Path $BackupRoot $dumpFile
if (-not (Test-Path -LiteralPath $dumpFullPath) -or ((Get-Item -LiteralPath $dumpFullPath).Length -eq 0)) {
    Fail 31 "RESTORE_FAILED_DUMP_MISSING" "SQL dump file is missing or empty: $dumpFullPath"
}

$actualSha = (Get-FileHash -LiteralPath $dumpFullPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha -ne $expectedSha) {
    Fail 31 "RESTORE_FAILED_CHECKSUM_MISMATCH" "SQL dump SHA-256 mismatch (expected=$expectedSha, actual=$actualSha)."
}

$dumpText = [System.IO.File]::ReadAllText($dumpFullPath, [System.Text.Encoding]::UTF8)
if ($dumpText -notmatch '-- PostgreSQL database dump complete') {
    Fail 31 "RESTORE_FAILED_TRUNCATED_DUMP" "SQL dump is missing '-- PostgreSQL database dump complete' footer."
}

# Verify SHA-256 of any preserved config/vault files recorded in manifest.fileSha256
if ($manifest.fileSha256) {
    foreach ($prop in $manifest.fileSha256.PSObject.Properties) {
        $rel = [string]$prop.Name
        $expHash = ([string]$prop.Value).Trim().ToLowerInvariant()
        if (-not $rel -or $rel.Contains("..") -or [System.IO.Path]::IsPathRooted($rel)) {
            Fail 31 "RESTORE_FAILED_UNSAFE_PATH" "Unsafe path in fileSha256: '$rel'"
        }
        $fp = Join-Path $BackupRoot ($rel -replace '/', '\')
        if (-not (Test-Path -LiteralPath $fp)) {
            Fail 31 "RESTORE_FAILED_FILE_MISSING" "Backup archive missing verified file '$rel'"
        }
        $actHash = (Get-FileHash -LiteralPath $fp -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actHash -ne $expHash) {
            Fail 31 "RESTORE_FAILED_CHECKSUM_MISMATCH" "Backup file '$rel' SHA-256 mismatch (expected=$expHash, actual=$actHash)"
        }
    }
}

Log "Backup archive integrity verified: $dumpFile (sha256=$actualSha, completeness=$completeness)"

# ------------------------------------------------------------------------------
# Step 2: Schema / build compatibility check BEFORE touching PostgreSQL
# ------------------------------------------------------------------------------
$backupMigrations = @()
if ($manifest.appliedMigrations) {
    $backupMigrations = @($manifest.appliedMigrations | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
}
if ($backupMigrations.Count -eq 0) {
    # Fallback for older v1 manifests: extract applied migrations directly from COPY public.schema_migrations
    $m = [regex]::Match($dumpText, '(?ms)COPY\s+public\.schema_migrations\s*\([^)]*\)\s+FROM\s+stdin;\r?\n(.*?)\r?\n\\\.')
    if ($m.Success) {
        foreach ($rowLine in ($m.Groups[1].Value -split "\r?\n")) {
            $cols = $rowLine -split "`t"
            if ($cols.Count -ge 2 -and $cols[1].Trim()) {
                $backupMigrations += $cols[1].Trim()
            }
        }
    }
}

$backupHighestNum = 0
$backupHighestFile = ""
if ($null -ne $manifest.highestAppliedMigrationNumber) {
    [void][int]::TryParse([string]$manifest.highestAppliedMigrationNumber, [ref]$backupHighestNum)
}
if ($manifest.highestAppliedMigration) {
    $backupHighestFile = ([string]$manifest.highestAppliedMigration).Trim()
}
foreach ($bm in $backupMigrations) {
    $bn = Get-MigrationNum $bm
    if ($bn -gt $backupHighestNum -or ($bn -eq $backupHighestNum -and $bm -gt $backupHighestFile)) {
        $backupHighestNum = $bn
        $backupHighestFile = $bm
    }
}

if ($MigrationsDir) {
    if (-not (Test-Path -LiteralPath $MigrationsDir)) {
        Fail 1 "RESTORE_FAILED_MIGRATIONS_DIR_MISSING" "MigrationsDir not found: $MigrationsDir"
    }
    $buildFiles = @(Get-ChildItem -Path $MigrationsDir -Filter "*.sql" | Where-Object {
        $_.Name -notmatch '^rollback_' -and $_.Name -notmatch '_rollback' -and $_.Name -notmatch 'preflight'
    })
    $buildSet = @{}
    $buildMaxNum = 0
    $buildMaxFile = ""
    foreach ($bf in $buildFiles) {
        $buildSet[$bf.Name] = $true
        $n = Get-MigrationNum $bf.Name
        if ($n -gt $buildMaxNum -or ($n -eq $buildMaxNum -and $bf.Name -gt $buildMaxFile)) {
            $buildMaxNum = $n
            $buildMaxFile = $bf.Name
        }
    }

    $unsupportedInBackup = @($backupMigrations | Where-Object { -not $buildSet.ContainsKey($_) })
    if ($buildMaxNum -gt 0 -and ($backupHighestNum -gt $buildMaxNum -or $unsupportedInBackup.Count -gt 0)) {
        $detail = if ($unsupportedInBackup.Count -gt 0) { $unsupportedInBackup -join ', ' } else { $backupHighestFile }
        Fail 33 "RESTORE_BLOCKED_SCHEMA_INCOMPATIBLE" "Backup schema (highest=#$backupHighestNum $backupHighestFile; unsupported=$detail) is newer than installed build (highest=#$buildMaxNum $buildMaxFile). Upgrade the application before restoring this backup."
    }
    Log "Build compatibility verified: backup highest migration=#$backupHighestNum <= build highest=#$buildMaxNum"
}

# ------------------------------------------------------------------------------
# Step 3: Resolve PostgreSQL connection & check cloud protocol regression guard
# ------------------------------------------------------------------------------
$credsPath = Join-Path $ProgramDataDir "credentials.json"
$pgCredsPath = Join-Path $ProgramDataDir "pg-credentials.json"
$creds = $null
if (Test-Path -LiteralPath $credsPath) {
    try { $creds = Get-Content -LiteralPath $credsPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
}

if (-not $HostName) { $HostName = if ($creds -and $creds.host) { [string]$creds.host } else { "127.0.0.1" } }
if ($Port -le 0) { $Port = if ($creds -and $creds.port) { [int]$creds.port } elseif ($manifest.databasePort) { [int]$manifest.databasePort } else { 5435 } }
if (-not $TargetDatabase) { $TargetDatabase = if ($creds -and $creds.database) { [string]$creds.database } elseif ($manifest.databaseName) { [string]$manifest.databaseName } else { "hospital_qms" } }
if (-not $AppRole) { $AppRole = if ($creds -and $creds.user) { [string]$creds.user } else { "qms_app" } }

$suPass = $SuperuserPassword
if (-not $suPass -and (Test-Path -LiteralPath $pgCredsPath)) {
    try {
        $pgCreds = Get-Content -LiteralPath $pgCredsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($pgCreds.superuserPassword) { $suPass = [string]$pgCreds.superuserPassword }
        elseif ($pgCreds.postgresPassword) { $suPass = [string]$pgCreds.postgresPassword }
    } catch {}
}
if (-not $suPass -and $creds -and $creds.password) { $suPass = [string]$creds.password }

$prevPgPass = $env:PGPASSWORD
$env:PGPASSWORD = if ($suPass) { $suPass } else { "" }

$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$stagingDb = "${TargetDatabase}_restore_verify_${stamp}"
$stagingCreated = $false

try {
    # Check live target DB for active protocol v2 / reconciled watermarks if restoring a pre-055 backup
    $liveRes = Invoke-Psql @('-q', '-t', '-A', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "SELECT 1 FROM pg_database WHERE datname = '$TargetDatabase';")
    $liveExists = (($liveRes.Output -join "`n").Trim())
    if ($liveExists -eq "1" -and $backupHighestNum -gt 0 -and $backupHighestNum -lt 55 -and (-not $AllowCloudProtocolDowngrade)) {
        $v2CheckSql = @"
DO `$`$
DECLARE v_v2 BIGINT := 0;
BEGIN
  IF to_regclass('public.head_office_sync_progress') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM pg_attribute
        WHERE attrelid = 'public.head_office_sync_progress'::regclass
          AND attname = 'sync_protocol_version' AND NOT attisdropped
     ) THEN
    EXECUTE 'SELECT COUNT(*) FROM public.head_office_sync_progress WHERE COALESCE(sync_protocol_version, 1) >= 2 OR COALESCE(required_protocol_version, 1) >= 2 OR watermarks_reconciled_at IS NOT NULL'
      INTO v_v2;
    IF v_v2 > 0 THEN
      RAISE NOTICE 'LIVE_V2_ACTIVE|%', v_v2;
    END IF;
  END IF;
END `$`$;
"@
        $v2Res = Invoke-Psql @('-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', $TargetDatabase, '-c', $v2CheckSql)
        if (($v2Res.Output -join "`n") -match 'LIVE_V2_ACTIVE\|(\d+)') {
            Fail 34 "RESTORE_BLOCKED_CLOUD_PROTOCOL_REGRESSION" "Live database '$TargetDatabase' has already reconciled cloud watermarks or activated sync protocol v2, while backup is pre-055 (highest=#$backupHighestNum). Restoring a pre-055 backup onto a cloud-ratcheted v2 branch is blocked to prevent sync downgrade failures."
        }
    }

    # --------------------------------------------------------------------------
    # Step 4: Staged restore into isolated temporary verification database
    # --------------------------------------------------------------------------
    $qStaging = Quote-PgIdent $stagingDb
    $qOwner = Quote-PgIdent $AppRole
    $qTarget = Quote-PgIdent $TargetDatabase

    Log "Creating isolated staging verification database '$stagingDb' (owner=$AppRole)..."
    $createRes = Invoke-Psql @('-q', '-v', 'ON_ERROR_STOP=1', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "CREATE DATABASE $qStaging OWNER $qOwner;")
    if ($createRes.ExitCode -ne 0) {
        Fail 35 "RESTORE_FAILED_STAGING_CREATE" "Failed to create temporary staging database '$stagingDb': $($createRes.Output -join ' | ')"
    }
    $stagingCreated = $true

    Log "Restoring SQL dump into '$stagingDb' with ON_ERROR_STOP=1..."
    $restoreRes = Invoke-Psql @('-q', '-v', 'ON_ERROR_STOP=1', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', $stagingDb, '-f', $dumpFullPath)
    if ($restoreRes.ExitCode -ne 0) {
        Fail 35 "RESTORE_FAILED_SQL_APPLY" "psql restore into staging database '$stagingDb' failed: $(($restoreRes.Output | Select-Object -Last 8) -join ' | ')"
    }

    # Verify table row counts against manifest.tableRowCounts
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
    $restoredCounts = @{}
    $countRes = Invoke-Psql @('-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', $stagingDb, '-v', 'ON_ERROR_STOP=1', '-c', $countSql)
    if ($countRes.ExitCode -ne 0) {
        Fail 35 "RESTORE_FAILED_COUNT_QUERY" "Failed to verify table row counts in '$stagingDb': $($countRes.Output -join ' | ')"
    }
    foreach ($line in $countRes.Output) {
        $s = [string]$line
        if ($s -match 'TABLE_COUNT\|([^|]+)\|(\d+)') {
            $restoredCounts["public.$($Matches[1].Trim())"] = [int64]$Matches[2]
        }
    }

    $mismatches = @()
    if ($manifest.tableRowCounts) {
        foreach ($prop in $manifest.tableRowCounts.PSObject.Properties) {
            $tbl = [string]$prop.Name
            $expCnt = [int64]$prop.Value
            if (-not $restoredCounts.ContainsKey($tbl)) {
                $mismatches += "${tbl}:missing(expected=$expCnt)"
            } elseif ($restoredCounts[$tbl] -ne $expCnt) {
                $mismatches += "${tbl}:actual=$($restoredCounts[$tbl])!=expected=$expCnt"
            }
        }
    }
    if ($mismatches.Count -gt 0) {
        Fail 35 "RESTORE_FAILED_ROWCOUNT_MISMATCH" "Restored table row count verification failed: $($mismatches -join ', ')"
    }
    Log "Staged restore verified: all $($restoredCounts.Count) public tables match manifest.tableRowCounts."

    # --------------------------------------------------------------------------
    # Step 5: Verify-only cleanup OR safe database swap cutover
    # --------------------------------------------------------------------------
    if ($ApplyCutover) {
        $preRestoreDb = "${TargetDatabase}_pre_restore_${stamp}"
        $qPreRestore = Quote-PgIdent $preRestoreDb
        Log "Applying cutover: renaming live '$TargetDatabase' -> '$preRestoreDb' (preserved) and '$stagingDb' -> '$TargetDatabase'..."

        if ($liveExists -eq "1") {
            [void](Invoke-Psql @('-q', '-v', 'ON_ERROR_STOP=1', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$TargetDatabase' AND pid <> pg_backend_pid();"))
            $renLive = Invoke-Psql @('-q', '-v', 'ON_ERROR_STOP=1', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "ALTER DATABASE $qTarget RENAME TO $qPreRestore;")
            if ($renLive.ExitCode -ne 0) {
                Fail 35 "RESTORE_FAILED_CUTOVER_RENAME_LIVE" "Could not rename live database '$TargetDatabase' to '$preRestoreDb' (live DB untouched): $($renLive.Output -join ' | ')"
            }
        }

        $renStage = Invoke-Psql @('-q', '-v', 'ON_ERROR_STOP=1', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "ALTER DATABASE $qStaging RENAME TO $qTarget;")
        if ($renStage.ExitCode -ne 0) {
            # Roll back rename if swap fails
            if ($liveExists -eq "1") {
                [void](Invoke-Psql @('-q', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "ALTER DATABASE $qPreRestore RENAME TO $qTarget;"))
            }
            Fail 35 "RESTORE_FAILED_CUTOVER_SWAP" "Failed to rename staged database '$stagingDb' to '$TargetDatabase'; original database restored: $($renStage.Output -join ' | ')"
        }
        $stagingCreated = $false
        Log "Safe cutover completed. Previous live DB preserved as '$preRestoreDb'. Live DPAPI vault & credentials untouched."
        Write-Output "RESTORE_CUTOVER_OK|target=$TargetDatabase|previousPreserved=$preRestoreDb|tables=$($restoredCounts.Count)|highestMigration=$backupHighestNum"
        exit 0
    } else {
        # VerifyOnly: drop temporary staging DB; live DB was never touched.
        [void](Invoke-Psql @('-q', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "DROP DATABASE IF EXISTS $qStaging;"))
        $stagingCreated = $false
        Log "Verify-only restore check passed. Live database '$TargetDatabase' and DPAPI credentials were untouched."
        Write-Output "RESTORE_VERIFIED_OK|backup=$BackupRoot|tables=$($restoredCounts.Count)|highestMigration=$backupHighestNum"
        exit 0
    }
} finally {
    if ($stagingCreated) {
        try {
            $qDrop = Quote-PgIdent $stagingDb
            [void](Invoke-Psql @('-q', '-h', $HostName, '-p', $Port, '-U', $SuperuserName, '-d', 'postgres', '-c', "DROP DATABASE IF EXISTS $qDrop;"))
        } catch {}
    }
    if ($null -eq $prevPgPass) { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue } else { $env:PGPASSWORD = $prevPgPass }
}
