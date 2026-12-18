# ==============================================================================
# HitzQMS Universal -- Automated Backend Service Uninstallation
# Stops and removes the unattended backend task and firewall rules.
# Preserves all database files, credentials, vaults, and runtime data.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$TaskName = "HitzQMS-Backend",
    [string]$RuntimeConfigPath = "C:\ProgramData\HitzQMS\qms-runtime.json",
    # Fresh Isolated Environment id. Set: only this instance's firewall rules are removed.
    [string]$InstanceId = ""
)

$ErrorActionPreference = "Continue"

Write-Host "================================================================="
Write-Host "HitzQMS -- Stopping and removing the backend service task and rules"
Write-Host "================================================================="

# 1. Stop task if running
try {
    & schtasks.exe /end /tn "$TaskName" 2>&1 | Out-Null
    Write-Host "Stopped '$TaskName' task."
} catch {}

# 2. Delete task
try {
    & schtasks.exe /delete /tn "$TaskName" /f 2>&1 | Out-Null
    Write-Host "Deleted '$TaskName' task."
} catch {
    try {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false 2>&1 | Out-Null
    } catch {}
}

# 3. Stop lingering wrapper/backend processes strictly belonging to this installation
try {
    $progDir = Split-Path -Parent $RuntimeConfigPath
    if (-not $progDir) { $progDir = "C:\ProgramData\HitzQMS" }
    $progNorm = ([System.IO.Path]::GetFullPath($progDir)).TrimEnd('\').ToLowerInvariant().Replace('/', '\')
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $cmd = if ($_.CommandLine) { $_.CommandLine.ToLowerInvariant().Replace('/', '\') } else { '' }
        $isWrap = ($cmd -match 'start-backend-service\.bat') -or ($cmd -match 'backend\\server\.js')
        $isWrap -and ($cmd.Contains($progNorm + '\') -or $cmd -match '\\hitzqms\\')
    }
    foreach ($p in @($procs)) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
} catch {}

# 4. Remove Windows Firewall rules specifically for HitzQMS Universal
try {
    $qmsPort = 5200
    if (Test-Path $RuntimeConfigPath) {
        try {
            $rt = Get-Content $RuntimeConfigPath -Raw | ConvertFrom-Json
            if ($rt -and $rt.serverPort) { $qmsPort = [int]$rt.serverPort }
        } catch {}
    }
    if ($InstanceId -and $InstanceId -cmatch '^iso-[0-9]{8}-[0-9a-f]{6,12}$') {
        # Isolated instance rules ("HitzQMS-Isolated <id> ...") never match the default prefixes.
        Remove-NetFirewallRule -DisplayName "HitzQMS-Isolated $InstanceId Backend*" -ErrorAction SilentlyContinue | Out-Null
        Remove-NetFirewallRule -DisplayName "HitzQMS-Isolated $InstanceId LAN Discovery*" -ErrorAction SilentlyContinue | Out-Null
    } else {
        Remove-NetFirewallRule -DisplayName "HitzQMS Backend*" -ErrorAction SilentlyContinue | Out-Null
        Remove-NetFirewallRule -DisplayName "HitzQMS LAN Discovery*" -ErrorAction SilentlyContinue | Out-Null
    }
    Write-Host "Removed HitzQMS backend Windows Firewall rules (port $qmsPort)."
} catch {}

Write-Host "Backend service task and firewall unregistration completed."
exit 0
