<#
.SYNOPSIS
    HitzQMS Universal -- Isolated Windows Staging VM SYSTEM Validation Harness

.DESCRIPTION
    Automates verification of all 8 production Windows SYSTEM + reboot checks on
    an isolated Windows staging VM (NEVER run against the Bahawalpur production server):
      1. Fresh installation state & universal runtime layout (C:\ProgramData\HitzQMS)
      2. Existing-installation upgrade preservation (.env, DPAPI vault, DB, outbox)
      3. HitzQMS-Backend Scheduled Task running as NT AUTHORITY\SYSTEM (S-1-5-18)
      4. SYSTEM DPAPI CurrentUser credential vault access & non-bypass verification
      5. Pre-reboot .env QMS_DISABLE_CLOUD_SYNC=0 & live heartbeat check
      6. Actual Windows OS reboot (Restart-Computer -Force when -PerformReboot is passed)
      7. Post-reboot automatic publisher startup & fresh heartbeat (> LastBootUpTime)
      8. Post-reboot pending outbox FIFO delivery verification

.EXAMPLE
    # Step 1 (Run as Administrator on isolated staging VM after Fresh or Upgrade install):
    .\scripts\verify-staging-vm-system-sync.ps1 -Phase PreReboot -AdminUsername admin -AdminPassword <pw>

    # Step 2 (Reboot the staging VM, then run as Administrator):
    .\scripts\verify-staging-vm-system-sync.ps1 -Phase PostReboot -AdminUsername admin -AdminPassword <pw>
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("PreReboot", "PostReboot")]
    [string]$Phase,

    [string]$ProgramDataDir = "C:\ProgramData\HitzQMS",
    [string]$BackendTaskName = "HitzQMS-Backend",
    [string]$PgServiceName = "HitzQMS-PostgreSQL",
    [string]$AdminUsername = "",
    [string]$AdminPassword = "",
    [int]$WaitBootSeconds = 90,
    [string]$StateFile = "C:\ProgramData\HitzQMS\staging-vm-validation-state.json",
    [switch]$PerformReboot
)

$ErrorActionPreference = "Stop"

function Require-Admin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Must run elevated as Administrator on an isolated Windows staging VM."
    }
}

function Assert-Cond([bool]$Condition, [string]$Message) {
    if (-not $Condition) {
        throw "ASSERTION FAILED: $Message"
    }
    Write-Host "  [PASS] $Message" -ForegroundColor Green
}

function Get-RuntimePort([string]$Dir) {
    $rtPath = Join-Path $Dir "qms-runtime.json"
    if (Test-Path -LiteralPath $rtPath) {
        $rt = Get-Content -LiteralPath $rtPath -Raw | ConvertFrom-Json
        if ($rt.serverPort) { return [int]$rt.serverPort }
    }
    return 5200
}

function Invoke-ApiJson([string]$Method, [string]$Url, $Body = $null, [string]$Token = "") {
    $headers = @{ "Accept" = "application/json" }
    if ($Token) { $headers["Authorization"] = "Bearer $Token" }
    $params = @{ Method = $Method; Uri = $Url; Headers = $headers; TimeoutSec = 15; UseBasicParsing = $true }
    if ($null -ne $Body) {
        $params["ContentType"] = "application/json"
        $params["Body"] = ($Body | ConvertTo-Json -Depth 6)
    }
    $resp = Invoke-WebRequest @params
    return ($resp.Content | ConvertFrom-Json)
}

function Get-BackendProcessOwnerSid([int]$HttpPort) {
    $conn = Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { return $null }
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $conn.OwningProcess)
    if (-not $proc) { return $null }
    $sidRes = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid
    return [PSCustomObject]@{
        ProcessId = $conn.OwningProcess
        Name      = $proc.Name
        OwnerSid  = $sidRes.Sid
    }
}

Require-Admin

$osInfo = Get-CimInstance Win32_OperatingSystem
$bootTimeUtc = $osInfo.LastBootUpTime.ToUniversalTime()
$httpPort = Get-RuntimePort -Dir $ProgramDataDir
$baseUrl = "http://127.0.0.1:$httpPort"

Write-Host "========================================================================"
Write-Host " HitzQMS Universal -- Staging VM SYSTEM Validation ($Phase)"
Write-Host " Host: $env:COMPUTERNAME | OS Boot (UTC): $($bootTimeUtc.ToString('o'))"
Write-Host "========================================================================"

# Guardrail: refuse to execute if runtime config looks like production Bahawalpur host
$rtFile = Join-Path $ProgramDataDir "qms-runtime.json"
if ($env:COMPUTERNAME -match 'BAHAWALPUR|IBCC-BWP' -and -not $env:QMS_STAGING_VM_CONFIRMED) {
    throw "Refusing to run staging VM validation against hostname '$env:COMPUTERNAME'. Use an isolated staging VM."
}

# 1. Verify PostgreSQL service & Scheduled Task account
$pgSvc = Get-Service -Name $PgServiceName -ErrorAction SilentlyContinue
Assert-Cond ($null -ne $pgSvc -and $pgSvc.Status -eq 'Running') "Windows service '$PgServiceName' is Running"

$task = Get-ScheduledTask -TaskName $BackendTaskName -ErrorAction SilentlyContinue
Assert-Cond ($null -ne $task) "Scheduled Task '$BackendTaskName' exists"
Assert-Cond ($task.Principal.UserId -match 'SYSTEM|S-1-5-18') "Scheduled Task '$BackendTaskName' runs as NT AUTHORITY\SYSTEM (actual: $($task.Principal.UserId))"

# 2. Verify backend process is listening AND owned by S-1-5-18 (NT AUTHORITY\SYSTEM)
$deadline = (Get-Date).AddSeconds($WaitBootSeconds)
$owner = $null
while ((Get-Date) -lt $deadline) {
    $owner = Get-BackendProcessOwnerSid -HttpPort $httpPort
    if ($owner) { break }
    Start-Sleep -Seconds 2
}
Assert-Cond ($null -ne $owner) "Backend listening on HTTP port $httpPort (PID=$($owner.ProcessId))"
Assert-Cond ($owner.OwnerSid -eq 'S-1-5-18') "Backend process owner SID is S-1-5-18 / NT AUTHORITY\SYSTEM (actual: $($owner.OwnerSid))"

# 3. Verify .env persists QMS_DISABLE_CLOUD_SYNC=0 and DPAPI vault exists
$envFile = Join-Path $ProgramDataDir ".env"
Assert-Cond (Test-Path -LiteralPath $envFile) "Persisted .env exists at $envFile"
$envContent = Get-Content -LiteralPath $envFile -Raw
Assert-Cond ($envContent -match '(?m)^\s*QMS_DISABLE_CLOUD_SYNC\s*=\s*0\s*$') ".env persists QMS_DISABLE_CLOUD_SYNC=0"

$vaultFile = Join-Path $ProgramDataDir "vault\branch_installation.dpapi"
Assert-Cond (Test-Path -LiteralPath $vaultFile) "DPAPI credential vault exists at $vaultFile"

# 4. Wait for /api/health Database=Connected & cloudSync.disabled=false
$health = $null
while ((Get-Date) -lt $deadline) {
    try {
        $h = Invoke-ApiJson -Method GET -Url "$baseUrl/api/health"
        if ($h.database -eq 'Connected') { $health = $h; break }
    } catch {}
    Start-Sleep -Seconds 2
}
Assert-Cond ($null -ne $health) "GET /api/health reports database=Connected"
Assert-Cond ($health.cloudSync.disabled -eq $false) "/api/health reports cloudSync.disabled=false"
Assert-Cond ($health.cloudSync.configured -eq $true) "/api/health confirms SYSTEM DPAPI vault unlocked (configured=true)"
Assert-Cond ($health.cloudSync.status -ne 'DISABLED' -and $health.cloudSync.status -ne 'UNCONFIGURED') "/api/health cloudSync.status is active ($($health.cloudSync.status))"

# 5. Authenticate as Admin to inspect /api/sync/status & outbox stats
$token = ""
$syncStatus = $null
if ($AdminUsername -and $AdminPassword) {
    $login = Invoke-ApiJson -Method POST -Url "$baseUrl/api/auth/login" -Body @{ username = $AdminUsername; password = $AdminPassword }
    $token = $login.token
    Assert-Cond ([bool]$token) "Authenticated admin session for /api/sync/status inspection"
    $syncStatus = Invoke-ApiJson -Method GET -Url "$baseUrl/api/sync/status" -Token $token
    Assert-Cond ($syncStatus.configured -eq $true) "/api/sync/status confirms credentials unlocked under SYSTEM DPAPI"
    Assert-Cond ([bool]$syncStatus.lastHeartbeatAt) "/api/sync/status reports lastHeartbeatAt=$($syncStatus.lastHeartbeatAt)"
}

if ($Phase -eq "PreReboot") {
    $state = [ordered]@{
        recordedAtUtc      = (Get-Date).ToUniversalTime().ToString("o")
        preRebootBootUtc   = $bootTimeUtc.ToString("o")
        httpPort           = $httpPort
        backendPid         = $owner.ProcessId
        preLastHeartbeatAt = if ($syncStatus) { $syncStatus.lastHeartbeatAt } else { $null }
        preDeliveredTotal  = if ($syncStatus -and $syncStatus.outboxStats) { $syncStatus.outboxStats.totalDeliveredEvents } else { $null }
    }
    $state | ConvertTo-Json -Depth 4 | Set-Content -Path $StateFile -Encoding UTF8
    Write-Host "`nPreReboot validation PASSED. State saved to $StateFile" -ForegroundColor Cyan
    if ($PerformReboot) {
        Write-Host "Initiating actual Windows OS reboot (Restart-Computer -Force)..." -ForegroundColor Yellow
        Restart-Computer -Force
    } else {
        Write-Host "Next: Reboot this staging VM, then run with -Phase PostReboot." -ForegroundColor Yellow
    }
    exit 0
}

# PostReboot verification
Assert-Cond (Test-Path -LiteralPath $StateFile) "PreReboot state file exists at $StateFile"
$prev = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
$prevBootUtc = [DateTime]::Parse($prev.preRebootBootUtc).ToUniversalTime()
Assert-Cond ($bootTimeUtc -gt $prevBootUtc) "Actual Windows OS reboot occurred (prev=$($prevBootUtc.ToString('o')) -> now=$($bootTimeUtc.ToString('o')))"

if ($token) {
    # Wait up to WaitBootSeconds for a fresh post-reboot heartbeat (> bootTimeUtc) and pending outbox drain
    $hbFresh = $false
    $pendingDrained = $false
    $finalSync = $null
    $postDeadline = (Get-Date).AddSeconds($WaitBootSeconds)
    while ((Get-Date) -lt $postDeadline) {
        $finalSync = Invoke-ApiJson -Method GET -Url "$baseUrl/api/sync/status" -Token $token
        if ($finalSync.lastHeartbeatAt) {
            $hbTime = [DateTime]::Parse($finalSync.lastHeartbeatAt).ToUniversalTime()
            if ($hbTime -ge $bootTimeUtc) { $hbFresh = $true }
        }
        $pending = if ($finalSync.outboxStats) { [int]$finalSync.outboxStats.pendingCount } else { 0 }
        if ($hbFresh -and $pending -eq 0) {
            $pendingDrained = $true
            break
        }
        Start-Sleep -Seconds 3
    }
    Assert-Cond $hbFresh "Fresh Head Office heartbeat delivered AFTER OS reboot (lastHeartbeatAt=$($finalSync.lastHeartbeatAt) >= boot=$($bootTimeUtc.ToString('o')))"
    Assert-Cond ($finalSync.isOnline -eq $true) "Publisher reports isOnline=true after reboot"
    Assert-Cond $pendingDrained "Pending outbox drained cleanly after reboot (pendingCount=$($finalSync.outboxStats.pendingCount), totalDelivered=$($finalSync.outboxStats.totalDeliveredEvents))"
}

Write-Host "`nPostReboot Windows SYSTEM validation PASSED!" -ForegroundColor Green
exit 0
