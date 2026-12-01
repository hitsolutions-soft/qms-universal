# ==============================================================================
# HitzQMS IBCC Lahore -- Automated Backend Service Uninstallation
# Stops and removes only the Lahore unattended backend task and firewall rules.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$TaskName = "HospitalQMS-IBCC-Lahore-Backend",
    [string]$RuntimeConfigPath = "C:\ProgramData\HospitalQMS-IBCC-Lahore\qms-runtime.json"
)

$ErrorActionPreference = "Continue"

Write-Host "================================================================="
Write-Host "HitzQMS -- Stopping and removing the Lahore backend service task and rules"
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

# 3. Remove Windows Firewall rules specifically for Lahore HTTP port
try {
    $lahorePort = 5200
    if (Test-Path $RuntimeConfigPath) {
        try {
            $rt = Get-Content $RuntimeConfigPath -Raw | ConvertFrom-Json
            if ($rt -and $rt.serverPort) { $lahorePort = [int]$rt.serverPort }
        } catch {}
    }
    Remove-NetFirewallRule -DisplayName "HitzQMS IBCC Lahore Backend*" -ErrorAction SilentlyContinue | Out-Null
    Remove-NetFirewallRule -DisplayName "HitzQMS IBCC Lahore LAN Discovery*" -ErrorAction SilentlyContinue | Out-Null
    Write-Host "Removed HitzQMS Lahore backend Windows Firewall rule for port $lahorePort."
} catch {}

Write-Host "Backend service task and firewall unregistration completed."
exit 0
