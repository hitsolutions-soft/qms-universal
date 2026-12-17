#Requires -Version 5.1
<#
.SYNOPSIS
  Isolated Windows Staging VM Verification Script for HitzQMS Universal & HitzQMS-Updater.
  Read-only diagnostic verification — never modifies PostgreSQL data, outbox, or DPAPI vaults.

.PARAMETER Phase
  fresh | upgrade | post-reboot | post-update
#>
[CmdletBinding()]
param(
    [ValidateSet("fresh", "upgrade", "post-reboot", "post-update")]
    [string]$Phase = "fresh",
    [string]$InstallDir = "C:\Program Files\HitzQMS",
    [string]$ProgramDataDir = "C:\ProgramData\HitzQMS",
    [string]$ExpectedVersion = "",
    [int]$BackendPort = 5200
)

$ErrorActionPreference = "Continue"
$script:Failures = New-Object System.Collections.Generic.List[string]

function Assert-Check([string]$Name, [bool]$Condition, [string]$Detail = "") {
    if ($Condition) {
        Write-Host "[PASS] $Name$(if ($Detail) { " -- $Detail" })" -ForegroundColor Green
    } else {
        Write-Host "[FAIL] $Name$(if ($Detail) { " -- $Detail" })" -ForegroundColor Red
        $script:Failures.Add("${Name}: ${Detail}")
    }
}

Write-Host "================================================================="
Write-Host "HitzQMS Universal Staging Verification -- Phase: $Phase"
Write-Host "================================================================="

# 1. Bundled updater extraResources
$updaterExe = Join-Path $InstallDir "resources\updater\HitzQMS.Updater.Service.exe"
$updaterInstallPs = Join-Path $InstallDir "resources\installer\updater\install-updater-service.ps1"
$updaterTemplate = Join-Path $InstallDir "resources\updater\config\updater-config.production.template.json"
Assert-Check "Updater self-contained binary bundled" (Test-Path -LiteralPath $updaterExe) $updaterExe
Assert-Check "Updater provisioning script bundled" (Test-Path -LiteralPath $updaterInstallPs) $updaterInstallPs
Assert-Check "Updater production config template bundled" (Test-Path -LiteralPath $updaterTemplate) $updaterTemplate

# 2. Windows Services: HitzQMS-PostgreSQL & HitzQMS-Updater (NT AUTHORITY\SYSTEM)
$pgSvc = Get-Service -Name "HitzQMS-PostgreSQL" -ErrorAction SilentlyContinue
Assert-Check "HitzQMS-PostgreSQL service running" ($null -ne $pgSvc -and $pgSvc.Status -eq "Running") ($(if ($pgSvc) { $pgSvc.Status } else { "MISSING" }))

$updSvc = Get-Service -Name "HitzQMS-Updater" -ErrorAction SilentlyContinue
Assert-Check "HitzQMS-Updater service running" ($null -ne $updSvc -and $updSvc.Status -eq "Running") ($(if ($updSvc) { $updSvc.Status } else { "MISSING" }))

$updCim = Get-CimInstance Win32_Service -Filter "Name='HitzQMS-Updater'" -ErrorAction SilentlyContinue
Assert-Check "HitzQMS-Updater runs under NT AUTHORITY\SYSTEM" ($null -ne $updCim -and ($updCim.StartName -match "LocalSystem|NT AUTHORITY\\SYSTEM")) ($(if ($updCim) { $updCim.StartName } else { "MISSING" }))

# 3. Protected updater directory & DPAPI isolation
$updaterRoot = Join-Path $ProgramDataDir "updater"
$updaterVault = Join-Path $updaterRoot "vault\updater_credential.dpapi"
$branchVault = Join-Path $ProgramDataDir "vault\branch_installation.dpapi"
Assert-Check "Protected updater directory exists" (Test-Path -LiteralPath $updaterRoot) $updaterRoot

if (Test-Path -LiteralPath $updaterVault) {
    # Verify non-SYSTEM interactive caller cannot decrypt SYSTEM CurrentUser DPAPI file.
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($currentSid -ne "S-1-5-18") {
        $decryptBlocked = $false
        try {
            Add-Type -AssemblyName System.Security
            $cipher = [IO.File]::ReadAllBytes($updaterVault)
            $entropy = [Text.Encoding]::UTF8.GetBytes("hitzqms-universal-updater-credential-v1")
            [void][Security.Cryptography.ProtectedData]::Unprotect($cipher, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        } catch {
            $decryptBlocked = $true
        }
        Assert-Check "DPAPI CurrentUser blocks non-SYSTEM decryption of updater vault" $decryptBlocked "CurrentSID=$currentSid"
    }
}

# 4. Backend & PostgreSQL HTTP health check
$runtimeJsonPath = Join-Path $ProgramDataDir "qms-runtime.json"
if (Test-Path -LiteralPath $runtimeJsonPath) {
    try {
        $rt = Get-Content -Raw $runtimeJsonPath | ConvertFrom-Json
        if ($rt.serverPort) { $BackendPort = [int]$rt.serverPort }
    } catch {}
}

$healthUrl = "http://127.0.0.1:$BackendPort/api/health"
$healthResp = $null
try {
    $healthResp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 5 -ErrorAction Stop
} catch {}

Assert-Check "Backend /api/health returns healthy + PostgreSQL connected" ($null -ne $healthResp -and $healthResp.db.connected -eq $true) ($(if ($healthResp) { "version=$($healthResp.version) dbConnected=$($healthResp.db.connected)" } else { "UNREACHABLE" }))

# 5. Phase-specific checks (upgrade / post-update verified backup + audit log + recovery state)
if ($Phase -in @("upgrade", "post-update")) {
    $backupRoot = Join-Path $ProgramDataDir "upgrade-backups"
    $latestManifest = $null
    if (Test-Path -LiteralPath $backupRoot) {
        $latestManifest = Get-ChildItem -Path $backupRoot -Filter "manifest.json" -Recurse -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
    }
    $backupComplete = $false
    $backupDetail = "No backup manifest found"
    if ($latestManifest) {
        try {
            $bm = Get-Content -Raw $latestManifest.FullName | ConvertFrom-Json
            $dumpOk = ($bm.pgDumpSucceeded -eq $true) -and ($bm.backupCompleteness -eq "complete") -and (@($bm.excludedTables).Count -eq 0)
            $dumpPath = if ($bm.dumpFile) { Join-Path $latestManifest.DirectoryName $bm.dumpFile } else { "" }
            $hashOk = $false
            if ($dumpPath -and (Test-Path -LiteralPath $dumpPath) -and $bm.dumpSha256) {
                $actual = (Get-FileHash -LiteralPath $dumpPath -Algorithm SHA256).Hash.ToLowerInvariant()
                $hashOk = ($actual -eq ([string]$bm.dumpSha256).ToLowerInvariant())
            }
            $backupComplete = $dumpOk -and $hashOk
            $backupDetail = "completeness=$($bm.backupCompleteness) dumpOk=$($bm.pgDumpSucceeded) hashOk=$hashOk"
        } catch {
            $backupDetail = $_.Exception.Message
        }
    }
    Assert-Check "Verified COMPLETE PostgreSQL pre-upgrade backup" $backupComplete $backupDetail
    Assert-Check "Live pgdata/PG_VERSION preserved" (Test-Path -LiteralPath (Join-Path $ProgramDataDir "pgdata\PG_VERSION"))
    if (Test-Path -LiteralPath $branchVault) {
        Assert-Check "Live QMS branch DPAPI vault preserved" ((Get-Item -LiteralPath $branchVault).Length -gt 0) $branchVault
    }
}

if ($Phase -eq "post-update") {
    $auditPath = Join-Path $updaterRoot "logs\update-attempts.jsonl"
    $statePath = Join-Path $updaterRoot "state\updater-state.json"
    Assert-Check "Updater local audit log exists" (Test-Path -LiteralPath $auditPath) $auditPath
    Assert-Check "Updater persisted state exists" (Test-Path -LiteralPath $statePath) $statePath

    if (Test-Path -LiteralPath $statePath) {
        $st = Get-Content -Raw $statePath | ConvertFrom-Json
        Assert-Check "Updater state shows no pending recovery" ($st.RecoveryPending -eq $false -and $st.ConsecutiveFailures -eq 0) "LastOutcome=$($st.LastOutcome) LastInstalled=$($st.LastInstalledVersion)"
        if ($ExpectedVersion) {
            Assert-Check "Updater installed expected version $ExpectedVersion" ($st.LastInstalledVersion -eq $ExpectedVersion) "actual=$($st.LastInstalledVersion)"
            Assert-Check "Backend /api/health reports expected version $ExpectedVersion" ($null -ne $healthResp -and $healthResp.version -eq $ExpectedVersion) "actual=$($healthResp.version)"
        }
    }
}

Write-Host "================================================================="
if ($script:Failures.Count -gt 0) {
    Write-Host "STAGING VERIFICATION FAILED ($($script:Failures.Count) checks failed)" -ForegroundColor Red
    exit 1
}
Write-Host "STAGING VERIFICATION PASSED (0 failures)" -ForegroundColor Green
exit 0
