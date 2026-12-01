# ==============================================================================
# IBCC Peshawar Branch 2 — LAN / Wi-Fi connectivity diagnostics
# ==============================================================================
# Safe report only: no passwords, Supabase keys, or DB connection strings.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\diagnose-peshawar-lan.ps1
# ==============================================================================
[CmdletBinding()]
param(
    [int]$HttpPort = 5100,
    [int]$DbPort = 5434,
    [int]$Branch1HttpPort = 5000,
    [int]$Branch1DbPort = 5433,
    [int]$DiscoveryPort = 41234
)

$ErrorActionPreference = "Continue"
$RuleName = "HitzQMS IBCC Peshawar Backend (Port $HttpPort)"
$DiscoveryRuleName = "HitzQMS IBCC Peshawar LAN Discovery (UDP $DiscoveryPort)"

function Write-Step([string]$title) {
    Write-Host "`n=== $title ===" -ForegroundColor Cyan
}

function Write-Ok([string]$msg) { Write-Host " [OK] $msg" -ForegroundColor Green }
function Write-WarnMsg([string]$msg) { Write-Host " [WARN] $msg" -ForegroundColor Yellow }
function Write-Fail([string]$msg) { Write-Host " [FAIL] $msg" -ForegroundColor Red }
function Write-Info([string]$msg) { Write-Host " [INFO] $msg" -ForegroundColor Gray }

function Get-PreferredLanIPv4 {
    $candidates = @()
    try {
        $adapters = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object {
                $_.IPAddress -ne '127.0.0.1' -and
                $_.IPAddress -notlike '169.254.*' -and
                $_.PrefixOrigin -ne 'WellKnown'
            }
        foreach ($a in @($adapters)) {
            $if = Get-NetAdapter -InterfaceIndex $a.InterfaceIndex -ErrorAction SilentlyContinue
            if (-not $if -or $if.Status -ne 'Up') { continue }
            $name = [string]$if.Name
            $lower = $name.ToLowerInvariant()
            $score = 0
            if ($lower -match 'ethernet|local area connection') { $score += 90 }
            elseif ($lower -match 'wi-?fi|wireless|wlan') { $score += 80 }
            if ($a.IPAddress -like '192.168.*') { $score += 50 }
            elseif ($a.IPAddress -like '10.*') { $score += 45 }
            elseif ($a.IPAddress -match '^172\.(1[6-9]|2[0-9]|3[0-1])\.') { $score += 40 }
            if ($lower -match 'vethernet|virtual|vmware|vbox|wsl|vpn|tailscale|hyper-v|docker|bluetooth') {
                $score -= 100
            }
            $candidates += [pscustomobject]@{
                Name = $name
                IP = $a.IPAddress
                Status = $if.Status
                Score = $score
            }
        }
    } catch {}
    # Always wrap — a single adapter must not collapse to a non-array object
    # (otherwise .Count/.IP indexing becomes unreliable).
    $sorted = @($candidates | Sort-Object Score -Descending)
    $primary = $null
    if ($sorted.Count -gt 0) { $primary = [string]$sorted[0].IP }
    return @{ All = $sorted; Primary = $primary }
}

function Test-TcpListen([int]$Port) {
    $rows = @()
    try {
        $rows = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
            Where-Object { [int]$_.LocalPort -eq $Port })
    } catch {}
    if ($rows.Count -gt 0) { return $rows }

    # Fallback: netstat is often readable without elevation and avoids empty false-negatives.
    try {
        $lines = & netstat.exe -ano -p tcp 2>$null
        foreach ($line in @($lines)) {
            if ($line -notmatch 'LISTENING') { continue }
            if ($line -notmatch (":$Port\s+")) { continue }
            $parts = ($line -split '\s+') | Where-Object { $_ -ne '' }
            if ($parts.Count -lt 5) { continue }
            $local = $parts[1]
            $pidVal = 0
            [void][int]::TryParse($parts[$parts.Count - 1], [ref]$pidVal)
            $addr = $local
            if ($local -match '^\[?(.*?)\]?:(\d+)$') { $addr = $Matches[1] }
            elseif ($local -match '^(.*):(\d+)$') { $addr = $Matches[1] }
            $rows += [pscustomobject]@{
                LocalAddress = $addr
                LocalPort = $Port
                OwningProcess = $pidVal
                State = 'Listen'
            }
        }
    } catch {}
    return @($rows)
}

function Test-HttpHealth([string]$Url, [int]$TimeoutSec = 4) {
    try {
        $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        $json = $null
        try { $json = $resp.Content | ConvertFrom-Json } catch {}
        return @{
            Ok = ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500)
            StatusCode = [int]$resp.StatusCode
            Json = $json
            Error = $null
        }
    } catch {
        return @{ Ok = $false; StatusCode = 0; Json = $null; Error = $_.Exception.Message }
    }
}

Write-Host "=================================================================" -ForegroundColor White
Write-Host "  IBCC Peshawar — LAN Connectivity Diagnostics                  " -ForegroundColor Yellow
Write-Host "=================================================================" -ForegroundColor White
Write-Host " Time: $(Get-Date -Format o)" -ForegroundColor Gray
Write-Host " Host: $env:COMPUTERNAME" -ForegroundColor Gray
Write-Info "Secrets (passwords / Supabase keys / DB URLs) are intentionally omitted."

# --- Adapters / LAN IP ---
Write-Step "Network adapters & preferred LAN IPv4"
$lan = Get-PreferredLanIPv4
if ($lan.All.Count -eq 0) {
    Write-Fail "No usable LAN IPv4 found (excluding loopback / APIPA / down adapters)."
} else {
    foreach ($c in $lan.All) {
        Write-Host ("  {0,-28} {1,-16} status={2} score={3}" -f $c.Name, $c.IP, $c.Status, $c.Score)
    }
    Write-Ok "Preferred QMS SERVER URL: http://$($lan.Primary):${HttpPort}"
    Write-Ok "LOCAL URL: http://localhost:${HttpPort}"
    Write-Info "Recommend a DHCP reservation for $($lan.Primary) on the hospital router."
}

# --- Network profile ---
Write-Step "Windows network profile"
$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
if (-not $profiles) {
    Write-WarnMsg "No connection profiles returned."
} else {
    foreach ($p in @($profiles)) {
        $color = if ($p.NetworkCategory -eq 'Public') { 'Yellow' } else { 'Green' }
        Write-Host "  $($p.InterfaceAlias): $($p.Name) → $($p.NetworkCategory)" -ForegroundColor $color
        if ($p.NetworkCategory -eq 'Public') {
            Write-WarnMsg "Public profile: Private/Domain firewall rules will NOT match this adapter."
            Write-WarnMsg "Options (admin): setup-peshawar-lan-firewall.ps1 -IncludePublicProfile  OR  -TrustCurrentNetwork (reclassify). Do not disable the firewall."
        }
    }
}

# --- Listening sockets ---
Write-Step "Express / PostgreSQL listening sockets"
$httpListeners = Test-TcpListen -Port $HttpPort
if ($httpListeners.Count -eq 0) {
    Write-Fail "Nothing listening on TCP $HttpPort. Start the server with: npm run dev:peshawar"
} else {
    foreach ($l in $httpListeners) {
        $addr = $l.LocalAddress
        Write-Host "  HTTP $HttpPort listen: $addr (PID $($l.OwningProcess))" -ForegroundColor White
        if ($addr -eq '127.0.0.1' -or $addr -eq '::1') {
            Write-Fail "Loopback-only listener on $HttpPort — LAN clients cannot connect. HOST must be 0.0.0.0."
        } elseif ($addr -eq '0.0.0.0' -or $addr -eq '::' -or ($lan.Primary -and $addr -eq $lan.Primary)) {
            Write-Ok "HTTP listener accepts LAN connections (${addr}:${HttpPort})."
        } else {
            Write-WarnMsg "HTTP listener bound to $addr — verify this matches the client network path."
        }
    }
}

$dbListeners = Test-TcpListen -Port $DbPort
if ($dbListeners.Count -eq 0) {
    Write-WarnMsg "PostgreSQL port $DbPort is not listening (OK if server not started)."
} else {
    foreach ($l in $dbListeners) {
        Write-Host "  PostgreSQL $DbPort listen: $($l.LocalAddress) (PID $($l.OwningProcess))" -ForegroundColor White
        if ($l.LocalAddress -eq '0.0.0.0' -or $l.LocalAddress -eq '::') {
            Write-Fail "PostgreSQL appears bound to all interfaces. It must remain 127.0.0.1 only."
        } elseif ($l.LocalAddress -eq '127.0.0.1' -or $l.LocalAddress -eq '::1') {
            Write-Ok "PostgreSQL correctly loopback-bound ($($l.LocalAddress):$DbPort)."
        } else {
            Write-WarnMsg "Unexpected PostgreSQL bind address $($l.LocalAddress)."
        }
    }
}

# Branch isolation quick check
$b1Http = Test-TcpListen -Port $Branch1HttpPort
$b1Db = Test-TcpListen -Port $Branch1DbPort
Write-Info "Branch 1 port $Branch1HttpPort listening: $($b1Http.Count -gt 0) (left untouched)."
Write-Info "Branch 1 port $Branch1DbPort listening: $($b1Db.Count -gt 0) (left untouched)."

# --- Firewall ---
Write-Step "Firewall rule status"
$rule = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
if (-not $rule) {
    Write-Fail "Missing firewall rule: $RuleName"
    Write-Info "Run (as Administrator): scripts\setup-peshawar-lan-firewall.bat"
} else {
    $enabled = ($rule | Select-Object -First 1).Enabled
    Write-Ok "Rule present: $RuleName (Enabled=$enabled)"
    try {
        $portFilter = $rule | Get-NetFirewallPortFilter
        $addrFilter = $rule | Get-NetFirewallAddressFilter
        $prof = ($rule | Select-Object -First 1).Profile
        Write-Host "  Ports: $($portFilter.LocalPort) / $($portFilter.Protocol)" -ForegroundColor Gray
        Write-Host "  Remote: $($addrFilter.RemoteAddress)" -ForegroundColor Gray
        Write-Host "  Profiles: $prof" -ForegroundColor Gray
        if ("$($portFilter.LocalPort)" -notmatch [regex]::Escape("$HttpPort")) {
            Write-WarnMsg "Rule port does not match expected $HttpPort."
        }
    } catch {
        Write-WarnMsg "Could not read rule filters: $_"
    }
}

$discRule = Get-NetFirewallRule -DisplayName $DiscoveryRuleName -ErrorAction SilentlyContinue
if (-not $discRule) {
    Write-WarnMsg "Missing UDP discovery firewall rule: $DiscoveryRuleName"
    Write-Info "Client auto-discovery may fail until setup-peshawar-lan-firewall.ps1 is re-run as Administrator."
} else {
    Write-Ok "Discovery rule present: $DiscoveryRuleName (Enabled=$(($discRule | Select-Object -First 1).Enabled))"
}

$publicHttpRule = Get-NetFirewallRule -DisplayName "HitzQMS IBCC Peshawar Backend Public LAN (Port $HttpPort)" -ErrorAction SilentlyContinue
$publicDiscRule = Get-NetFirewallRule -DisplayName "HitzQMS IBCC Peshawar LAN Discovery Public (UDP $DiscoveryPort)" -ErrorAction SilentlyContinue
$anyPublicProfile = @($profiles | Where-Object { $_.NetworkCategory -eq 'Public' }).Count -gt 0
if ($anyPublicProfile) {
    if ($publicHttpRule) {
        Write-Ok "Public-profile HTTP rule present (Enabled=$(($publicHttpRule | Select-Object -First 1).Enabled))"
    } else {
        Write-Fail "Active network is Public but Public-profile HTTP LocalSubnet rule is missing."
    }
    if ($publicDiscRule) {
        Write-Ok "Public-profile UDP discovery rule present (Enabled=$(($publicDiscRule | Select-Object -First 1).Enabled))"
    } else {
        Write-WarnMsg "Active network is Public but Public-profile UDP discovery rule is missing."
    }
}

Write-Step "UDP discovery listener (port $DiscoveryPort)"
$udpListeners = @()
try {
    $udpListeners = @(Get-NetUDPEndpoint -LocalPort $DiscoveryPort -ErrorAction SilentlyContinue)
} catch {}
if ($udpListeners.Count -eq 0) {
    Write-Fail "Nothing bound on UDP $DiscoveryPort — Main Server discovery advertiser is NOT running (or older Main Server build without qmsLanDiscovery)."
    Write-Info "Rebuild/update Main Server from source that includes backend/utils/qmsLanDiscovery.js, then restart the Main Server."
} else {
    foreach ($u in $udpListeners) {
        Write-Ok "UDP $DiscoveryPort bound on $($u.LocalAddress) (PID $($u.OwningProcess))"
    }
}

$openDbRule = Get-NetFirewallRule -ErrorAction SilentlyContinue |
    Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } |
    ForEach-Object {
        $pf = $_ | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
        if ($pf -and "$($pf.LocalPort)" -match "(^|;)$DbPort($|;)" -and $pf.Protocol -eq 'TCP') { $_ }
    }
if ($openDbRule) {
    Write-Fail "An inbound Allow rule appears to expose PostgreSQL $DbPort. Remove it — DB must stay local-only."
} else {
    Write-Ok "No inbound Allow firewall rule detected for PostgreSQL $DbPort."
}

# --- Health endpoints ---
Write-Step "Backend health"
$localHealth = Test-HttpHealth "http://127.0.0.1:$HttpPort/api/health"
if ($localHealth.Ok) {
    Write-Ok "Local health HTTP $($localHealth.StatusCode) at http://127.0.0.1:$HttpPort/api/health"
    if ($localHealth.Json) {
        $dbStatus = $localHealth.Json.databaseStatus
        if (-not $dbStatus) { $dbStatus = $localHealth.Json.database }
        $cloudPaused = $localHealth.Json.cloudSyncPaused
        if ($null -eq $cloudPaused -and $localHealth.Json.sync) { $cloudPaused = $localHealth.Json.sync.paused }
        Write-Info "Reported DB status: $dbStatus"
        if ($null -ne $localHealth.Json.port) { Write-Info "Reported HTTP port metadata: $($localHealth.Json.port)" }
    }
} else {
    Write-Fail "Local health check failed: $($localHealth.Error)"
}

if ($lan.Primary) {
    $lanHealth = Test-HttpHealth "http://$($lan.Primary):$HttpPort/api/health"
    if ($lanHealth.Ok) {
        Write-Ok "LAN health HTTP $($lanHealth.StatusCode) at http://$($lan.Primary):$HttpPort/api/health"
    } else {
        Write-Fail "LAN health check failed via $($lan.Primary): $($lanHealth.Error)"
        Write-Info "If local health works but LAN fails: check HOST bind (0.0.0.0), firewall rule, or Public profile."
    }
} else {
    Write-WarnMsg "Skipped LAN health (no preferred IPv4)."
}

# --- Socket.IO engine probe (HTTP long-polling handshake path) ---
Write-Step "Socket.IO availability (engine.io handshake)"
$socketUrls = @(
    "http://127.0.0.1:$HttpPort/socket.io/?EIO=4&transport=polling"
)
if ($lan.Primary) {
    $socketUrls += "http://$($lan.Primary):$HttpPort/socket.io/?EIO=4&transport=polling"
}
foreach ($u in $socketUrls) {
    try {
        $r = Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
        if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500 -and $r.Content) {
            Write-Ok "Socket.IO responds on $u (HTTP $($r.StatusCode))"
        } else {
            Write-WarnMsg "Unexpected Socket.IO response on $u (HTTP $($r.StatusCode))"
        }
    } catch {
        Write-Fail "Socket.IO probe failed on $u : $($_.Exception.Message)"
    }
}

# --- Mixed Ethernet / Wi-Fi path ---
Write-Step "Ethernet + Wi-Fi mixed-path readiness"
$ethUp = @()
$wifiUp = @()
try {
    $adapters = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' }
    foreach ($a in @($adapters)) {
        $ips = @(Get-NetIPAddress -InterfaceIndex $a.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' })
        if ($ips.Count -eq 0) { continue }
        $n = [string]$a.Name
        $lower = $n.ToLowerInvariant()
        $entry = "{0} => {1}" -f $n, (($ips | ForEach-Object { $_.IPAddress }) -join ', ')
        if ($lower -match 'wi-?fi|wireless|wlan') { $wifiUp += $entry }
        elseif ($lower -match 'ethernet|local area connection' -or $lower -match '^eth') { $ethUp += $entry }
    }
} catch {}
if ($ethUp.Count -gt 0) { Write-Ok ("Active Ethernet IPv4: " + ($ethUp -join ' | ')) } else { Write-WarnMsg "No active Ethernet IPv4 detected on this host." }
if ($wifiUp.Count -gt 0) { Write-Ok ("Active Wi-Fi IPv4: " + ($wifiUp -join ' | ')) } else { Write-WarnMsg "No active Wi-Fi IPv4 detected on this host." }
Write-Info "Supported client paths: Eth↔Eth, Wi-Fi↔Wi-Fi, Eth↔Wi-Fi, Wi-Fi↔Eth when they share a routable LAN and firewall allows TCP $HttpPort."
Write-Info "UDP discovery ($DiscoveryPort) only works inside one broadcast domain — not across VLANs/guest Wi-Fi/AP isolation."
Write-Info "Manual Main Server IP/hostname + HTTP port remains supported whenever TCP routing/firewall permits."

# --- External blockers checklist ---
Write-Step "Host firewall vs network-infrastructure blockers"
Write-Host @"
  If local health works but remote clients fail, classify the blocker:
  A) Host Windows Firewall — missing/mismatched profile rule (Public vs Private/Domain), or LocalSubnet mismatch.
  B) Network infrastructure — guest Wi-Fi isolation, AP/client isolation, separate Wi-Fi/Ethernet VLANs,
     router ACLs blocking TCP $HttpPort, or UDP broadcast filtered (discovery only).
  C) Addressing — DHCP lease change without reservation/DNS; stale client saved IP.
  Application code cannot override B/C. Manual IP/hostname still works when TCP is allowed.
"@ -ForegroundColor Gray

Write-Step "External / router blockers (manual onsite checks)"
Write-Host @"
  Code cannot override these. Verify on the hospital router / AP if clients still fail:
  1. Wi-Fi AP/client isolation (sometimes called 'Guest mode' / 'AP isolation') — DISABLE for staff SSID.
  2. Guest Wi-Fi network separation — client PCs must use the same LAN/SSID/VLAN as the server.
  3. VLAN / subnet separation — clients and server must share a routable local subnet OR have routing+firewall allow TCP $HttpPort.
  4. Router firewall blocking client→server TCP $HttpPort on LAN — allow internal traffic.
  5. Server DHCP IP changing — set a DHCP reservation (or static IP) for the QMS server.
  6. Wireless-to-wired client isolation on some enterprise APs — allow intra-LAN.
  7. Do NOT assume all Wi-Fi environments support UDP discovery.
  NEVER enable WAN/public port forwarding for QMS. Keep the system LAN-only.
"@ -ForegroundColor Gray

Write-Host "`n=================================================================" -ForegroundColor Green
Write-Host "  Diagnostics complete. Share this output with onsite IT.         " -ForegroundColor Green
Write-Host "=================================================================`n" -ForegroundColor Green
