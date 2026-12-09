# ==============================================================================
# HitzQMS Universal -- PostgreSQL Uninstallation Script
# Stops and unregisters the PostgreSQL service cleanly while preserving data.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$PgBinDir = "",
    [string]$ServiceName = "HitzQMS-PostgreSQL",
    [string]$DataDir = "C:\ProgramData\HitzQMS\pgdata",
    [string]$CredentialsPath = "C:\ProgramData\HitzQMS\credentials.json",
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
        "C:\Program Files\HitzQMS\resources\pgsql\bin",
        "C:\Program Files\Hospital-QMS\resources\pgsql\bin"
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

# 1. Stop Service cleanly and wait for process handles to close before unregistering
# (Prevents Windows SCM DELETE_PENDING / START_TYPE=DISABLED race on upgrades)
$service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($service) {
    if ($service.Status -ne "Stopped") {
        Write-Host "Stopping service '$ServiceName'..."
        try {
            Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
        } catch {}
        for ($i = 1; $i -le 20; $i++) {
            $svcCheck = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
            if (-not $svcCheck -or $svcCheck.Status -eq "Stopped") { break }
            Start-Sleep -Seconds 1
        }
    }

    # Ensure any postgres.exe specifically bound to $DataDir has exited before unregister
    if ($DataDir) {
        try {
            $normData = ([System.IO.Path]::GetFullPath($DataDir)).TrimEnd('\').ToLowerInvariant()
            for ($w = 1; $w -le 10; $w++) {
                $alive = @(Get-CimInstance Win32_Process -Filter "Name like '%postgres%'" -ErrorAction SilentlyContinue | Where-Object {
                    $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Replace('/', '\').Contains($normData)
                })
                if ($alive.Count -eq 0) { break }
                if ($w -eq 5 -and $PgBinDir -and (Test-Path (Join-Path $PgBinDir "pg_ctl.exe"))) {
                    & "$PgBinDir\pg_ctl.exe" stop -D "$DataDir" -m fast 2>&1 | Out-Null
                }
                Start-Sleep -Seconds 1
            }
        } catch {}
    }

    # 2. Unregister Windows Service
    Write-Host "Unregistering service '$ServiceName'..."
    if ($PgBinDir -and (Test-Path (Join-Path $PgBinDir "pg_ctl.exe"))) {
        & "$PgBinDir\pg_ctl.exe" unregister -N $ServiceName 2>&1 | Out-Null
    }
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        & sc.exe delete $ServiceName 2>&1 | Out-Null
    }
    for ($j = 1; $j -le 10; $j++) {
        if (-not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Seconds 1
    }
}

# 3. Handle Data Directory and Credentials (ALWAYS preserved by default)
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
    Write-Host "   (Operational records, tickets, credentials, and settings remain safe across upgrades/uninstalls)"
}

Write-Host "PostgreSQL service removal completed."
exit 0
