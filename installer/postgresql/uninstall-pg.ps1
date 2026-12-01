# ==============================================================================
# Hospital QMS -- PostgreSQL Uninstallation Script
# ==============================================================================
[CmdletBinding()]
param(
    [string]$PgBinDir = "",
    [string]$ServiceName = "HospitalQMS-IBCC-Lahore-PostgreSQL",
    [string]$DataDir = "C:\ProgramData\HospitalQMS-IBCC-Lahore\pgdata",
    [string]$CredentialsPath = "C:\ProgramData\HospitalQMS-IBCC-Lahore\credentials.json",
    [switch]$PurgeData = $false
)

$ErrorActionPreference = "Continue"

$scriptDir = $PSScriptRoot
if (-not $scriptDir) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}

# Auto-discover PgBinDir if not provided
if (-not $PgBinDir -or -not (Test-Path (Join-Path $PgBinDir "pg_ctl.exe"))) {
    $candidateDirs = @(
        (Join-Path $scriptDir "..\..\pgsql\bin"),
        (Join-Path $scriptDir "..\pgsql\bin"),
        (Join-Path $scriptDir "pgsql\bin"),
        "C:\Program Files\Hospital Queue Management System\resources\pgsql\bin",
        "C:\Program Files\HospitalQMS\pgsql\bin",
        "C:\Program Files\PostgreSQL\15\bin"
    )
    foreach ($dir in $candidateDirs) {
        if ($dir -and (Test-Path (Join-Path $dir "pg_ctl.exe"))) {
            $PgBinDir = (Resolve-Path $dir).Path
            break
        }
    }
}

Write-Host "================================================================="
Write-Host "HitzQMS -- Stopping and unregistering the PostgreSQL service"
Write-Host "================================================================="

# 1. Stop Service if running
$service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($service) {
    if ($service.Status -eq "Running") {
        Write-Host "Stopping service '$ServiceName'..."
        Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }

    # 2. Unregister Windows Service
    Write-Host "Unregistering service '$ServiceName'..."
    if ($PgBinDir -and (Test-Path (Join-Path $PgBinDir "pg_ctl.exe"))) {
        & "$PgBinDir\pg_ctl.exe" unregister -N $ServiceName
    } else {
        & sc.exe delete $ServiceName
    }
}

# 3. Handle Data Directory and Credentials
if ($PurgeData) {
    Write-Warning "PURGE DATA OPTION SELECTED: Removing data directory $DataDir and credentials..."
    if (Test-Path $DataDir) {
        Remove-Item -Recurse -Force $DataDir -ErrorAction SilentlyContinue
        Write-Host "Data directory purged."
    }
    if (Test-Path $CredentialsPath) {
        Remove-Item -Force $CredentialsPath -ErrorAction SilentlyContinue
        Write-Host "Credentials file purged."
    }
} else {
    Write-Host "Data directory PRESERVED at: $DataDir"
    Write-Host "Credentials PRESERVED at: $CredentialsPath"
    Write-Host "   (Hospital operational records and database credentials remain safe across updates)"
}

Write-Host "PostgreSQL service removal completed."
exit 0
