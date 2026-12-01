# ==============================================================================
# IBCC Peshawar Branch 2 — Windows Firewall rule for QMS HTTP (TCP 5100)
# ==============================================================================
# Purpose:
#  - Allow LAN / Wi-Fi hospital devices to reach the Peshawar Express server.
#  - Scope: inbound TCP 5100, Private (+ Domain) profiles, LocalSubnet only.
#  - Does NOT disable Windows Defender Firewall.
#  - Does NOT open PostgreSQL 5434.
#  - Does NOT modify Branch 1 rules (TCP 5000 / 5433).
#  - Idempotent: safe to re-run.
#
# Usage (elevated PowerShell recommended):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-peshawar-lan-firewall.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-peshawar-lan-firewall.ps1 -TrustCurrentNetwork
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-peshawar-lan-firewall.ps1 -IncludePublicProfile
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-peshawar-lan-firewall.ps1 -NonInteractive
#
# -IncludePublicProfile: adds SEPARATE narrowly scoped Public-profile rules
#   (TCP HTTP + UDP discovery, LocalSubnet only). Does NOT reclassify the
#   network from Public to Private. Requires explicit network-admin permission.
# ==============================================================================
[CmdletBinding()]
param(
    [switch]$TrustCurrentNetwork,
    [switch]$IncludePublicProfile,
    [switch]$NonInteractive,
    [int]$HttpPort = 5100,
    [int]$DiscoveryPort = 41234
)

$ErrorActionPreference = "Stop"
$RuleName = "HitzQMS IBCC Peshawar Backend (Port $HttpPort)"
$DiscoveryRuleName = "HitzQMS IBCC Peshawar LAN Discovery (UDP $DiscoveryPort)"
$PublicHttpRuleName = "HitzQMS IBCC Peshawar Backend Public LAN (Port $HttpPort)"
$PublicDiscoveryRuleName = "HitzQMS IBCC Peshawar LAN Discovery Public (UDP $DiscoveryPort)"
$Branch1HttpPort = 5000
$PeshawarDbPort = 5434
$Branch1DbPort = 5433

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

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]$identity
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

Write-Host "=================================================================" -ForegroundColor White
Write-Host "  IBCC Peshawar — LAN Firewall Setup (TCP $HttpPort + UDP $DiscoveryPort)" -ForegroundColor Yellow
Write-Host "=================================================================" -ForegroundColor White

if ($HttpPort -eq $Branch1HttpPort) {
    Write-Failure "Refusing to manage Branch 1 HTTP port $Branch1HttpPort."
    exit 2
}

Write-Step "Administrator privileges"
if (-not (Test-IsAdministrator)) {
    Write-Warn "Administrator privileges are required to create Windows Firewall rules."
    Write-Host " Attempting elevation (UAC prompt)..." -ForegroundColor Yellow
    $scriptPath = $MyInvocation.MyCommand.Path
    $argList = "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`" -HttpPort $HttpPort -DiscoveryPort $DiscoveryPort"
    if ($TrustCurrentNetwork) { $argList += " -TrustCurrentNetwork" }
    if ($IncludePublicProfile) { $argList += " -IncludePublicProfile" }
    if ($NonInteractive) { $argList += " -NonInteractive" }
    try {
        Start-Process powershell.exe -Verb RunAs -ArgumentList $argList | Out-Null
        exit 0
    } catch {
        Write-Failure "Elevation failed or was cancelled. Re-run this script as Administrator."
        Write-Host " Right-click PowerShell → Run as administrator, then:" -ForegroundColor Gray
        Write-Host "   .\scripts\setup-peshawar-lan-firewall.ps1" -ForegroundColor Gray
        exit 1
    }
}
Write-Success "Running elevated as $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"

Write-Step "Active network profiles"
$activeProfiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
if (-not $activeProfiles) {
    Write-Warn "No active network connection profiles detected."
} else {
    foreach ($prof in @($activeProfiles)) {
        Write-Host " Adapter: $($prof.InterfaceAlias) | Network: '$($prof.Name)' | Category: $($prof.NetworkCategory)" -ForegroundColor White
        if ($prof.NetworkCategory -eq "Public") {
            Write-Warn "Profile is Public — inbound LAN access is often blocked for clients."
            $shouldReclassify = $false
            if ($TrustCurrentNetwork) {
                $shouldReclassify = $true
            } elseif (-not $NonInteractive) {
                $resp = Read-Host " Trust '$($prof.Name)' as Private hospital LAN / Wi-Fi? [Y/N]"
                if ($resp -match '^[Yy]') { $shouldReclassify = $true }
            }
            if ($shouldReclassify) {
                try {
                    Set-NetConnectionProfile -InterfaceIndex $prof.InterfaceIndex -NetworkCategory Private
                    Write-Success "Reclassified '$($prof.Name)' to Private."
                } catch {
                    Write-Failure "Could not reclassify network: $_"
                }
            } else {
                Write-Warn "Left as Public (not auto-changed)."
                if ($IncludePublicProfile) {
                    Write-Warn "Will add narrowly scoped Public-profile LocalSubnet rules (admin-approved switch)."
                } else {
                    Write-Warn "Private/Domain rules alone will NOT match. Re-run with -IncludePublicProfile if network admin permits, or -TrustCurrentNetwork to reclassify."
                }
            }
        } else {
            Write-Success "Network '$($prof.Name)' is $($prof.NetworkCategory)."
        }
    }
}

Write-Step "Windows Defender Firewall state (must remain enabled)"
$fwProfiles = Get-NetFirewallProfile -ErrorAction SilentlyContinue
foreach ($p in @($fwProfiles)) {
    Write-Host " Profile: $($p.Name) | Enabled: $($p.Enabled)" -ForegroundColor White
    if ($p.Enabled -ne $true) {
        Write-Warn "Profile $($p.Name) is disabled. This script will NOT disable or re-enable firewall globally."
    }
}
Write-Success "Firewall left under Windows Defender control (not disabled by this script)."

Write-Step "Idempotent inbound rule for TCP $HttpPort"
$existing = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host " Existing rule found — refreshing to canonical settings..." -ForegroundColor Gray
    try {
        Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Out-Null
    } catch {}
}

try {
    New-NetFirewallRule `
        -DisplayName $RuleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $HttpPort `
        -Profile Domain,Private `
        -RemoteAddress LocalSubnet `
        -Description "IBCC Peshawar Branch 2: allow counters, dispensers, displays, reception on the local subnet to reach Express/Socket.IO on TCP $HttpPort. Does not expose PostgreSQL." `
        -ErrorAction Stop | Out-Null
    Write-Success "Firewall rule ready: $RuleName"
} catch {
    Write-Warn "New-NetFirewallRule failed ($_). Falling back to netsh..."
    try {
        & netsh.exe advfirewall firewall delete rule name="$RuleName" 2>&1 | Out-Null
        & netsh.exe advfirewall firewall add rule name="$RuleName" dir=in action=allow protocol=TCP localport=$HttpPort profile=private,domain remoteip=localsubnet 2>&1 | Out-Null
        Write-Success "Firewall rule created via netsh."
    } catch {
        Write-Failure "Failed to create firewall rule: $_"
        exit 1
    }
}

Write-Host "   Direction:     Inbound" -ForegroundColor Gray
Write-Host "   Protocol:      TCP" -ForegroundColor Gray
Write-Host "   LocalPort:     $HttpPort" -ForegroundColor Gray
Write-Host "   Profiles:      Private, Domain (not Public)" -ForegroundColor Gray
Write-Host "   RemoteAddress: LocalSubnet" -ForegroundColor Gray

Write-Step "Idempotent inbound rule for UDP discovery $DiscoveryPort"
$existingDiscovery = Get-NetFirewallRule -DisplayName $DiscoveryRuleName -ErrorAction SilentlyContinue
if ($existingDiscovery) {
    Write-Host " Existing discovery rule found — refreshing..." -ForegroundColor Gray
    try { Remove-NetFirewallRule -DisplayName $DiscoveryRuleName -ErrorAction SilentlyContinue | Out-Null } catch {}
}
try {
    New-NetFirewallRule `
        -DisplayName $DiscoveryRuleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol UDP `
        -LocalPort $DiscoveryPort `
        -Profile Domain,Private `
        -RemoteAddress LocalSubnet `
        -Description "IBCC Peshawar Branch 2: allow client workstations to discover the Main Server via UDP. Does not expose PostgreSQL or credentials." `
        -ErrorAction Stop | Out-Null
    Write-Success "Discovery firewall rule ready: $DiscoveryRuleName"
} catch {
    Write-Warn "New-NetFirewallRule (UDP) failed ($_). Falling back to netsh..."
    try {
        & netsh.exe advfirewall firewall delete rule name="$DiscoveryRuleName" 2>&1 | Out-Null
        & netsh.exe advfirewall firewall add rule name="$DiscoveryRuleName" dir=in action=allow protocol=UDP localport=$DiscoveryPort profile=private,domain remoteip=localsubnet 2>&1 | Out-Null
        Write-Success "Discovery firewall rule created via netsh."
    } catch {
        Write-Failure "Failed to create UDP discovery firewall rule: $_"
        exit 1
    }
}
Write-Host "   Protocol:      UDP" -ForegroundColor Gray
Write-Host "   LocalPort:     $DiscoveryPort" -ForegroundColor Gray
Write-Host "   Profiles:      Private, Domain (not Public)" -ForegroundColor Gray
Write-Host "   RemoteAddress: LocalSubnet" -ForegroundColor Gray

Write-Step "Optional Public-profile LocalSubnet rules"
if ($IncludePublicProfile) {
    Write-Warn "Creating Public-profile rules ONLY because -IncludePublicProfile was explicitly requested."
    foreach ($pair in @(
        @{ Name = $PublicHttpRuleName; Protocol = 'TCP'; Port = $HttpPort; Desc = "IBCC Peshawar: Public-profile LocalSubnet allow for Express/Socket.IO TCP $HttpPort. Narrow scope; does not open PostgreSQL." },
        @{ Name = $PublicDiscoveryRuleName; Protocol = 'UDP'; Port = $DiscoveryPort; Desc = "IBCC Peshawar: Public-profile LocalSubnet allow for UDP discovery $DiscoveryPort. Narrow scope; no credentials." }
    )) {
        $existingPub = Get-NetFirewallRule -DisplayName $pair.Name -ErrorAction SilentlyContinue
        if ($existingPub) {
            try { Remove-NetFirewallRule -DisplayName $pair.Name -ErrorAction SilentlyContinue | Out-Null } catch {}
        }
        try {
            New-NetFirewallRule `
                -DisplayName $pair.Name `
                -Direction Inbound `
                -Action Allow `
                -Protocol $pair.Protocol `
                -LocalPort $pair.Port `
                -Profile Public `
                -RemoteAddress LocalSubnet `
                -Description $pair.Desc `
                -ErrorAction Stop | Out-Null
            Write-Success "Public rule ready: $($pair.Name)"
        } catch {
            Write-Warn "New-NetFirewallRule (Public $($pair.Protocol)) failed ($_). Falling back to netsh..."
            try {
                & netsh.exe advfirewall firewall delete rule name="$($pair.Name)" 2>&1 | Out-Null
                & netsh.exe advfirewall firewall add rule name="$($pair.Name)" dir=in action=allow protocol=$($pair.Protocol) localport=$($pair.Port) profile=public remoteip=localsubnet 2>&1 | Out-Null
                Write-Success "Public rule created via netsh: $($pair.Name)"
            } catch {
                Write-Failure "Failed to create Public $($pair.Protocol) rule: $_"
                exit 1
            }
        }
        Write-Host "   Profile:       Public only" -ForegroundColor Gray
        Write-Host "   Protocol:      $($pair.Protocol)" -ForegroundColor Gray
        Write-Host "   LocalPort:     $($pair.Port)" -ForegroundColor Gray
        Write-Host "   RemoteAddress: LocalSubnet" -ForegroundColor Gray
    }
} else {
    Write-Host " [INFO] Skipped Public-profile rules (default). Use -IncludePublicProfile when network is Public and admin permits." -ForegroundColor Gray
}

Write-Step "Database ports remain closed to LAN"
Write-Success "PostgreSQL Peshawar port ${PeshawarDbPort}: NOT opened by this script (must stay 127.0.0.1)."
Write-Success "Branch 1 HTTP ${Branch1HttpPort} / DB ${Branch1DbPort}: NOT modified."

Write-Host "`n=================================================================" -ForegroundColor Green
Write-Host "  Peshawar LAN firewall configuration completed.                " -ForegroundColor Green
Write-Host "=================================================================`n" -ForegroundColor Green
Write-Host "Next: run scripts\diagnose-peshawar-lan.ps1 on the main server." -ForegroundColor Gray
Write-Host "Client PCs: automatic discovery (UDP $DiscoveryPort) or http://<SERVER_LAN_IP>:$HttpPort" -ForegroundColor Gray
Write-Host "Do NOT port-forward $HttpPort or $DiscoveryPort to the public internet." -ForegroundColor Yellow

if (-not $NonInteractive) {
    Write-Host "`nPress any key to exit..."
    try { [void][System.Console]::ReadKey($true) } catch {}
}
