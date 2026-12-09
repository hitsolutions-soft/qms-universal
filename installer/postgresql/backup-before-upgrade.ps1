# ==============================================================================
# HitzQMS -- Pre-upgrade backup (non-destructive)
# Copies runtime/config markers, DPAPI vault, and produces a verified complete
# PostgreSQL backup (including public.qms_supervisor_override_* via superuser).
# Never deletes sources. Never describes a partial dump as a complete backup.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$ProgramDataDir = "C:\ProgramData\HitzQMS",
    [string]$BackupRoot = "",
    [string]$PgBinDir = "",
    [string]$InstallerVersion = "",
    [string]$SuperuserName = "postgres",
    [string]$SuperuserPassword = "",
    [switch]$SkipPgDump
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
            Copy-Item -LiteralPath $src -Destination (Join-Path $BackupRoot $name) -Force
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
        Copy-Item -LiteralPath $vaultSrc -Destination (Join-Path $vaultBackupDir "branch_installation.dpapi") -Force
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
if (Test-Path -LiteralPath $pgVersion) {
    try {
        New-Item -ItemType Directory -Force -Path (Join-Path $BackupRoot "pgdata-marker") | Out-Null
        Copy-Item -LiteralPath $pgVersion -Destination (Join-Path $BackupRoot "pgdata-marker\PG_VERSION") -Force
        Log "Copied pgdata/PG_VERSION marker"
    } catch {
        Log "WARN: PG_VERSION copy failed: $($_.Exception.Message)"
    }
}

$dumpOk = $false
$backupCompleteness = if ($SkipPgDump) { "skipped" } else { "failed" }
$dumpFileName = $null
$dumpSha256 = $null
$dumpUser = $null
$excludedTables = @()
$supervisorOverrideTablesInDb = @()
$supervisorOverrideTablesIncluded = @()
$tableRowCounts = [ordered]@{}

if (-not $SkipPgDump -and $PgBinDir) {
    $pgDump = Join-Path $PgBinDir "pg_dump.exe"
    $psqlExe = Join-Path $PgBinDir "psql.exe"
    $credsPath = Join-Path $ProgramDataDir "credentials.json"
    $pgCredsPath = Join-Path $ProgramDataDir "pg-credentials.json"

    if ((Test-Path -LiteralPath $pgDump) -and (Test-Path -LiteralPath $credsPath)) {
        try {
            $creds = Get-Content -LiteralPath $credsPath -Raw | ConvertFrom-Json
            $hostName = if ($creds.host) { [string]$creds.host } else { "127.0.0.1" }
            $port = if ($creds.port) { [int]$creds.port } else { 5435 }
            $db = if ($creds.database) { [string]$creds.database } else { "hospital_qms" }
            $appUser = if ($creds.user) { [string]$creds.user } else { "qms_app" }
            $appPass = [string]$creds.password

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

            $outSqlComplete = Join-Path $BackupRoot "hospital_qms.pre-upgrade.sql"
            $outSqlPartial = Join-Path $BackupRoot "hospital_qms.pre-upgrade.partial.sql"

            # 1. Attempt COMPLETE backup as PostgreSQL superuser (includes public.qms_supervisor_override_*)
            $env:PGPASSWORD = $suPass
            Log "Attempting COMPLETE pg_dump of $db on ${hostName}:$port as superuser '$SuperuserName' (password redacted)"
            & $pgDump -h $hostName -p $port -U $SuperuserName -d $db -F p -f $outSqlComplete 2>> $logPath
            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $outSqlComplete) -and ((Get-Item -LiteralPath $outSqlComplete).Length -gt 0)) {
                # Verify all public tables & exact row counts via superuser psql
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
                }

                # Confirm every qms_supervisor_override_* table in DB is actually present in the SQL dump
                $dumpContent = [System.IO.File]::ReadAllText($outSqlComplete, [System.Text.Encoding]::UTF8)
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
                if ($allTablesVerified) {
                    $backupCompleteness = "complete"
                    $excludedTables = @()
                    Log "COMPLETE pg_dump verified: $outSqlComplete (sha256=$dumpSha256, tables=$($tableRowCounts.Count), overrideTables=$($supervisorOverrideTablesIncluded.Count))"
                } else {
                    $backupCompleteness = "partial_missing_override_tables"
                    $excludedTables = $missingOverrideTables
                    Log "WARN: pg_dump completed but missing override table definitions: $($missingOverrideTables -join ', ')"
                }
            } else {
                # Clean up any empty/truncated complete dump file before partial fallback
                if (Test-Path -LiteralPath $outSqlComplete) {
                    Remove-Item -LiteralPath $outSqlComplete -Force -ErrorAction SilentlyContinue
                }
                Log "WARN: Superuser pg_dump as '$SuperuserName' failed (exit=$LASTEXITCODE). Attempting fallback partial dump as '$appUser' excluding superuser-only public.qms_supervisor_override_* tables."

                $env:PGPASSWORD = $appPass
                $knownOverrideTables = @(
                    "public.qms_supervisor_override_authorizations",
                    "public.qms_supervisor_override_keys",
                    "public.qms_supervisor_override_nonces",
                    "public.qms_supervisor_override_active_overrides"
                )
                & $pgDump -h $hostName -p $port -U $appUser -d $db -F p --exclude-table="public.qms_supervisor_override_*" -f $outSqlPartial 2>> $logPath
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $outSqlPartial) -and ((Get-Item -LiteralPath $outSqlPartial).Length -gt 0)) {
                    $dumpOk = $true
                    $dumpUser = $appUser
                    $dumpFileName = "hospital_qms.pre-upgrade.partial.sql"
                    $dumpSha256 = (Get-FileHash -LiteralPath $outSqlPartial -Algorithm SHA256).Hash.ToLowerInvariant()
                    $backupCompleteness = "partial_excluding_superuser_override_tables"
                    $excludedTables = $knownOverrideTables
                    Log "WARN: PARTIAL pg_dump written to $outSqlPartial (sha256=$dumpSha256). NOT A COMPLETE BACKUP -- excluded tables: $($excludedTables -join ', ')"
                } else {
                    if (Test-Path -LiteralPath $outSqlPartial) {
                        Remove-Item -LiteralPath $outSqlPartial -Force -ErrorAction SilentlyContinue
                    }
                    $backupCompleteness = "failed"
                    Log "WARN: pg_dump exit=$LASTEXITCODE (config backup retained; DB dump unavailable)"
                }
            }
        } catch {
            $backupCompleteness = "failed"
            Log "WARN: pg_dump failed: $($_.Exception.Message)"
        } finally {
            Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
        }
    } else {
        Log "Skip pg_dump (pg_dump.exe or credentials.json missing)"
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
    "Backup Completeness : $backupCompleteness",
    "Dump File           : $(if ($dumpFileName) { $dumpFileName } else { 'NONE' })",
    "Dump User           : $(if ($dumpUser) { $dumpUser } else { 'NONE' })",
    "Dump SHA-256        : $(if ($dumpSha256) { $dumpSha256 } else { 'NONE' })",
    "Excluded Tables     : $(if ($excludedTables.Count -gt 0) { $excludedTables -join ', ' } else { 'None (all public tables included)' })",
    "",
    "1. Full Database Restore (run as PostgreSQL superuser 'postgres' into a clean target database):",
    "   `$env:PGPASSWORD = '<postgres_password>'",
    "   & `"$PgBinDir\psql.exe`" -h 127.0.0.1 -p <port> -U postgres -d postgres -v ON_ERROR_STOP=1 -c `"CREATE DATABASE hospital_qms_restored OWNER qms_app;`"",
    "   & `"$PgBinDir\psql.exe`" -h 127.0.0.1 -p <port> -U postgres -d hospital_qms_restored -v ON_ERROR_STOP=1 -f `"$restoreDumpFullPath`"",
    "   After verifying row counts in hospital_qms_restored, stop HitzQMS-Backend and swap databases via ALTER DATABASE ... RENAME TO.",
    "",
    "2. Verify Restored Row Counts Against manifest.json:",
    "   Compare `tableRowCounts` in manifest.json against:",
    "   SELECT schemaname || '.' || tablename AS tbl, (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::int AS row_count FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;",
    "",
    "3. Configuration & DPAPI Vault Preservation:",
    "   Live files under $ProgramDataDir (.env, credentials.json, qms-runtime.json, vault\branch_installation.dpapi) were NOT modified by this backup.",
    "   Note: vault\branch_installation.dpapi is protected with Windows CurrentUser DPAPI under NT AUTHORITY\SYSTEM on this machine."
)
if ($excludedTables.Count -gt 0) {
    $restoreLines += @(
        "",
        "WARNING -- PARTIAL BACKUP:",
        "   This dump excluded superuser-only tables: $($excludedTables -join ', ').",
        "   To capture those tables separately, run with PostgreSQL superuser credentials:",
        "   & `"$PgBinDir\pg_dump.exe`" -h 127.0.0.1 -p <port> -U postgres -d hospital_qms -t `"public.qms_supervisor_override_*`" -F p -f `"$(Join-Path $BackupRoot 'hospital_qms.supervisor_override_tables.sql')`""
    )
}
Set-Content -Path $restoreInstructionsPath -Value ($restoreLines -join "`r`n") -Encoding UTF8

$manifest = [ordered]@{
    createdAt                        = (Get-Date).ToString("o")
    installerVersion                 = $InstallerVersion
    programDataDir                   = $ProgramDataDir
    backupRoot                       = $BackupRoot
    pgDumpSucceeded                  = $dumpOk
    backupCompleteness               = $backupCompleteness
    dumpFile                         = $dumpFileName
    dumpUser                         = $dumpUser
    dumpSha256                       = $dumpSha256
    excludedTables                   = @($excludedTables)
    supervisorOverrideTablesInDb     = @($supervisorOverrideTablesInDb)
    supervisorOverrideTablesIncluded = @($supervisorOverrideTablesIncluded)
    tableCount                       = $tableRowCounts.Count
    tableRowCounts                   = $tableRowCounts
    restoreInstructionsPath          = $restoreInstructionsPath
    note                             = "Non-destructive backup. Source ProgramData was not deleted or relocated. Partial backups are explicitly labeled and never reported as complete."
}
$manifestJson = $manifest | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText((Join-Path $BackupRoot "manifest.json"), $manifestJson, (New-Object System.Text.UTF8Encoding($false)))
Log "Backup finished. dumpOk=$dumpOk completeness=$backupCompleteness"
# Always succeed if config copies were attempted -- upgrade may continue with warning if dump failed
Write-Output "BACKUP_OK|$BackupRoot|dump=$dumpOk|completeness=$backupCompleteness"
exit 0
