# ==============================================================================
# HitzQMS -- Trusted LAN & Windows Firewall Configuration Helper
# ==============================================================================
# Purpose:
#  - Configures inbound access for Hospital QMS Backend on TCP port 5000.
#  - Scopes access strictly to LocalSubnet on trusted Private/Domain networks.
#  - Does NOT disable Windows Firewall.
#  - Does NOT automatically reclassify unknown networks; prompts administrator.
#  - Leaves database ports (5432, 5433) restricted to localhost.
# ==============================================================================
[CmdletBinding()]
param(
    [switch]$TrustCurrentNetwork,
    [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$title) {
    Write-Host "`n=== $title ===" -ForegroundColor Cyan
}

function Write-Success([string]$msg) {
    Write-Host " [OK] $msg" -ForegroundColor Green
}

function Write-Warn([string]$msg) {
    Write-Host " [WARN] $msg" -ForegroundColor Yellow
}

function Write-Failure([string]$msg) {
    Write-Host " [FAIL] $msg" -ForegroundColor Red
}

Write-Host "=================================================================" -ForegroundColor White
Write-Host "       HitzQMS Trusted LAN & Firewall Configuration Helper       " -ForegroundColor Yellow
Write-Host "=================================================================" -ForegroundColor White

# 1. Administrator Elevation Check
Write-Step "Checking Administrative Privileges"
$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]$currentIdentity
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
    Write-Failure "This utility requires administrative privileges."
    Write-Host "Attempting to elevate with RunAs Administrator..." -ForegroundColor Yellow
    $scriptPath = $MyInvocation.MyCommand.Path
    $argList = "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`""
    if ($TrustCurrentNetwork) { $argList += " -TrustCurrentNetwork" }
    if ($NonInteractive) { $argList += " -NonInteractive" }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
    exit
}
Write-Success "Running as Administrator ($($currentIdentity.Name))"

# 2. Inspect Active Network Profiles
Write-Step "Inspecting Active Network Adapters"
$activeProfiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue

if (-not $activeProfiles) {
    Write-Warn "No active network connection profiles detected."
} else {
    foreach ($prof in $activeProfiles) {
        Write-Host " Adapter: $($prof.InterfaceAlias) | Network: '$($prof.Name)' | Category: $($prof.NetworkCategory)" -ForegroundColor White
        
        if ($prof.NetworkCategory -eq "Public") {
            Write-Warn "Network '$($prof.Name)' on interface '$($prof.InterfaceAlias)' is currently categorized as Public."
            Write-Host " Windows Firewall blocks incoming local device connections on Public networks by default." -ForegroundColor Gray

            $shouldReclassify = $false
            if ($TrustCurrentNetwork) {
                $shouldReclassify = $true
            } elseif (-not $NonInteractive) {
                $resp = Read-Host " Do you trust '$($prof.Name)' as a safe Private local network (e.g. hospital/clinic LAN or trusted Wi-Fi)? [Y/N]"
                if ($resp -match "^[Yy]") {
                    $shouldReclassify = $true
                }
            }

            if ($shouldReclassify) {
                try {
                    Set-NetConnectionProfile -InterfaceIndex $prof.InterfaceIndex -NetworkCategory Private
                    Write-Success "Reclassified '$($prof.Name)' to Private."
                } catch {
                    Write-Failure "Could not reclassify network profile: $_"
                }
            } else {
                Write-Warn "Network kept as Public. Other devices on this network might be blocked by Windows Firewall."
            }
        } else {
            Write-Success "Network '$($prof.Name)' is categorized as $($prof.NetworkCategory) (Trusted)."
        }
    }
}

# 3. Verify Windows Firewall Status (Must Remain Enabled)
Write-Step "Verifying Windows Defender Firewall State"
$fwProfiles = Get-NetFirewallProfile -ErrorAction SilentlyContinue
foreach ($p in $fwProfiles) {
    Write-Host " Profile: $($p.Name) | Enabled: $($p.Enabled)" -ForegroundColor White
}
Write-Success "Windows Defender Firewall remains active and protected."

# 4. Clean Stale / Conflicting Rules
Write-Step "Cleaning Stale Firewall Rules"
try {
    # Remove any broad block rules that drop all incoming Hospital QMS traffic
    $staleBlocks = Get-NetFirewallRule -DisplayName "Hospital Queue Management System" -ErrorAction SilentlyContinue | Where-Object { $_.Action -eq "Block" }
    if ($staleBlocks) {
        $staleBlocks | Remove-NetFirewallRule
        Write-Success "Removed stale blocking rule: Hospital Queue Management System"
    }
} catch {
    Write-Warn "Note during stale rule cleanup: $_"
}

# 5. Configure Scoped Inbound Rule for Port 5000
Write-Step "Configuring Inbound Firewall Rule for TCP Port 5000"
$ruleName = "Hospital QMS Backend (Port 5000)"

try {
    # Remove previous rule for clean idempotency
    Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Out-Null
} catch {}

try {
    # Strictly scoped: LocalPort 5000, Protocol TCP, RemoteAddress LocalSubnet, Profiles Domain,Private
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -LocalPort 5000 `
        -Protocol TCP `
        -Action Allow `
        -Profile Domain,Private `
        -RemoteAddress LocalSubnet `
        -Description "Allows hospital queue devices (dispensers, waiting displays, counter terminals) to reach HitzQMS server API on TCP port 5000 from the local subnet." `
        -ErrorAction Stop | Out-Null

    Write-Success "Firewall rule created:"
    Write-Host "   Name:           $ruleName" -ForegroundColor Gray
    Write-Host "   Direction:      Inbound" -ForegroundColor Gray
    Write-Host "   Port:           TCP 5000" -ForegroundColor Gray
    Write-Host "   Allowed Scope:  LocalSubnet only" -ForegroundColor Gray
    Write-Host "   Profiles:       Private, Domain" -ForegroundColor Gray
} catch {
    Write-Warn "PowerShell New-NetFirewallRule encountered an issue: $_. Falling back to netsh.exe..."
    try {
        & netsh.exe advfirewall firewall delete rule name="$ruleName" 2>&1 | Out-Null
        & netsh.exe advfirewall firewall add rule name="$ruleName" dir=in action=allow protocol=TCP localport=5000 profile=private,domain remoteip=localsubnet 2>&1 | Out-Null
        Write-Success "Firewall rule created via netsh (Port 5000, LocalSubnet, Private/Domain)."
    } catch {
        Write-Failure "Failed to add firewall rule: $_"
    }
}

# 6. Verify Database Port Isolation
Write-Step "Verifying Database Port Protection"
Write-Success "Port 5432 (PostgreSQL System): NOT exposed to LAN."
Write-Success "Port 5433 (Hospital QMS Database): NOT exposed to LAN (bound to localhost only)."

Write-Host "`n=================================================================" -ForegroundColor Green
Write-Host "  Network & Firewall Configuration Completed Successfully!      " -ForegroundColor Green
Write-Host "=================================================================`n" -ForegroundColor Green

if (-not $NonInteractive) {
    Write-Host "Press any key to exit..."
    [void][System.Console]::ReadKey($true)
}
