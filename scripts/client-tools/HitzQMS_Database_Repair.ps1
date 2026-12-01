#Requires -Version 5.1
<#
.SYNOPSIS
  HitzQMS Universal Database Connection Repair — detect, diagnose, and safely repair.

.DESCRIPTION
  Works on Main Server, Combined Main Server + Local Workstation, and Client PCs.
  Never deletes pgdata, never runs initdb over an existing cluster, never drops data,
  never prints credentials/tokens, and never enables Supabase sync.
#>
[CmdletBinding()]
param(
    [switch]$Menu,
    [ValidateSet(
        'Detect',
        'CheckModeRole',
        'DiagnosePostgres',
        'RepairMainServerDb',
        'CheckRemoteMainServer',
        'VerifyHealth',
        'CheckSocketIo',
        'RepairConfig',
        'DiagnosticReport',
        'AutoRepair',
        'Exit'
    )]
    [string]$Action = 'Exit',
    [switch]$NonInteractive
)

$ErrorActionPreference = 'Continue'
$Script:Root = $PSScriptRoot
$Script:ProductName = 'HitzQMS'
$Script:ExeName = 'Hospital-QMS.exe'
$Script:UninstallGuid = '49d533d3-ae00-5dfe-befb-40bd93b6479b'
$Script:DefaultInstallDir = 'C:\Program Files\Hospital-QMS'
$Script:ProgramDataDir = 'C:\ProgramData\HospitalQMS'
$Script:InstallModeFile = Join-Path $Script:ProgramDataDir 'installation-mode.txt'
$Script:RuntimeJsonFile = Join-Path $Script:ProgramDataDir 'qms-runtime.json'
$Script:CredentialsFile = Join-Path $Script:ProgramDataDir 'credentials.json'
$Script:PgDataDefault = Join-Path $Script:ProgramDataDir 'pgdata'
$Script:PgServiceName = 'HospitalQMS-PostgreSQL'
$Script:BackendTaskName = 'HospitalQMS-Backend'
$Script:UserConfigRel = 'HitzQMS\qms-config.json'
$Script:ValidDeviceRoles = @('server', 'reception', 'counter', 'dispenser', 'waiting', 'department')
$Script:ValidInstallationModes = @('server', 'client')
$Script:WorkstationRoles = @('reception', 'counter', 'dispenser', 'waiting', 'department')

$Script:Ctx = @{
    SelectedInstall = $null
    Profile        = $null
    LastDiagnostics = @{}
    Repairs        = New-Object System.Collections.Generic.List[string]
    Errors         = New-Object System.Collections.Generic.List[string]
}

function Write-Banner {
    Write-Host ''
    Write-Host '================================================================' -ForegroundColor Cyan
    Write-Host '  HITZQMS UNIVERSAL DATABASE REPAIR' -ForegroundColor Yellow
    Write-Host '  Detect · Diagnose · Safe repair · No data destruction' -ForegroundColor Gray
    Write-Host '================================================================' -ForegroundColor Cyan
    Write-Host ''
}
function Write-Ok([string]$m) { Write-Host " [OK]   $m" -ForegroundColor Green }
function Write-Warn([string]$m) { Write-Host " [WARN] $m" -ForegroundColor Yellow }
function Write-Fail([string]$m) {
    Write-Host " [FAIL] $m" -ForegroundColor Red
    [void]$Script:Ctx.Errors.Add($m)
}
function Write-Info([string]$m) { Write-Host " [INFO] $m" -ForegroundColor Gray }
function Write-Repair([string]$m) {
    Write-Host " [FIX]  $m" -ForegroundColor Cyan
    [void]$Script:Ctx.Repairs.Add($m)
}

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-DiagnosticsDir {
    $dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'HitzQMS\Diagnostics'
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    return $dir
}

function Get-BackupDir {
    $dir = Join-Path (Get-DiagnosticsDir) 'Backups'
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    return $dir
}

function Backup-FileSafe([string]$Path, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $name = [IO.Path]::GetFileName($Path)
    $dest = Join-Path (Get-BackupDir) ("{0}.{1}.{2}.bak" -f $Label, $name, $stamp)
    Copy-Item -LiteralPath $Path -Destination $dest -Force
    Write-Repair "Backup created: $dest"
    return $dest
}

function Read-JsonFileSafe([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return $raw | ConvertFrom-Json
    } catch { return $null }
}

function Write-JsonFileUtf8([string]$Path, $Object) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $json = $Object | ConvertTo-Json -Depth 20
    $tmp = "$Path.tmp-repair"
    [System.IO.File]::WriteAllText($tmp, $json + "`n", [System.Text.UTF8Encoding]::new($false))
    Move-Item -Force -LiteralPath $tmp -Destination $Path
}

function Get-UserConfigPath {
    return Join-Path ([Environment]::GetFolderPath('ApplicationData')) $Script:UserConfigRel
}

function Redact-DeviceId([string]$id) {
    if ([string]::IsNullOrWhiteSpace($id)) { return '(none)' }
    $s = $id.Trim()
    if ($s.Length -le 8) { return '****' }
    return ($s.Substring(0, 4) + '...' + $s.Substring($s.Length - 4))
}

function Redact-SecretsFromObject($obj) {
    if ($null -eq $obj) { return $null }
    if ($obj -is [System.Collections.IDictionary]) {
        $copy = @{}
        foreach ($k in $obj.Keys) {
            $lk = [string]$k
            if ($lk -match '(?i)password|token|secret|key|uri|credential|supabase') {
                $copy[$k] = '[REDACTED]'
            } else {
                $copy[$k] = Redact-SecretsFromObject $obj[$k]
            }
        }
        return $copy
    }
    if ($obj -is [pscustomobject]) {
        $copy = [ordered]@{}
        foreach ($p in $obj.PSObject.Properties) {
            $lk = $p.Name
            if ($lk -match '(?i)password|token|secret|key|uri|credential|supabase') {
                $copy[$lk] = '[REDACTED]'
            } elseif ($lk -eq 'deviceId') {
                $copy[$lk] = Redact-DeviceId ([string]$p.Value)
            } else {
                $copy[$lk] = Redact-SecretsFromObject $p.Value
            }
        }
        return [pscustomobject]$copy
    }
    if ($obj -is [System.Collections.IEnumerable] -and $obj -isnot [string]) {
        $arr = @()
        foreach ($item in $obj) { $arr += ,(Redact-SecretsFromObject $item) }
        return $arr
    }
    return $obj
}

function Test-IsLoopbackHost([string]$hostOrUrl) {
    if ([string]::IsNullOrWhiteSpace($hostOrUrl)) { return $false }
    $h = $hostOrUrl.Trim().ToLowerInvariant()
    if ($h -match '^https?://') {
        try { $h = ([Uri]$h).Host.ToLowerInvariant() } catch { }
    }
    $h = $h -replace '^\[|\]$', ''
    return ($h -eq 'localhost' -or $h -eq '127.0.0.1' -or $h -eq '::1' -or $h -eq '0.0.0.0')
}

function Normalize-BaseUrl([string]$serverUrl, [string]$serverHost, $serverPort) {
    if (-not [string]::IsNullOrWhiteSpace($serverUrl)) {
        $u = $serverUrl.Trim().TrimEnd('/')
        try {
            $parsed = [Uri]$u
            if ($parsed.Scheme -match '^https?$') {
                return ('{0}://{1}:{2}' -f $parsed.Scheme, $parsed.Host, $parsed.Port)
            }
        } catch { }
        if ($u -match '^https?://') { return $u.TrimEnd('/') }
    }
    $hostName = if (-not [string]::IsNullOrWhiteSpace($serverHost)) { $serverHost.Trim() } else { '' }
    $port = 0
    if ($null -ne $serverPort -and "$serverPort" -match '^\d+$') {
        [void][int]::TryParse("$serverPort", [ref]$port)
    }
    if ([string]::IsNullOrWhiteSpace($hostName)) { return $null }
    if ($port -le 0) { return "http://${hostName}" }
    return "http://${hostName}:$port"
}

function Test-TcpOpen([string]$HostName, [int]$Port, [int]$TimeoutMs = 800) {
    if ($Port -lt 1 -or $Port -gt 65535) { return $false }
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch { return $false }
    finally { if ($client) { try { $client.Close() } catch { } } }
}

function Invoke-HttpGet([string]$Url, [int]$TimeoutSec = 8) {
    try {
        $resp = Invoke-WebRequest -Uri $Url -Method Get -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        $json = $null
        try { $json = $resp.Content | ConvertFrom-Json } catch { }
        return @{
            Ok = ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500)
            StatusCode = [int]$resp.StatusCode
            Json = $json
            Content = $resp.Content
            Error = $null
        }
    } catch {
        $code = 0
        if ($_.Exception.Response) {
            try { $code = [int]$_.Exception.Response.StatusCode } catch { }
        }
        return @{ Ok = $false; StatusCode = $code; Json = $null; Content = $null; Error = $_.Exception.Message }
    }
}

function Test-ApiHealth([string]$BaseUrl) {
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
        return @{ Api = $null; Database = $null; BaseUrl = $null }
    }
    $base = $BaseUrl.Trim().TrimEnd('/')
    return @{
        Api = (Invoke-HttpGet "$base/api/health")
        Database = (Invoke-HttpGet "$base/api/health/database")
        BaseUrl = $base
    }
}

function Test-SocketIoPolling([string]$BaseUrl) {
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
        return @{ Ok = $false; StatusCode = 0; Error = 'No server URL configured'; Url = $null }
    }
    $base = $BaseUrl.Trim().TrimEnd('/')
    $url = "$base/socket.io/?EIO=4&transport=polling"
    $r = Invoke-HttpGet $url -TimeoutSec 10
    $ok = $r.Ok -and ($r.Content -match '^\d+\{' -or $r.Content -match '"sid"')
    return @{
        Ok = $ok
        StatusCode = $r.StatusCode
        Error = if ($ok) { $null } elseif ($r.Error) { $r.Error } else { 'Unexpected Socket.IO polling response' }
        Url = $url
    }
}

# --- Installation discovery (same sources as workstation repair) ---
function Get-UninstallRegistryPaths {
    @(
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
}

function Test-RegistryInstallMatch($props) {
    if (-not $props) { return $false }
    $display = [string]$props.DisplayName
    $quiet = [string]$props.QuietUninstallString
    $uninst = [string]$props.UninstallString
    $keyName = [string]$props.PSChildName
    if ($keyName -eq $Script:UninstallGuid) { return $true }
    if ($display -match '(?i)hitzqms|hospital\s*queue\s*management') { return $true }
    if ($quiet -match [regex]::Escape($Script:UninstallGuid)) { return $true }
    if ($uninst -match [regex]::Escape($Script:UninstallGuid)) { return $true }
    if ($display -match '(?i)hospital-qms') { return $true }
    return $false
}

function Get-InstallLocationFromUninstallProps($props) {
    $loc = [string]$props.InstallLocation
    if (-not [string]::IsNullOrWhiteSpace($loc)) {
        $loc = $loc.Trim('"').Trim()
        if (Test-Path -LiteralPath $loc) { return $loc }
    }
    $uninst = [string]$props.UninstallString
    if ($uninst -match '"([^"]+\\uninstall[^"]*\.exe)"') {
        $dir = Split-Path -Parent $Matches[1]
        if (Test-Path -LiteralPath $dir) { return $dir }
    }
    return $null
}

function Merge-InstallCandidate([hashtable]$map, [string]$key, [pscustomobject]$candidate) {
    if ([string]::IsNullOrWhiteSpace($key)) { return }
    $norm = $key.Trim().TrimEnd('\').ToLowerInvariant()
    if (-not $map.ContainsKey($norm)) {
        $map[$norm] = @{
            InstallDir = $candidate.InstallDir
            ExePath = $candidate.ExePath
            Sources = @($candidate.Source)
            DisplayName = $candidate.DisplayName
            DisplayVersion = $candidate.DisplayVersion
        }
    } else {
        $map[$norm].Sources += $candidate.Source
        if (-not $map[$norm].DisplayVersion -and $candidate.DisplayVersion) {
            $map[$norm].DisplayVersion = $candidate.DisplayVersion
        }
    }
}

function Find-HitzInstallations {
    $map = @{}
    foreach ($regPath in (Get-UninstallRegistryPaths)) {
        try {
            $items = Get-ItemProperty $regPath -ErrorAction SilentlyContinue |
                Where-Object { Test-RegistryInstallMatch $_ }
            foreach ($props in @($items)) {
                $dir = Get-InstallLocationFromUninstallProps $props
                if (-not $dir) { continue }
                $exe = Join-Path $dir $Script:ExeName
                if (-not (Test-Path -LiteralPath $exe)) { continue }
                Merge-InstallCandidate $map $dir ([pscustomobject]@{
                    Source = "Registry:$($props.PSChildName)"
                    InstallDir = $dir
                    ExePath = $exe
                    DisplayName = [string]$props.DisplayName
                    DisplayVersion = [string]$props.DisplayVersion
                })
            }
        } catch { }
    }
    $defaultExe = Join-Path $Script:DefaultInstallDir $Script:ExeName
    if (Test-Path -LiteralPath $defaultExe) {
        Merge-InstallCandidate $map $Script:DefaultInstallDir ([pscustomobject]@{
            Source = 'DefaultPath'
            InstallDir = $Script:DefaultInstallDir
            ExePath = $defaultExe
            DisplayName = $Script:ProductName
            DisplayVersion = $null
        })
    }
    try {
        foreach ($p in @(Get-Process -Name 'Hospital-QMS' -ErrorAction SilentlyContinue)) {
            if ($p.Path -and (Test-Path -LiteralPath $p.Path)) {
                Merge-InstallCandidate $map (Split-Path -Parent $p.Path) ([pscustomobject]@{
                    Source = "Process:PID $($p.Id)"
                    InstallDir = Split-Path -Parent $p.Path
                    ExePath = $p.Path
                    DisplayName = $Script:ProductName
                    DisplayVersion = $null
                })
            }
        }
    } catch { }

    $list = @()
    foreach ($k in $map.Keys) {
        $e = $map[$k]
        $ver = $e.DisplayVersion
        if (-not $ver -and $e.ExePath) {
            try { $ver = (Get-Item -LiteralPath $e.ExePath).VersionInfo.FileVersion } catch { }
        }
        $list += [pscustomobject]@{
            InstallDir = $e.InstallDir
            ExePath = $e.ExePath
            DisplayName = if ($e.DisplayName) { $e.DisplayName } else { $Script:ProductName }
            Version = $ver
            Sources = ($e.Sources | Select-Object -Unique) -join '; '
            PgBinDir = $(
                $c1 = Join-Path $e.InstallDir 'resources\pgsql\bin'
                $c2 = Join-Path $e.InstallDir 'resources\app\installer\postgresql\pgsql\bin'
                if (Test-Path (Join-Path $c1 'pg_ctl.exe')) { $c1 }
                elseif (Test-Path (Join-Path $c2 'pg_ctl.exe')) { $c2 }
                else { $null }
            )
        }
    }
    return @($list | Sort-Object InstallDir)
}

function Select-InstallIfNeeded {
    if ($Script:Ctx.SelectedInstall) { return $Script:Ctx.SelectedInstall }
    $found = Find-HitzInstallations
    if ($found.Count -eq 0) {
        Write-Warn 'No HitzQMS installation detected.'
        return $null
    }
    if ($found.Count -eq 1 -or $NonInteractive) {
        $Script:Ctx.SelectedInstall = $found[0]
        return $found[0]
    }
    Write-Host 'Multiple installations detected:' -ForegroundColor Yellow
    for ($i = 0; $i -lt $found.Count; $i++) {
        $f = $found[$i]
        Write-Host ("  [{0}] {1}  (v{2})" -f ($i + 1), $f.InstallDir, $(if ($f.Version) { $f.Version } else { '?' }))
    }
    $pick = Read-Host 'Enter number'
    $idx = 0
    if (-not [int]::TryParse(($pick + '').Trim(), [ref]$idx)) { return $null }
    if ($idx -lt 1 -or $idx -gt $found.Count) { return $null }
    $Script:Ctx.SelectedInstall = $found[$idx - 1]
    return $Script:Ctx.SelectedInstall
}

function Get-MachineInstallationMode {
    if (Test-Path -LiteralPath $Script:InstallModeFile) {
        try {
            $txt = (Get-Content -LiteralPath $Script:InstallModeFile -Raw).Trim().ToLowerInvariant()
            if ($Script:ValidInstallationModes -contains $txt) { return $txt }
        } catch { }
    }
    $rt = Read-JsonFileSafe $Script:RuntimeJsonFile
    if ($rt -and $rt.installationMode) {
        $lc = ([string]$rt.installationMode).Trim().ToLowerInvariant()
        if ($Script:ValidInstallationModes -contains $lc) { return $lc }
    }
    return $null
}

function Get-PgServiceCommandLine {
    try {
        $svc = Get-CimInstance Win32_Service -Filter "Name='$($Script:PgServiceName)'" -ErrorAction SilentlyContinue
        if ($svc -and $svc.PathName) { return [string]$svc.PathName }
    } catch { }
    return ''
}

function Get-PortFromServiceCommandLine {
    $pathName = Get-PgServiceCommandLine
    if ($pathName -match '-p\s+(\d+)') { return [int]$Matches[1] }
    return 0
}

function Get-PgDataFromServiceCommandLine {
    $pathName = Get-PgServiceCommandLine
    if ($pathName -match '-D\s+"([^"]+)"') { return $Matches[1] }
    if ($pathName -match '-D\s+(\S+)') { return $Matches[1].Trim('"') }
    return $null
}

function Resolve-ConfiguredDatabasePort {
    $rt = Read-JsonFileSafe $Script:RuntimeJsonFile
    if ($rt -and $rt.databasePort) {
        $n = 0
        if ([int]::TryParse("$($rt.databasePort)", [ref]$n) -and $n -gt 0) { return $n }
    }
    $credsMeta = Read-CredentialsMetaOnly
    if ($credsMeta -and $credsMeta.port -gt 0) { return [int]$credsMeta.port }
    $svcPort = Get-PortFromServiceCommandLine
    if ($svcPort -gt 0) { return $svcPort }
    if (Test-Path -LiteralPath (Join-Path $Script:PgDataDefault 'postgresql.conf')) {
        try {
            $line = Select-String -Path (Join-Path $Script:PgDataDefault 'postgresql.conf') -Pattern '^\s*port\s*=\s*(\d+)' |
                Select-Object -First 1
            if ($line -and $line.Matches[0].Groups[1].Value) {
                return [int]$line.Matches[0].Groups[1].Value
            }
        } catch { }
    }
    return 5433
}

function Read-CredentialsMetaOnly {
    $c = Read-JsonFileSafe $Script:CredentialsFile
    if (-not $c) { return $null }
    $port = 0
    [void][int]::TryParse("$($c.port)", [ref]$port)
    return [pscustomobject]@{
        Host = if ($c.host) { [string]$c.host } else { '127.0.0.1' }
        Port = $port
        Database = if ($c.database) { [string]$c.database } else { 'hospital_qms' }
        User = if ($c.user) { [string]$c.user } else { 'qms_app' }
        ServiceName = [string]$c.serviceName
        Present = $true
        HasPassword = -not [string]::IsNullOrEmpty([string]$c.password)
    }
}

function Get-SecureCredentialPair {
    # Returns host/port/db/user/password in-memory only. Caller must not log password.
    if (-not (Test-Path -LiteralPath $Script:CredentialsFile)) { return $null }
    try {
        $c = Get-Content -LiteralPath $Script:CredentialsFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $port = 0
        [void][int]::TryParse("$($c.port)", [ref]$port)
        return @{
            Host = if ($c.host) { [string]$c.host } else { '127.0.0.1' }
            Port = if ($port -gt 0) { $port } else { (Resolve-ConfiguredDatabasePort) }
            Database = if ($c.database) { [string]$c.database } else { 'hospital_qms' }
            User = if ($c.user) { [string]$c.user } else { 'qms_app' }
            Password = [string]$c.password
        }
    } catch { return $null }
}

function Build-InstallProfile {
    $inst = Select-InstallIfNeeded
    $userCfgPath = Get-UserConfigPath
    $userCfg = Read-JsonFileSafe $userCfgPath
    $runtime = Read-JsonFileSafe $Script:RuntimeJsonFile
    $machineMode = Get-MachineInstallationMode

    $installationMode = $null
    $deviceRole = $null
    if ($userCfg -and $userCfg.installationMode) {
        $installationMode = ([string]$userCfg.installationMode).Trim().ToLowerInvariant()
    }
    if (-not $installationMode -and $machineMode) { $installationMode = $machineMode }
    if (-not $installationMode -and $runtime -and $runtime.installationMode) {
        $installationMode = ([string]$runtime.installationMode).Trim().ToLowerInvariant()
    }

    if ($userCfg -and $userCfg.deviceRole) {
        $deviceRole = ([string]$userCfg.deviceRole).Trim().ToLowerInvariant()
    }
    if (-not $deviceRole -and $runtime) {
        $deviceRole = ([string]$runtime.deviceRole, [string]$runtime.role | Where-Object { $_ } | Select-Object -First 1)
        if ($deviceRole) { $deviceRole = $deviceRole.Trim().ToLowerInvariant() }
    }

    $localWorkstation = $false
    if ($runtime -and $runtime.localWorkstationEnabled) { $localWorkstation = [bool]$runtime.localWorkstationEnabled }
    if ($userCfg -and $userCfg.localWorkstationEnabled) { $localWorkstation = [bool]$userCfg.localWorkstationEnabled }

    $pgService = Get-Service -Name $Script:PgServiceName -ErrorAction SilentlyContinue
    $hasPgData = Test-Path -LiteralPath (Join-Path $Script:PgDataDefault 'PG_VERSION')
    $dbPort = Resolve-ConfiguredDatabasePort
    $pgData = Get-PgDataFromServiceCommandLine
    if (-not $pgData) { $pgData = $Script:PgDataDefault }

    # Classification
    $kind = 'unknown'
    if ($installationMode -eq 'server' -or $machineMode -eq 'server' -or $pgService -or $hasPgData) {
        if ($localWorkstation -or ($deviceRole -and $Script:WorkstationRoles -contains $deviceRole)) {
            $kind = 'combined'
        } else {
            $kind = 'main_server'
        }
    }
    if ($installationMode -eq 'client' -and -not $pgService -and -not $hasPgData) {
        $kind = 'client'
    }
    if ($installationMode -eq 'client' -and ($pgService -or $hasPgData) -and $machineMode -ne 'server') {
        # Client install accidentally sharing a PC that also has server leftovers — treat as client for remote checks
        # but surface a warning; Main Server repair remains available if operator chooses it.
        if ($kind -eq 'unknown') { $kind = 'client' }
    }
    if ($kind -eq 'unknown' -and $installationMode -eq 'client') { $kind = 'client' }
    if ($kind -eq 'unknown' -and ($pgService -or $hasPgData)) { $kind = 'main_server' }

    $serverUrl = if ($userCfg) { [string]$userCfg.serverUrl } else { $null }
    $serverHost = if ($userCfg) { [string]$userCfg.serverHost } else { $null }
    $serverPort = if ($userCfg) { $userCfg.serverPort } else { $null }
    if (-not $serverHost -and $runtime) { $serverHost = [string]$runtime.serverHost }
    if (-not $serverPort -and $runtime) { $serverPort = $runtime.serverPort }
    if ($kind -in @('main_server', 'combined')) {
        $httpPort = 5000
        if ($runtime -and $runtime.serverPort) { [void][int]::TryParse("$($runtime.serverPort)", [ref]$httpPort) }
        elseif ($serverPort) { [void][int]::TryParse("$serverPort", [ref]$httpPort) }
        $baseUrl = "http://127.0.0.1:$httpPort"
    } else {
        $baseUrl = Normalize-BaseUrl $serverUrl $serverHost $serverPort
    }

    $profile = [pscustomobject]@{
        Kind = $kind
        InstallationMode = $installationMode
        MachineMode = $machineMode
        DeviceRole = $deviceRole
        LocalWorkstationEnabled = $localWorkstation
        Install = $inst
        UserConfigPath = $userCfgPath
        UserConfig = $userCfg
        Runtime = $runtime
        DatabasePort = $dbPort
        PgDataDir = $pgData
        PgServicePresent = [bool]$pgService
        PgServiceStatus = if ($pgService) { [string]$pgService.Status } else { 'NotInstalled' }
        HasPgData = $hasPgData
        CredsMeta = (Read-CredentialsMetaOnly)
        BaseUrl = $baseUrl
        ServerUrl = $serverUrl
        ServerHost = $serverHost
        ServerPort = $serverPort
        HttpPort = $(
            $hp = 0
            if ($runtime -and $runtime.serverPort) { [void][int]::TryParse("$($runtime.serverPort)", [ref]$hp) }
            elseif ($serverPort) { [void][int]::TryParse("$serverPort", [ref]$hp) }
            if ($hp -le 0) { 5000 } else { $hp }
        )
    }
    $Script:Ctx.Profile = $profile
    return $profile
}

function Get-Profile {
    if ($Script:Ctx.Profile) { return $Script:Ctx.Profile }
    return Build-InstallProfile
}

function Clear-StalePostmasterPid([string]$PgDataDir) {
    $pidFile = Join-Path $PgDataDir 'postmaster.pid'
    if (-not (Test-Path -LiteralPath $pidFile)) { return $false }
    try {
        $lines = Get-Content -LiteralPath $pidFile -ErrorAction Stop
        $oldPid = 0
        if ($lines -and $lines.Count -gt 0) {
            [void][int]::TryParse(("$($lines[0])").Trim(), [ref]$oldPid)
        }
        if ($oldPid -gt 0 -and -not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction Stop
            Write-Repair "Removed stale postmaster.pid (dead PID $oldPid)"
            return $true
        }
    } catch { }
    return $false
}

function Start-QmsPostgresService {
    $svc = Get-Service -Name $Script:PgServiceName -ErrorAction SilentlyContinue
    if (-not $svc) { return @{ Ok = $false; Error = "Service $($Script:PgServiceName) not registered" } }
    if ($svc.Status -eq 'Running') { return @{ Ok = $true; Error = $null; AlreadyRunning = $true } }
    if (-not (Test-IsAdmin)) {
        return @{ Ok = $false; Error = 'Administrator rights required to start PostgreSQL service' }
    }
    try {
        sc.exe config $Script:PgServiceName start= auto | Out-Null
        sc.exe failure $Script:PgServiceName reset= 86400 actions= restart/5000/restart/10000/restart/60000 | Out-Null
        Start-Service -Name $Script:PgServiceName -ErrorAction Stop
        Write-Repair "Started Windows service $Script:PgServiceName"
        return @{ Ok = $true; Error = $null; AlreadyRunning = $false }
    } catch {
        try {
            & net.exe start $Script:PgServiceName 2>&1 | Out-Null
            $again = Get-Service -Name $Script:PgServiceName -ErrorAction SilentlyContinue
            if ($again -and $again.Status -eq 'Running') {
                Write-Repair "Started Windows service $Script:PgServiceName via net start"
                return @{ Ok = $true; Error = $null; AlreadyRunning = $false }
            }
        } catch { }
        return @{ Ok = $false; Error = $_.Exception.Message }
    }
}

function Wait-ForDatabasePort([int]$Port, [int]$Seconds = 40) {
    for ($i = 1; $i -le $Seconds; $i++) {
        if (Test-TcpOpen '127.0.0.1' $Port 700) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

function Invoke-PsqlSelect1 {
    param([string]$PgBinDir)
    $pair = Get-SecureCredentialPair
    if (-not $pair) {
        return @{ Ok = $false; Error = 'credentials.json missing or unreadable (password never logged)' }
    }
    $psql = $null
    if ($PgBinDir) {
        $cand = Join-Path $PgBinDir 'psql.exe'
        if (Test-Path -LiteralPath $cand) { $psql = $cand }
    }
    if (-not $psql) {
        $fallback = 'C:\Program Files\Hospital-QMS\resources\pgsql\bin\psql.exe'
        if (Test-Path -LiteralPath $fallback) { $psql = $fallback }
    }
    if (-not $psql) {
        return @{ Ok = $false; Error = 'psql.exe not found beside installation' }
    }

    $env:PGPASSWORD = $pair.Password
    try {
        $out = & $psql -h $pair.Host -p $pair.Port -U $pair.User -d $pair.Database -t -A -c 'SELECT 1;' 2>&1
        $code = $LASTEXITCODE
        $text = ($out | Out-String).Trim()
        # Scrub accidental password echoes (defensive)
        if ($pair.Password -and $text.Contains($pair.Password)) {
            $text = $text.Replace($pair.Password, '[REDACTED]')
        }
        if ($code -eq 0 -and $text -match '1') {
            return @{ Ok = $true; Error = $null; Result = '1' }
        }
        $safe = $text
        if ($safe -match '(?i)password') { $safe = 'authentication failed (details redacted)' }
        return @{ Ok = $false; Error = "psql exit=$code detail=$safe" }
    } catch {
        return @{ Ok = $false; Error = $_.Exception.Message }
    } finally {
        Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }
}

function Get-MigrationSummary {
    param([string]$PgBinDir)
    $pair = Get-SecureCredentialPair
    if (-not $pair) { return @{ Ok = $false; Count = 0; Latest = $null; Error = 'no credentials' } }
    $psql = $null
    if ($PgBinDir) {
        $cand = Join-Path $PgBinDir 'psql.exe'
        if (Test-Path -LiteralPath $cand) { $psql = $cand }
    }
    if (-not $psql -and (Test-Path 'C:\Program Files\Hospital-QMS\resources\pgsql\bin\psql.exe')) {
        $psql = 'C:\Program Files\Hospital-QMS\resources\pgsql\bin\psql.exe'
    }
    if (-not $psql) { return @{ Ok = $false; Count = 0; Latest = $null; Error = 'psql missing' } }

    $sql = "SELECT COUNT(*)::text || '|' || COALESCE(MAX(filename),'') FROM schema_migrations;"
    $env:PGPASSWORD = $pair.Password
    try {
        $out = & $psql -h $pair.Host -p $pair.Port -U $pair.User -d $pair.Database -t -A -c $sql 2>&1
        $text = ($out | Out-String).Trim()
        if ($pair.Password -and $text.Contains($pair.Password)) {
            $text = $text.Replace($pair.Password, '[REDACTED]')
        }
        if ($LASTEXITCODE -ne 0) {
            return @{ Ok = $false; Count = 0; Latest = $null; Error = 'schema_migrations query failed' }
        }
        $parts = $text -split '\|'
        $count = 0
        [void][int]::TryParse($parts[0], [ref]$count)
        $latest = if ($parts.Count -gt 1) { $parts[1] } else { $null }
        return @{ Ok = $true; Count = $count; Latest = $latest; Error = $null }
    } catch {
        return @{ Ok = $false; Count = 0; Latest = $null; Error = $_.Exception.Message }
    } finally {
        Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }
}

function Repair-RuntimeDatabasePort([int]$ActualPort) {
    if ($ActualPort -le 0) { return $false }
    if (-not (Test-Path -LiteralPath $Script:RuntimeJsonFile)) { return $false }
    $rt = Read-JsonFileSafe $Script:RuntimeJsonFile
    if (-not $rt) { return $false }
    $current = 0
    [void][int]::TryParse("$($rt.databasePort)", [ref]$current)
    if ($current -eq $ActualPort) { return $false }

    Backup-FileSafe $Script:RuntimeJsonFile 'qms-runtime' | Out-Null
    $map = [ordered]@{}
    foreach ($p in $rt.PSObject.Properties) { $map[$p.Name] = $p.Value }
    $map['databasePort'] = $ActualPort
    $map['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')
    $map['repairedBy'] = 'HitzQMS_Database_Repair'
    Write-JsonFileUtf8 $Script:RuntimeJsonFile ([pscustomobject]$map)
    Write-Repair "Updated qms-runtime.json databasePort $current -> $ActualPort"
    return $true
}

function Try-RestartBackendTask {
    $task = Get-ScheduledTask -TaskName $Script:BackendTaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Info "Scheduled task $Script:BackendTaskName not present — Express may be hosted by the desktop app."
        return $false
    }
    if (-not (Test-IsAdmin)) {
        Write-Warn 'Admin rights required to restart HospitalQMS-Backend task.'
        return $false
    }
    try {
        Stop-ScheduledTask -TaskName $Script:BackendTaskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        Start-ScheduledTask -TaskName $Script:BackendTaskName -ErrorAction Stop
        Write-Repair "Restarted scheduled task $Script:BackendTaskName"
        return $true
    } catch {
        Write-Warn "Could not restart backend task: $($_.Exception.Message)"
        return $false
    }
}

function Assert-ServerCapable {
    $p = Get-Profile
    if ($p.Kind -notin @('main_server', 'combined')) {
        Write-Fail "This PC is classified as '$($p.Kind)'. Local PostgreSQL repair is not applicable."
        Write-Info 'Use option 5 (Check Remote Main Server) or 8 (Repair Detected Configuration) for client PCs.'
        return $false
    }
    return $true
}

function Assert-ClientCapable {
    $p = Get-Profile
    if ($p.Kind -eq 'main_server' -and -not $p.LocalWorkstationEnabled) {
        Write-Warn 'This PC is a Main Server. Remote Main Server checks are for workstation clients.'
        Write-Info 'Use option 4 (Repair Main Server Database Connection) instead.'
        return $false
    }
    return $true
}

# ===================== ACTIONS =====================

function Invoke-ActionDetect {
    Write-Host '--- 1. Automatically Detect QMS Installation ---' -ForegroundColor Cyan
    $p = Build-InstallProfile
    if ($p.Install) {
        Write-Ok "Install path: $($p.Install.InstallDir)"
        Write-Ok "Version: $(if ($p.Install.Version) { $p.Install.Version } else { 'unknown' })"
        Write-Info "Sources: $($p.Install.Sources)"
    } else {
        Write-Warn 'Hospital-QMS.exe not found (ProgramData/runtime may still exist).'
    }
    Write-Info "Classification: $($p.Kind)"
    Write-Info "installationMode: $(if ($p.InstallationMode) { $p.InstallationMode } else { 'unknown' }) (machine: $(if ($p.MachineMode) { $p.MachineMode } else { 'n/a' }))"
    Write-Info "deviceRole: $(if ($p.DeviceRole) { $p.DeviceRole } else { 'unknown' })"
    Write-Info "localWorkstationEnabled: $($p.LocalWorkstationEnabled)"
    Write-Info "Configured DB port: $($p.DatabasePort)"
    Write-Info "PostgreSQL service: $($p.PgServiceStatus)"
    Write-Info "pgdata present: $($p.HasPgData) ($($p.PgDataDir))"
    Write-Info "HTTP base URL (for health): $($p.BaseUrl)"
    if ($p.CredsMeta) {
        Write-Info "credentials.json: present user=$($p.CredsMeta.User) db=$($p.CredsMeta.Database) port=$($p.CredsMeta.Port) password=$($p.CredsMeta.HasPassword)"
    } else {
        Write-Warn 'credentials.json not found'
    }
    $Script:Ctx.LastDiagnostics['Detect'] = @{
        Kind = $p.Kind
        Mode = $p.InstallationMode
        Role = $p.DeviceRole
        DbPort = $p.DatabasePort
        BaseUrl = $p.BaseUrl
    }
}

function Invoke-ActionCheckModeRole {
    Write-Host '--- 2. Check Installation Mode and Device Role ---' -ForegroundColor Cyan
    $p = Get-Profile
    Write-Ok "Kind: $($p.Kind)"
    switch ($p.Kind) {
        'main_server' {
            Write-Info 'Main Server — owns local PostgreSQL; clients connect over LAN.'
            Write-Info 'Relevant repairs: Diagnose PostgreSQL, Repair Main Server DB, Verify Health, Socket.IO'
        }
        'combined' {
            Write-Info 'Combined Main Server + Local Workstation — local PostgreSQL + local device role.'
            Write-Info "Local role: $($p.DeviceRole)"
            Write-Info 'Relevant repairs: same as Main Server (DB is local). Client localhost is OK here.'
        }
        'client' {
            Write-Info 'Client Workstation — must use remote Main Server URL.'
            Write-Info 'Must NOT install/start local PostgreSQL from this tool.'
            Write-Info 'Relevant repairs: Check Remote Main Server, Verify Health, Socket.IO, Repair Config'
        }
        default {
            Write-Warn 'Unable to classify installation confidently. Run Detect and review ProgramData.'
        }
    }
    if ($p.DeviceRole -and $Script:ValidDeviceRoles -notcontains $p.DeviceRole) {
        Write-Warn "Unusual deviceRole value: $($p.DeviceRole)"
    }
}

function Invoke-ActionDiagnosePostgres {
    Write-Host '--- 3. Diagnose PostgreSQL ---' -ForegroundColor Cyan
    $p = Get-Profile
    if ($p.Kind -eq 'client' -and -not $p.HasPgData -and -not $p.PgServicePresent) {
        Write-Ok 'Client PC: no local PostgreSQL expected. Skipping local cluster diagnosis.'
        Write-Info 'Use option 5 to check the remote Main Server database via HTTP API.'
        return
    }

    $svc = Get-Service -Name $Script:PgServiceName -ErrorAction SilentlyContinue
    if ($svc) {
        Write-Info "Service $($Script:PgServiceName): $($svc.Status) (StartType=$($svc.StartType))"
    } else {
        Write-Fail "Service $($Script:PgServiceName) is not registered"
    }

    $port = $p.DatabasePort
    $svcPort = Get-PortFromServiceCommandLine
    if ($svcPort -gt 0 -and $svcPort -ne $port) {
        Write-Warn "Runtime/config port=$port but service command line uses -p $svcPort"
    }
    Write-Info "Target port: $port"

    if ($p.HasPgData) {
        Write-Ok "Cluster PG_VERSION present under $($p.PgDataDir)"
    } else {
        Write-Fail "Cluster missing under $($p.PgDataDir)"
    }

    $listening = Test-TcpOpen '127.0.0.1' $port
    if ($listening) { Write-Ok "127.0.0.1:$port is accepting TCP connections" }
    else { Write-Fail "127.0.0.1:$port refused connections (ECONNREFUSED pattern)" }

    $diag = @{
        Service = if ($svc) { [string]$svc.Status } else { 'Missing' }
        Port = $port
        ServicePort = $svcPort
        Listening = $listening
        HasPgData = $p.HasPgData
    }
    $Script:Ctx.LastDiagnostics['DiagnosePostgres'] = $diag
}

function Invoke-ActionRepairMainServerDb {
    Write-Host '--- 4. Repair Main Server Database Connection ---' -ForegroundColor Cyan
    if (-not (Assert-ServerCapable)) { return }
    $p = Get-Profile
    $port = $p.DatabasePort

    if (-not $p.HasPgData) {
        Write-Fail 'Cannot repair: pgdata cluster is missing. Re-run Main Server installer on a disposable/authorized host.'
        Write-Info 'This tool will never run initdb over a missing/corrupt production path automatically.'
        return
    }

    Clear-StalePostmasterPid $p.PgDataDir | Out-Null

    if (-not $p.PgServicePresent) {
        Write-Fail "Service $Script:PgServiceName is not registered."
        Write-Info 'Unsafe to invent a second database. Re-run official installer Repair / Fresh on authorized media.'
        return
    }

    $start = Start-QmsPostgresService
    if (-not $start.Ok) {
        Write-Fail "Could not start PostgreSQL service: $($start.Error)"
        return
    }
    if ($start.AlreadyRunning) { Write-Ok 'PostgreSQL service already running' }

    Write-Info "Waiting for port $port ..."
    if (-not (Wait-ForDatabasePort $port 45)) {
        $svcPort = Get-PortFromServiceCommandLine
        if ($svcPort -gt 0 -and $svcPort -ne $port -and (Wait-ForDatabasePort $svcPort 5)) {
            Write-Warn "Configured port $port dead, but service listens on $svcPort"
            Repair-RuntimeDatabasePort $svcPort | Out-Null
            $port = $svcPort
        } else {
            Write-Fail "PostgreSQL did not accept connections on $port"
            Write-Info 'Inspect C:\ProgramData\HospitalQMS\postgres-daemon.log (permissions / crash).'
            return
        }
    } else {
        Write-Ok "PostgreSQL listening on $port"
        Repair-RuntimeDatabasePort $port | Out-Null
    }

    $pgBin = if ($p.Install) { $p.Install.PgBinDir } else { $null }
    Write-Info 'Verifying authenticated SELECT 1 (password not printed)...'
    $sel = Invoke-PsqlSelect1 -PgBinDir $pgBin
    if ($sel.Ok) { Write-Ok 'SELECT 1 succeeded' }
    else {
        Write-Fail "SELECT 1 failed: $($sel.Error)"
        Write-Info 'Credentials were not overwritten. Fix authentication via official installer repair if needed.'
    }

    $mig = Get-MigrationSummary -PgBinDir $pgBin
    if ($mig.Ok) {
        Write-Ok "schema_migrations count=$($mig.Count) latest=$($mig.Latest)"
    } else {
        Write-Warn "Migration check: $($mig.Error)"
    }

    # Health may need a moment after DB comes up
    Start-Sleep -Seconds 2
    $health = Test-ApiHealth $p.BaseUrl
    if ($health.Api -and $health.Api.Ok) {
        $dbConnected = $false
        $j = $health.Api.Json
        if ($j) {
            if ($j.db -and $j.db.connected) { $dbConnected = [bool]$j.db.connected }
            elseif ("$($j.databaseStatus)" -match '(?i)connected') { $dbConnected = $true }
            elseif ("$($j.database)" -match '(?i)connected') { $dbConnected = $true }
        }
        if ($dbConnected) {
            Write-Ok '/api/health reports database connected'
        } else {
            Write-Warn '/api/health reachable but database not yet connected — attempting safe backend task restart'
            if (Try-RestartBackendTask) {
                Start-Sleep -Seconds 5
                $health2 = Test-ApiHealth $p.BaseUrl
                $j2 = $health2.Api.Json
                $ok2 = $j2 -and (($j2.db -and $j2.db.connected) -or ("$($j2.databaseStatus)" -match '(?i)connected'))
                if ($ok2) { Write-Ok '/api/health database connected after backend restart' }
                else {
                    Write-Warn 'Database still disconnected in health. Click Retry Connection in the app UI.'
                }
            } else {
                Write-Info 'Click "Retry Connection" in the HitzQMS window after DB is up.'
            }
        }
    } else {
        Write-Warn "Express /api/health not reachable at $($p.BaseUrl)"
        Write-Info 'Start HitzQMS / ensure HospitalQMS-Backend task is running, then Retry Connection.'
    }

    $Script:Ctx.LastDiagnostics['RepairMainServerDb'] = @{
        Port = $port
        Select1 = $sel.Ok
        Migrations = $mig
        HealthOk = [bool]($health.Api -and $health.Api.Ok)
    }
}

function Invoke-ActionCheckRemoteMainServer {
    Write-Host '--- 5. Check Remote Main Server Connection ---' -ForegroundColor Cyan
    $p = Get-Profile
    if ($p.Kind -in @('main_server') -and -not $p.LocalWorkstationEnabled) {
        Write-Info 'Main Server local health uses 127.0.0.1 — redirecting to Verify Health.'
        Invoke-ActionVerifyHealth
        return
    }

    # Never install PostgreSQL on pure clients
    if ($p.Kind -eq 'client') {
        Write-Ok 'Client policy: will not install or start local PostgreSQL.'
    }

    $base = $p.BaseUrl
    if ([string]::IsNullOrWhiteSpace($base)) {
        Write-Fail 'No Main Server URL configured (serverUrl/serverHost/serverPort missing).'
        Write-Info 'Use option 8 to repair client configuration.'
        return
    }

    if ($p.Kind -eq 'client' -and (Test-IsLoopbackHost $base)) {
        Write-Fail "Client is pointed at loopback ($base) — this causes ECONNREFUSED when no local DB/server exists."
        Write-Info 'Use option 8 to set the real Main Server LAN IP and HTTP port.'
        return
    }

    Write-Info "Testing $base ..."
    if (-not (Test-TcpOpen ([Uri]$base).Host ([Uri]$base).Port 1500)) {
        Write-Fail "TCP connect failed to $base"
        return
    }
    Write-Ok "TCP open: $base"

    $health = Test-ApiHealth $base
    if ($health.Api.Ok) {
        Write-Ok "/api/health HTTP $($health.Api.StatusCode)"
        $j = $health.Api.Json
        if ($j) {
            Write-Info "service=$($j.service) version=$($j.version) databaseStatus=$($j.databaseStatus)"
            if ($j.db) {
                Write-Info "db.connected=$($j.db.connected) host=$($j.db.host)"
            }
        }
    } else {
        Write-Fail "/api/health failed: $($health.Api.Error)"
    }
    $Script:Ctx.LastDiagnostics['RemoteMainServer'] = @{
        BaseUrl = $base
        ApiOk = [bool]$health.Api.Ok
        DbEndpointOk = [bool]$health.Database.Ok
    }
}

function Invoke-ActionVerifyHealth {
    Write-Host '--- 6. Verify Database and Express Health ---' -ForegroundColor Cyan
    $p = Get-Profile
    $base = $p.BaseUrl
    if ([string]::IsNullOrWhiteSpace($base)) {
        Write-Fail 'No base URL available.'
        return
    }
    Write-Info "GET $base/api/health"
    $health = Test-ApiHealth $base
    if (-not $health.Api.Ok) {
        Write-Fail "Express not reachable: $($health.Api.Error)"
        return
    }
    Write-Ok "Express reachable (HTTP $($health.Api.StatusCode))"
    $j = $health.Api.Json
    $connected = $false
    if ($j) {
        if ($j.db -and $null -ne $j.db.connected) { $connected = [bool]$j.db.connected }
        elseif ("$($j.databaseStatus)" -match '(?i)connected') { $connected = $true }
        Write-Info "version=$($j.version) environment=$($j.environment) databaseStatus=$($j.databaseStatus)"
        if ($j.db) { Write-Info "db.state=$($j.db.state) port=$($j.db.port) lastError=$(if ($j.db.lastError) { $j.db.lastError } else { 'none' })" }
    }
    if ($connected) { Write-Ok 'Database genuinely connected per /api/health' }
    else { Write-Fail 'Database NOT connected per /api/health' }

    if ($health.Database.Ok) {
        Write-Ok "/api/health/database HTTP $($health.Database.StatusCode)"
    } else {
        Write-Warn "/api/health/database: $($health.Database.Error)"
    }
    $Script:Ctx.LastDiagnostics['VerifyHealth'] = @{
        BaseUrl = $base
        ExpressOk = $true
        DbConnected = $connected
    }
}

function Invoke-ActionCheckSocketIo {
    Write-Host '--- 7. Check Socket.IO ---' -ForegroundColor Cyan
    $p = Get-Profile
    if ([string]::IsNullOrWhiteSpace($p.BaseUrl)) {
        Write-Fail 'No server URL configured.'
        return
    }
    $sock = Test-SocketIoPolling $p.BaseUrl
    if ($sock.Ok) { Write-Ok "Socket.IO polling OK ($($sock.Url))" }
    else { Write-Fail "Socket.IO failed: $($sock.Error)" }
    $Script:Ctx.LastDiagnostics['SocketIo'] = $sock
}

function Invoke-ActionRepairConfig {
    Write-Host '--- 8. Repair Detected Configuration ---' -ForegroundColor Cyan
    $p = Get-Profile

    if ($p.Kind -in @('main_server', 'combined')) {
        Write-Info 'Server/Combined: repairing local runtime DB port mapping (credentials untouched).'
        $port = $p.DatabasePort
        $svcPort = Get-PortFromServiceCommandLine
        $actual = 0
        if (Test-TcpOpen '127.0.0.1' $port) { $actual = $port }
        elseif ($svcPort -gt 0 -and (Test-TcpOpen '127.0.0.1' $svcPort)) { $actual = $svcPort }
        else {
            Write-Warn 'PostgreSQL not listening — run option 4 first.'
            return
        }
        Repair-RuntimeDatabasePort $actual | Out-Null
        if ($actual -eq $port) { Write-Ok "Runtime databasePort already correct ($actual)" }

        # Combined: ensure local loopback serverUrl is coherent
        if ($p.Kind -eq 'combined' -and $p.UserConfig) {
            $cfgPath = $p.UserConfigPath
            Backup-FileSafe $cfgPath 'qms-config' | Out-Null
            $hash = @{}
            foreach ($prop in $p.UserConfig.PSObject.Properties) { $hash[$prop.Name] = $prop.Value }
            $hash['serverHost'] = '127.0.0.1'
            $hash['serverPort'] = $p.HttpPort
            $hash['serverUrl'] = "http://127.0.0.1:$($p.HttpPort)"
            if (-not $hash['installationMode']) { $hash['installationMode'] = 'server' }
            $hash['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')
            Write-JsonFileUtf8 $cfgPath $hash
            Write-Repair "Aligned combined workstation config to http://127.0.0.1:$($p.HttpPort) (deviceRole preserved)"
        }
        return
    }

    # Client: fix bad localhost pointing at non-existent local server
    if (-not (Assert-ClientCapable)) { return }
    $cfgPath = Get-UserConfigPath
    $cfg = Read-JsonFileSafe $cfgPath
    if (-not $cfg) {
        Write-Fail "User config missing: $cfgPath"
        Write-Info 'Launch HitzQMS once or use workstation repair to set Main Server URL.'
        return
    }

    $base = Normalize-BaseUrl ([string]$cfg.serverUrl) ([string]$cfg.serverHost) $cfg.serverPort
    if (-not (Test-IsLoopbackHost $base)) {
        Write-Ok "Client server URL looks non-loopback: $base"
        Write-Info 'No automatic IP rewrite performed (would invent an address).'
        Write-Info 'If unreachable, enter the Main Server LAN IP via technician prompt.'
    }

    if ($NonInteractive) {
        if (Test-IsLoopbackHost $base) {
            Write-Fail 'Non-interactive mode will not invent a Main Server IP. Re-run interactively.'
        }
        return
    }

    if (Test-IsLoopbackHost $base) {
        Write-Warn "Legacy/invalid localhost Main Server URL: $base"
    }

    $newHost = Read-Host 'Enter Main Server LAN IP or hostname (blank to cancel)'
    if ([string]::IsNullOrWhiteSpace($newHost)) {
        Write-Info 'Cancelled — no config change.'
        return
    }
    $newHost = $newHost.Trim()
    if (Test-IsLoopbackHost $newHost) {
        Write-Fail 'Refusing to set loopback on a client PC.'
        return
    }
    $portStr = Read-Host "Enter Main Server HTTP port [default $($p.HttpPort)]"
    $newPort = $p.HttpPort
    if (-not [string]::IsNullOrWhiteSpace($portStr)) {
        if (-not [int]::TryParse($portStr.Trim(), [ref]$newPort) -or $newPort -lt 1) {
            Write-Fail 'Invalid port.'
            return
        }
    }

    Backup-FileSafe $cfgPath 'qms-config' | Out-Null
    $hash = @{}
    foreach ($prop in $cfg.PSObject.Properties) { $hash[$prop.Name] = $prop.Value }
    $hash['serverHost'] = $newHost
    $hash['serverPort'] = $newPort
    $hash['serverUrl'] = "http://${newHost}:$newPort"
    if (-not $hash['installationMode']) { $hash['installationMode'] = 'client' }
    # Preserve deviceId / deviceRole / deviceToken
    $hash['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')
    Write-JsonFileUtf8 $cfgPath $hash
    Write-Repair "Updated client Main Server URL to http://${newHost}:$newPort (identity/role preserved)"
    $Script:Ctx.Profile = $null
}

function Invoke-ActionDiagnosticReport {
    Write-Host '--- 9. Generate Diagnostic Report ---' -ForegroundColor Cyan
    $p = Get-Profile
    $health = Test-ApiHealth $p.BaseUrl
    $sock = Test-SocketIoPolling $p.BaseUrl
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $reportPath = Join-Path (Get-DiagnosticsDir) "HitzQMS-Database-Repair-$stamp.txt"

    $lines = New-Object System.Collections.Generic.List[string]
    [void]$lines.Add('HitzQMS Universal Database Repair — Diagnostic Report')
    [void]$lines.Add("Generated: $(Get-Date -Format 'o')")
    [void]$lines.Add('Tool: HitzQMS_Database_Repair.ps1')
    [void]$lines.Add("Elevated admin: $(Test-IsAdmin)")
    [void]$lines.Add('')
    [void]$lines.Add('=== Classification ===')
    [void]$lines.Add("Kind: $($p.Kind)")
    [void]$lines.Add("installationMode: $($p.InstallationMode)")
    [void]$lines.Add("machineMode: $($p.MachineMode)")
    [void]$lines.Add("deviceRole: $($p.DeviceRole)")
    [void]$lines.Add("localWorkstationEnabled: $($p.LocalWorkstationEnabled)")
    [void]$lines.Add('')
    [void]$lines.Add('=== Installation ===')
    if ($p.Install) {
        [void]$lines.Add("Path: $($p.Install.InstallDir)")
        [void]$lines.Add("Exe: $($p.Install.ExePath)")
        [void]$lines.Add("Version: $($p.Install.Version)")
    } else {
        [void]$lines.Add('Install: not detected')
    }
    [void]$lines.Add('')
    [void]$lines.Add('=== PostgreSQL ===')
    [void]$lines.Add("Service present: $($p.PgServicePresent) status=$($p.PgServiceStatus)")
    [void]$lines.Add("Configured databasePort: $($p.DatabasePort)")
    [void]$lines.Add("Service -p: $(Get-PortFromServiceCommandLine)")
    [void]$lines.Add("pgdata: $($p.PgDataDir) hasCluster=$($p.HasPgData)")
    [void]$lines.Add("Listening on configured port: $(Test-TcpOpen '127.0.0.1' $p.DatabasePort)")
    if ($p.CredsMeta) {
        [void]$lines.Add("credentials meta: user=$($p.CredsMeta.User) db=$($p.CredsMeta.Database) port=$($p.CredsMeta.Port) hasPassword=$($p.CredsMeta.HasPassword)")
    }
    [void]$lines.Add('')
    [void]$lines.Add('=== Endpoint ===')
    [void]$lines.Add("BaseUrl: $($p.BaseUrl)")
    [void]$lines.Add("API ok=$($health.Api.Ok) code=$($health.Api.StatusCode) err=$($health.Api.Error)")
    if ($health.Api.Json) {
        $redHealth = Redact-SecretsFromObject $health.Api.Json | ConvertTo-Json -Compress -Depth 6
        [void]$lines.Add("API json (redacted): $redHealth")
    }
    [void]$lines.Add("Socket.IO ok=$($sock.Ok) code=$($sock.StatusCode) err=$($sock.Error)")
    [void]$lines.Add('')
    [void]$lines.Add('=== Repairs performed (this session) ===')
    if ($Script:Ctx.Repairs.Count -eq 0) { [void]$lines.Add('(none)') }
    else { foreach ($r in $Script:Ctx.Repairs) { [void]$lines.Add("- $r") } }
    [void]$lines.Add('')
    [void]$lines.Add('=== Errors (this session) ===')
    if ($Script:Ctx.Errors.Count -eq 0) { [void]$lines.Add('(none)') }
    else { foreach ($e in $Script:Ctx.Errors) { [void]$lines.Add("- $e") } }
    [void]$lines.Add('')
    [void]$lines.Add('=== Safety ===')
    [void]$lines.Add('pgdata not deleted; initdb not run; credentials not overwritten; Supabase not enabled.')

    [System.IO.File]::WriteAllLines($reportPath, $lines, [System.Text.UTF8Encoding]::new($false))
    Write-Ok "Report: $reportPath"
    $Script:Ctx.LastDiagnostics['ReportPath'] = $reportPath
}

function Invoke-ActionAutoRepair {
    Write-Host '--- Auto Repair (detect → applicable safe repairs) ---' -ForegroundColor Cyan
    Invoke-ActionDetect
    $p = Get-Profile
    Invoke-ActionCheckModeRole
    Invoke-ActionDiagnosePostgres
    if ($p.Kind -in @('main_server', 'combined')) {
        Invoke-ActionRepairMainServerDb
        Invoke-ActionRepairConfig
    } elseif ($p.Kind -eq 'client') {
        Invoke-ActionCheckRemoteMainServer
        if (-not $NonInteractive) {
            Invoke-ActionRepairConfig
        } else {
            Write-Info 'Client auto-repair in non-interactive mode skips IP prompts; use menu option 8 interactively if localhost is wrong.'
        }
    } else {
        Write-Fail 'Unknown installation kind — automatic repair stopped for safety.'
    }
    Invoke-ActionVerifyHealth
    Invoke-ActionCheckSocketIo
    Invoke-ActionDiagnosticReport
}

function Invoke-MainAction([string]$Name) {
    switch ($Name) {
        'Detect' { Invoke-ActionDetect }
        'CheckModeRole' { Invoke-ActionCheckModeRole }
        'DiagnosePostgres' { Invoke-ActionDiagnosePostgres }
        'RepairMainServerDb' { Invoke-ActionRepairMainServerDb }
        'CheckRemoteMainServer' { Invoke-ActionCheckRemoteMainServer }
        'VerifyHealth' { Invoke-ActionVerifyHealth }
        'CheckSocketIo' { Invoke-ActionCheckSocketIo }
        'RepairConfig' { Invoke-ActionRepairConfig }
        'DiagnosticReport' { Invoke-ActionDiagnosticReport }
        'AutoRepair' { Invoke-ActionAutoRepair }
        'Exit' { return }
        default { Write-Fail "Unknown action: $Name" }
    }
}

function Show-InteractiveMenu {
    while ($true) {
        Write-Banner
        $p = $null
        try { $p = Get-Profile } catch { }
        if ($p) {
            Write-Host ("  Detected: {0} | mode={1} | role={2} | dbPort={3}" -f $p.Kind, $p.InstallationMode, $p.DeviceRole, $p.DatabasePort) -ForegroundColor DarkGray
            Write-Host ''
        }
        Write-Host '  1.  Automatically Detect QMS Installation'
        Write-Host '  2.  Check Installation Mode and Device Role'
        Write-Host '  3.  Diagnose PostgreSQL'
        if (-not $p -or $p.Kind -in @('main_server', 'combined', 'unknown')) {
            Write-Host '  4.  Repair Main Server Database Connection'
        } else {
            Write-Host '  4.  Repair Main Server Database Connection (N/A for pure client)' -ForegroundColor DarkGray
        }
        Write-Host '  5.  Check Remote Main Server Connection'
        Write-Host '  6.  Verify Database and Express Health'
        Write-Host '  7.  Check Socket.IO'
        Write-Host '  8.  Repair Detected Configuration'
        Write-Host '  9.  Generate Diagnostic Report'
        Write-Host '  10. Exit'
        Write-Host ''
        Write-Host '  A.  Auto Repair (recommended)' -ForegroundColor Yellow
        Write-Host ''
        $choice = Read-Host 'Select option'
        $action = switch (($choice + '').Trim().ToUpperInvariant()) {
            '1' { 'Detect' }
            '2' { 'CheckModeRole' }
            '3' { 'DiagnosePostgres' }
            '4' { 'RepairMainServerDb' }
            '5' { 'CheckRemoteMainServer' }
            '6' { 'VerifyHealth' }
            '7' { 'CheckSocketIo' }
            '8' { 'RepairConfig' }
            '9' { 'DiagnosticReport' }
            '10' { 'Exit' }
            'A' { 'AutoRepair' }
            default { $null }
        }
        if (-not $action) { Write-Warn 'Invalid selection.'; continue }
        if ($action -eq 'Exit') { break }
        Write-Host ''
        Invoke-MainAction $action
        Write-Host ''
        if (-not $NonInteractive) { Read-Host 'Press Enter to return to menu' | Out-Null }
    }
}

# --- Entry ---
try {
    if ($Menu) {
        Show-InteractiveMenu
        exit 0
    }
    Write-Banner
    Invoke-MainAction $Action
    if ($Script:Ctx.Errors.Count -gt 0 -and $Action -ne 'Exit') { exit 2 }
    exit 0
} catch {
    Write-Fail $_.Exception.Message
    exit 1
}
