# ==============================================================================
# HitzQMS — Pre-upgrade backup (non-destructive)
# Copies runtime/config markers and optionally pg_dump. Never deletes sources.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$ProgramDataDir = "C:\ProgramData\HospitalQMS-IBCC-Lahore",
    [string]$BackupRoot = "",
    [string]$PgBinDir = "",
    [string]$InstallerVersion = "",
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
    "qms-runtime.json",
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

# Snapshot PG_VERSION marker only (never copy full pgdata here — too large; dump is preferred)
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
if (-not $SkipPgDump -and $PgBinDir) {
    $pgDump = Join-Path $PgBinDir "pg_dump.exe"
    $credsPath = Join-Path $ProgramDataDir "credentials.json"
    if ((Test-Path -LiteralPath $pgDump) -and (Test-Path -LiteralPath $credsPath)) {
        try {
            $creds = Get-Content -LiteralPath $credsPath -Raw | ConvertFrom-Json
            $env:PGPASSWORD = [string]$creds.password
            $outSql = Join-Path $BackupRoot "hospital_qms.pre-upgrade.sql"
            $hostName = if ($creds.host) { [string]$creds.host } else { "127.0.0.1" }
            $port = if ($creds.port) { [int]$creds.port } else { 5433 }
            $db = if ($creds.database) { [string]$creds.database } else { "hospital_qms" }
            $user = if ($creds.user) { [string]$creds.user } else { "qms_app" }
            Log "Attempting pg_dump of $db on ${hostName}:$port (password redacted)"
            & $pgDump -h $hostName -p $port -U $user -d $db -F p -f $outSql 2>> $logPath
            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $outSql)) {
                $dumpOk = $true
                Log "pg_dump completed: $outSql"
            } else {
                Log "WARN: pg_dump exit=$LASTEXITCODE (config backup retained; DB dump unavailable)"
            }
        } catch {
            Log "WARN: pg_dump failed: $($_.Exception.Message)"
        } finally {
            Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
        }
    } else {
        Log "Skip pg_dump (pg_dump.exe or credentials.json missing)"
    }
}

$manifest = [ordered]@{
    createdAt = (Get-Date).ToString("o")
    installerVersion = $InstallerVersion
    programDataDir = $ProgramDataDir
    backupRoot = $BackupRoot
    pgDumpSucceeded = $dumpOk
    note = "Non-destructive backup. Source ProgramData was not deleted or relocated."
}
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $BackupRoot "manifest.json") -Encoding UTF8
Log "Backup finished. dumpOk=$dumpOk"
# Always succeed if config copies were attempted — upgrade may continue with warning if dump failed
Write-Output "BACKUP_OK|$BackupRoot|dump=$dumpOk"
exit 0
