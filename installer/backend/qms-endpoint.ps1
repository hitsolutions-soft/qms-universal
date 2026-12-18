# Detect this PC's LAN address and the Hospital QMS PostgreSQL port, then
# start the existing Windows service if it is stopped. Does not create a second
# postgres.exe and does not read or print database passwords.
# Note: Parameter names are uniquely prefixed so dot-sourcing this script from
# install-pg.ps1 or install-backend-service.ps1 never overwrites caller variables.
[CmdletBinding()]
param(
    [int]$QmsEndpointHttpPort = 0,
    [string]$QmsEndpointRuntimePath = 'C:\ProgramData\HitzQMS\qms-runtime.json',
    [string]$QmsEndpointCredentialsPath = 'C:\ProgramData\HitzQMS\credentials.json',
    [string]$QmsEndpointServiceName = 'HitzQMS-PostgreSQL',
    [string]$QmsEndpointLogPath = 'C:\ProgramData\HitzQMS\backend-service.log',
    [int]$QmsEndpointMaxWaitSeconds = 45
)
$ErrorActionPreference = 'Stop'

function Get-QmsLanIPv4 {
    $virtualNeedles = @(
        'vethernet', 'virtual', 'vmware', 'vbox', 'wsl', 'tailscale', 'zerotier',
        'tap', 'tun', 'vpn', 'hyper-v', 'npcap', 'bluetooth', 'pseudo', 'teredo',
        'isatap', 'docker', 'hamachi', 'radmin', 'openvpn', 'wireguard', 'nordlynx', 'loopback'
    )
    $bestIp = $null
    $bestScore = -9999
    try {
        $cfgs = @(Get-NetIPConfiguration -ErrorAction Stop | Where-Object {
            $_.NetAdapter -and $_.NetAdapter.Status -eq 'Up' -and $_.IPv4Address
        })
    } catch {
        $cfgs = @()
    }

    foreach ($cfg in $cfgs) {
        $alias = [string]$cfg.InterfaceAlias
        $lower = $alias.ToLowerInvariant()
        $isVirtual = $false
        foreach ($needle in $virtualNeedles) {
            if ($lower.Contains($needle)) { $isVirtual = $true; break }
        }
        $mediaScore = 20
        if ($lower -match 'ethernet|local area') { $mediaScore = 90 }
        elseif ($lower -match 'wi-fi|wifi|wireless|wlan') { $mediaScore = 80 }

        foreach ($addr in @($cfg.IPv4Address)) {
            $ip = [string]$addr.IPAddress
            if (-not $ip) { continue }
            if ($ip.StartsWith('127.') -or $ip.StartsWith('169.254.')) { continue }
            $score = $mediaScore
            if ($ip.StartsWith('192.168.')) { $score += 50 }
            elseif ($ip.StartsWith('10.')) { $score += 45 }
            elseif ($ip -match '^172\.(1[6-9]|2[0-9]|3[0-1])\.') { $score += 40 }
            else { $score -= 20 }
            if ($isVirtual) { $score -= 100 }
            if ($score -gt $bestScore) {
                $bestScore = $score
                $bestIp = $ip
            }
        }
    }

    if ($bestIp) { return $bestIp }

    try {
        $hostAddrs = [System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName())
        foreach ($a in $hostAddrs) {
            if ($a.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
            $ip = $a.IPAddressToString
            if ($ip -and -not $ip.StartsWith('127.') -and -not $ip.StartsWith('169.254.')) { return $ip }
        }
    } catch {}
    return '127.0.0.1'
}

function Test-QmsTcpOpen {
    param([int]$Port)
    if ($Port -lt 1 -or $Port -gt 65535) { return $false }
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(800, $false)
        if (-not $ok) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        if ($client) { try { $client.Close() } catch {} }
    }
}

function Get-QmsServiceCommandLine {
    param([string]$ServiceName = 'HitzQMS-PostgreSQL')
    try {
        $svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
        if ($svc -and $svc.PathName) { return [string]$svc.PathName }
    } catch {}
    return ''
}

function Get-QmsServiceConfiguredPort {
    param([string]$ServiceName = 'HitzQMS-PostgreSQL')
    $pathName = Get-QmsServiceCommandLine -ServiceName $ServiceName
    if ($pathName -match '-p\s+(\d+)') { return [int]$Matches[1] }
    return 0
}

function Resolve-QmsDatabasePort {
    param(
        [string]$RuntimePath = 'C:\ProgramData\HitzQMS\qms-runtime.json',
        [string]$CredentialsPath = 'C:\ProgramData\HitzQMS\credentials.json',
        [string]$ServiceName = 'HitzQMS-PostgreSQL'
    )
    foreach ($path in @($RuntimePath)) {
        if (-not $path -or -not (Test-Path $path)) { continue }
        try {
            $rt = Get-Content $path -Raw | ConvertFrom-Json
            if ($rt.databasePort) {
                $n = [int]$rt.databasePort
                if ($n -gt 0) { return $n }
            }
        } catch {}
    }
    if ($CredentialsPath -and (Test-Path $CredentialsPath)) {
        try {
            $creds = Get-Content $CredentialsPath -Raw | ConvertFrom-Json
            if ($creds.port) {
                $n = [int]$creds.port
                if ($n -gt 0) { return $n }
            }
        } catch {}
    }
    $fromSvc = Get-QmsServiceConfiguredPort -ServiceName $ServiceName
    # 5435-5445: default installation. 5450-5499: Fresh Isolated Environment instances.
    if (($fromSvc -ge 5435 -and $fromSvc -le 5445) -or ($fromSvc -ge 5450 -and $fromSvc -le 5499)) { return $fromSvc }
    return 0
}

function Write-QmsUtf8NoBom {
    param([string]$Path, [string]$Content)
    $utf8 = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($Path, $Content, $utf8)
}

function Test-QmsListenerOwnsDataDir {
    param(
        [int]$Port,
        [string]$DataDir
    )
    if ($Port -lt 1 -or -not $DataDir) { return $false }
    $norm = ''
    try { $norm = ([System.IO.Path]::GetFullPath($DataDir)).TrimEnd('\').ToLowerInvariant() } catch { return $false }
    $pidFromFile = 0
    $portFromFile = 0
    $pidFile = Join-Path $DataDir 'postmaster.pid'
    if (Test-Path -LiteralPath $pidFile) {
        try {
            $pidLines = @(Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue)
            if ($pidLines.Count -ge 1) { [void][int]::TryParse(([string]$pidLines[0]).Trim(), [ref]$pidFromFile) }
            if ($pidLines.Count -ge 4) { [void][int]::TryParse(([string]$pidLines[3]).Trim(), [ref]$portFromFile) }
        } catch {}
    }

    $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    foreach ($listener in $listeners) {
        $ownerPid = [int]$listener.OwningProcess
        if ($pidFromFile -gt 0 -and $ownerPid -eq $pidFromFile) {
            if ($portFromFile -le 0 -or $portFromFile -eq $Port) {
                return $true
            }
        }
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerPid" -ErrorAction SilentlyContinue
        if (-not $proc) { continue }
        if ($pidFromFile -gt 0 -and [int]$proc.ParentProcessId -eq $pidFromFile) {
            if ($portFromFile -le 0 -or $portFromFile -eq $Port) {
                return $true
            }
        }
        if (-not $proc.CommandLine) { continue }
        $cmd = $proc.CommandLine.ToLowerInvariant().Replace('/', '\')
        if ($cmd.Contains($norm)) { return $true }
    }
    return $false
}

function Update-QmsAdvertisedEndpoint {
    param(
        [string]$RuntimePath = 'C:\ProgramData\HitzQMS\qms-runtime.json',
        [int]$DatabasePort,
        [int]$HttpPort = 0,
        [string]$LanIp
    )
    if (-not $RuntimePath -or -not (Test-Path $RuntimePath)) { return }
    if (-not $LanIp) { $LanIp = Get-QmsLanIPv4 }
    $rt = Get-Content $RuntimePath -Raw | ConvertFrom-Json
    $map = [ordered]@{}
    foreach ($prop in $rt.PSObject.Properties) { $map[$prop.Name] = $prop.Value }
    if ($HttpPort -le 0 -or $HttpPort -eq 5000 -or $HttpPort -eq 5100) {
        $fromRuntime = 0
        if ($map.Contains('serverPort') -and $map['serverPort']) { $fromRuntime = [int]$map['serverPort'] }
        # 5200-5215: default installation. 5220-5299: Fresh Isolated Environment instances.
        if (($fromRuntime -ge 5200 -and $fromRuntime -le 5215) -or ($fromRuntime -ge 5220 -and $fromRuntime -le 5299)) { $HttpPort = $fromRuntime }
        else { $HttpPort = 5200 }
    }
    $map['databasePort'] = [int]$DatabasePort
    $map['serverPort'] = [int]$HttpPort
    $map['serverIP'] = $LanIp
    $map['lanUrl'] = "http://${LanIp}:$HttpPort"
    if (-not $map.Contains('serverHost') -or -not $map['serverHost']) {
        $map['serverHost'] = '127.0.0.1'
    }
    # Keep persisted URL and port as one canonical endpoint contract.
    $map['serverUrl'] = "http://127.0.0.1:$HttpPort"
    $map['updatedAt'] = (Get-Date).ToString('o')
    $json = $map | ConvertTo-Json -Depth 6
    # Write in place so the installer-granted file ACL is preserved.
    Write-QmsUtf8NoBom -Path $RuntimePath -Content $json
}

function Start-QmsPostgresServiceIfStopped {
    param([string]$ServiceName = 'HitzQMS-PostgreSQL')
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if (-not $svc) { return $false }
    try {
        $cim = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
        if ($cim -and $cim.StartMode -ne 'Auto') {
            & sc.exe config $ServiceName start= auto 2>&1 | Out-Null
            & sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/60000 2>&1 | Out-Null
            & sc.exe failureflag $ServiceName 1 2>&1 | Out-Null
        }
    } catch {}
    if ($svc.Status -eq 'Running') { return $true }
    try {
        Start-Service -Name $ServiceName -ErrorAction Stop
        return $true
    } catch {
        & net.exe start $ServiceName 2>&1 | Out-Null
        $again = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        return ($again -and $again.Status -eq 'Running')
    }
}

function Find-QmsClusterPort {
    param(
        [int]$PreferredPort,
        [string]$ServiceName = 'HitzQMS-PostgreSQL',
        [string]$DataDir = 'C:\ProgramData\HitzQMS\pgdata'
    )
    # An open port is not enough. Only this installation's data directory counts.
    if ($PreferredPort -gt 0 -and (Test-QmsListenerOwnsDataDir -Port $PreferredPort -DataDir $DataDir)) {
        return $PreferredPort
    }
    $svcPort = Get-QmsServiceConfiguredPort -ServiceName $ServiceName
    if ($svcPort -gt 0 -and (Test-QmsListenerOwnsDataDir -Port $svcPort -DataDir $DataDir)) {
        return $svcPort
    }
    foreach ($candidate in 5435..5445) {
        if (Test-QmsListenerOwnsDataDir -Port $candidate -DataDir $DataDir) { return $candidate }
    }
    return 0
}

function Invoke-QmsPostgresReady {
    param(
        [int]$HttpPort = 0,
        [string]$RuntimePath = 'C:\ProgramData\HitzQMS\qms-runtime.json',
        [string]$CredentialsPath = 'C:\ProgramData\HitzQMS\credentials.json',
        [string]$ServiceName = 'HitzQMS-PostgreSQL',
        [string]$LogPath = 'C:\ProgramData\HitzQMS\backend-service.log',
        [int]$MaxWaitSeconds = 45
    )
    if ($MaxWaitSeconds -lt 1) { $MaxWaitSeconds = 1 }
    if ($MaxWaitSeconds -gt 90) { $MaxWaitSeconds = 90 }
    $preferred = Resolve-QmsDatabasePort -RuntimePath $RuntimePath -CredentialsPath $CredentialsPath -ServiceName $ServiceName
    $started = Start-QmsPostgresServiceIfStopped -ServiceName $ServiceName
    $listeningPort = 0
    $dataDir = 'C:\ProgramData\HitzQMS\pgdata'
    if ($RuntimePath) {
        $runtimeParent = Split-Path -Parent $RuntimePath
        if ($runtimeParent) { $dataDir = Join-Path $runtimeParent 'pgdata' }
    }
    for ($i = 1; $i -le $MaxWaitSeconds; $i++) {
        $listeningPort = Find-QmsClusterPort -PreferredPort $preferred -ServiceName $ServiceName -DataDir $dataDir
        if ($listeningPort -gt 0) { break }
        if ($i -eq 10 -or $i -eq 25) {
            Start-QmsPostgresServiceIfStopped -ServiceName $ServiceName | Out-Null
        }
        Start-Sleep -Seconds 1
    }
    $lan = Get-QmsLanIPv4
    if ($listeningPort -gt 0) {
        try {
            Update-QmsAdvertisedEndpoint -RuntimePath $RuntimePath -DatabasePort $listeningPort -HttpPort $HttpPort -LanIp $lan
        } catch {}
        $line = "[{0}] PostgreSQL ready on 127.0.0.1:{1}. Advertised server {2}." -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $listeningPort, $lan
        try { Add-Content -Path $LogPath -Value $line -ErrorAction SilentlyContinue } catch {}
        return @{ Listening = $true; Port = $listeningPort; LanIp = $lan; ServiceStarted = [bool]$started }
    }
    $line = "[{0}] PostgreSQL not accepting connections (configured port {1}, waited {2}s)." -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $preferred, $MaxWaitSeconds
    try { Add-Content -Path $LogPath -Value $line -ErrorAction SilentlyContinue } catch {}
    return @{ Listening = $false; Port = $preferred; LanIp = $lan; ServiceStarted = [bool]$started }
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        $ready = Invoke-QmsPostgresReady `
            -HttpPort $QmsEndpointHttpPort `
            -RuntimePath $QmsEndpointRuntimePath `
            -CredentialsPath $QmsEndpointCredentialsPath `
            -ServiceName $QmsEndpointServiceName `
            -LogPath $QmsEndpointLogPath `
            -MaxWaitSeconds $QmsEndpointMaxWaitSeconds
        if (-not $ready.Listening) { exit 1 }
        exit 0
    } catch {
        Write-Error $_
        exit 1
    }
}
