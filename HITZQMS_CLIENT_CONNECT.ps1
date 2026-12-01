# Configure this PC as a HitzQMS Client workstation (no local PostgreSQL).
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$global:HitzLog = New-Object System.Collections.Generic.List[string]
function L([string]$m) {
    [void]$global:HitzLog.Add(('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $m))
    Write-Host $m
}

function Save-ClientLog([int]$code) {
    $text = $global:HitzLog -join [Environment]::NewLine
    foreach ($p in @(
        (Join-Path $env:USERPROFILE 'Desktop\HitzQMS_Client_Connect_Log.txt'),
        (Join-Path $env:USERPROFILE 'Downloads\HitzQMS_Client_Connect_Log.txt')
    )) {
        try { Set-Content -LiteralPath $p -Value $text -Encoding UTF8 } catch {}
    }
    return $code
}

function Test-Loopback([string]$h) {
    if ([string]::IsNullOrWhiteSpace($h)) { return $true }
    $x = $h.Trim().ToLowerInvariant()
    return ($x -eq 'localhost' -or $x -eq '127.0.0.1' -or $x -eq '::1' -or $x -eq '0.0.0.0')
}

function Test-Health([string]$baseUrl) {
    try {
        $url = $baseUrl.TrimEnd('/') + '/api/health'
        $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 8
        if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
            return @{ Ok = $true; Body = [string]$resp.Content; Error = $null }
        }
        return @{ Ok = $false; Body = $null; Error = ('HTTP ' + $resp.StatusCode) }
    } catch {
        return @{ Ok = $false; Body = $null; Error = $_.Exception.Message }
    }
}

function Write-Json([string]$path, $obj) {
    $dir = Split-Path -Parent $path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $json = $obj | ConvertTo-Json -Depth 8
    Set-Content -LiteralPath $path -Value $json -Encoding UTF8
}

L '=== HitzQMS Client Connect ==='
L ('Computer: ' + $env:COMPUTERNAME + '  User: ' + $env:USERNAME)
L 'This PC has NO local PostgreSQL (no credentials.json / no pgdata).'
L 'It must connect to the Main Server over the LAN.'
L ''

$pd = 'C:\ProgramData\HospitalQMS'
if (-not (Test-Path -LiteralPath $pd)) {
    New-Item -ItemType Directory -Force -Path $pd | Out-Null
}

# Mark machine as client
$modeFile = Join-Path $pd 'installation-mode.txt'
Set-Content -LiteralPath $modeFile -Value 'client' -Encoding ASCII -NoNewline
L 'Wrote installation-mode.txt = client'

Write-Host ''
Write-Host 'Enter the Main Server LAN IP (example: 192.168.1.10)'
Write-Host 'Do NOT use 127.0.0.1 or localhost on a client PC.'
$serverHost = Read-Host 'Main Server IP'
if ([string]::IsNullOrWhiteSpace($serverHost)) {
    L '[FAIL] No IP entered.'
    exit (Save-ClientLog 2)
}
$serverHost = $serverHost.Trim()
if (Test-Loopback $serverHost) {
    L '[FAIL] Refusing loopback. Enter the Main Server LAN IP.'
    exit (Save-ClientLog 3)
}

$portStr = Read-Host 'Main Server HTTP port [default 5000]'
$serverPort = 5000
if (-not [string]::IsNullOrWhiteSpace($portStr)) {
    if (-not [int]::TryParse($portStr.Trim(), [ref]$serverPort) -or $serverPort -lt 1 -or $serverPort -gt 65535) {
        L '[FAIL] Invalid port.'
        exit (Save-ClientLog 4)
    }
}

$baseUrl = 'http://{0}:{1}' -f $serverHost, $serverPort
L ('Testing ' + $baseUrl + '/api/health ...')
$health = Test-Health $baseUrl
if (-not $health.Ok) {
    L ('[FAIL] Main Server not reachable: ' + $health.Error)
    L 'Check: Main Server PC is on, HitzQMS running, same LAN, firewall allows the port.'
    exit (Save-ClientLog 5)
}
L 'Main Server /api/health OK'

# Machine runtime (client)
$runtime = [ordered]@{
    role             = 'client'
    installationMode = 'client'
    serverHost       = $serverHost
    serverPort       = $serverPort
    serverUrl        = $baseUrl
    setupCompleted   = $true
    updatedAt        = (Get-Date).ToUniversalTime().ToString('o')
    note             = 'Configured by HITZQMS_CLIENT_CONNECT on client workstation (no local PostgreSQL).'
}
Write-Json (Join-Path $pd 'qms-runtime.json') $runtime
L 'Wrote C:\ProgramData\HospitalQMS\qms-runtime.json'

# User config paths used by HitzQMS / legacy names
$userCfg = [ordered]@{
    installationMode = 'client'
    deviceRole       = 'dispenser'
    serverHost       = $serverHost
    serverPort       = $serverPort
    serverUrl        = $baseUrl
    setupCompleted   = $true
    updatedAt        = (Get-Date).ToUniversalTime().ToString('o')
}

$cfgPaths = @(
    (Join-Path $env:APPDATA 'HitzQMS\qms-config.json'),
    (Join-Path $env:APPDATA 'hospital-queue-management-system\qms-config.json'),
    (Join-Path $env:APPDATA 'Hospital Queue Management System\qms-config.json')
)
foreach ($cfgPath in $cfgPaths) {
    try {
        if (Test-Path -LiteralPath $cfgPath) {
            $bak = $cfgPath + '.bak_' + (Get-Date -Format 'yyyyMMdd_HHmmss')
            Copy-Item -LiteralPath $cfgPath -Destination $bak -Force
            L ('Backup: ' + $bak)
            try {
                $old = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
                foreach ($prop in @('deviceId', 'deviceToken', 'deviceName', 'printerName', 'counterId', 'departmentId')) {
                    if ($old.PSObject.Properties.Name -contains $prop -and $old.$prop) {
                        $userCfg[$prop] = $old.$prop
                    }
                }
                if ($old.deviceRole -and $old.deviceRole -ne 'server' -and $old.deviceRole -ne 'client') {
                    $userCfg['deviceRole'] = $old.deviceRole
                }
            } catch {}
        }
        Write-Json $cfgPath $userCfg
        L ('Wrote ' + $cfgPath)
    } catch {
        L ('[WARN] Could not write ' + $cfgPath + ' :: ' + $_.Exception.Message)
    }
}

L ''
L 'SUCCESS - this PC is now configured as a Client.'
L ('Main Server: ' + $baseUrl)
L 'Next steps:'
L '  1. Close HitzQMS completely (Task Manager if needed)'
L '  2. Start HitzQMS again'
L '  3. If wizard appears: Search Network OR confirm the Main Server IP, then Test & Save'
L '  4. Do NOT look for local PostgreSQL credentials on this PC'
exit (Save-ClientLog 0)
