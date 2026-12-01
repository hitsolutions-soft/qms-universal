#Requires -Version 5.1
<#
.SYNOPSIS
  HitzQMS workstation maintenance — diagnostics, connectivity checks, and safe client config repair.

.DESCRIPTION
  Does not modify ProgramData pgdata, credentials, backups, or media.
  Does not install FFmpeg on workstations. Does not change device roles or enable Supabase.
#>
[CmdletBinding()]
param(
    [switch]$Menu,
    [ValidateSet(
        'Detect',
        'CheckInstall',
        'CheckServerConnection',
        'CheckApiHealth',
        'CheckSocketIo',
        'CheckVideoTools',
        'RepairServerConfig',
        'RepairAppConfig',
        'LaunchApp',
        'InstallUpgrade',
        'DiagnosticReport',
        'Exit'
    )]
    [string]$Action = 'Exit'
)

$ErrorActionPreference = 'Continue'
$Script:Root = $PSScriptRoot
$Script:Ctx = @{
    SelectedInstall = $null
    LastDiagnostics = @{}
}

# --- Product constants (repo facts) ---
$Script:ProductName = 'HitzQMS'
$Script:ExeName = 'Hospital-QMS.exe'
$Script:AppId = 'com.hospital.queuemanagement'
$Script:AppIdClient = 'com.hospital.queuemanagement.client'
$Script:UninstallGuid = '49d533d3-ae00-5dfe-befb-40bd93b6479b'
$Script:DefaultInstallDir = 'C:\Program Files\Hospital-QMS'
$Script:UserConfigRel = 'HitzQMS\qms-config.json'
$Script:ProgramDataDir = 'C:\ProgramData\HospitalQMS'
$Script:InstallModeFile = Join-Path $Script:ProgramDataDir 'installation-mode.txt'
$Script:RuntimeJsonFile = Join-Path $Script:ProgramDataDir 'qms-runtime.json'
$Script:InstallerPattern = 'HitzQMS-IBCC-Peshawar-Setup-*-x64.exe'
$Script:ValidDeviceRoles = @('server', 'reception', 'counter', 'dispenser', 'waiting', 'department')
$Script:ValidInstallationModes = @('server', 'client')

function Write-Banner {
    Write-Host ''
    Write-Host '================================================================' -ForegroundColor Cyan
    Write-Host '  HITZQMS WORKSTATION MAINTENANCE' -ForegroundColor Yellow
    Write-Host '  Product: HitzQMS  |  Safe diagnostics & client repair' -ForegroundColor Gray
    Write-Host '================================================================' -ForegroundColor Cyan
    Write-Host ''
}

function Write-Ok([string]$m) { Write-Host " [OK]   $m" -ForegroundColor Green }
function Write-Warn([string]$m) { Write-Host " [WARN] $m" -ForegroundColor Yellow }
function Write-Fail([string]$m) { Write-Host " [FAIL] $m" -ForegroundColor Red }
function Write-Info([string]$m) { Write-Host " [INFO] $m" -ForegroundColor Gray }

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-UserConfigPath {
    $appData = [Environment]::GetFolderPath('ApplicationData')
    return Join-Path $appData $Script:UserConfigRel
}

function Read-JsonFileSafe([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return $raw | ConvertFrom-Json
    } catch {
        return $null
    }
}

function Write-JsonFileUtf8([string]$Path, $Object) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $json = $Object | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($Path, $json + "`n", [System.Text.UTF8Encoding]::new($false))
}

function Backup-UserConfig {
    $cfgPath = Get-UserConfigPath
    if (-not (Test-Path -LiteralPath $cfgPath)) { return $null }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = "$cfgPath.bak-$stamp"
    Copy-Item -LiteralPath $cfgPath -Destination $backup -Force
    return $backup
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
            if ($lk -match '(?i)password|token|secret|key|uri|credential') {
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
            if ($lk -match '(?i)password|token|secret|key|uri|credential') {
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
        foreach ($item in $obj) { $arr += Redact-SecretsFromObject $item }
        return $arr
    }
    return $obj
}

function Test-IsLoopbackHost([string]$hostOrUrl) {
    if ([string]::IsNullOrWhiteSpace($hostOrUrl)) { return $false }
    $h = $hostOrUrl.Trim().ToLowerInvariant()
    if ($h -match '^https?://') {
        try {
            $u = [Uri]$h
            $h = $u.Host.ToLowerInvariant()
        } catch { }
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
                return "$($parsed.Scheme)://$($parsed.Host):$($parsed.Port)".TrimEnd(':')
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

function Get-MachineInstallationMode {
    $mode = $null
    if (Test-Path -LiteralPath $Script:InstallModeFile) {
        try {
            $txt = (Get-Content -LiteralPath $Script:InstallModeFile -Raw -ErrorAction Stop).Trim().ToLowerInvariant()
            if ($Script:ValidInstallationModes -contains $txt) { $mode = $txt }
        } catch { }
    }
    if (-not $mode) {
        $rt = Read-JsonFileSafe $Script:RuntimeJsonFile
        if ($rt) {
            $candidates = @(
                [string]$rt.installationMode,
                [string]$rt.role
            )
            foreach ($c in $candidates) {
                $lc = $c.Trim().ToLowerInvariant()
                if ($Script:ValidInstallationModes -contains $lc) { $mode = $lc; break }
            }
        }
    }
    return $mode
}

function Get-UninstallRegistryPaths {
    $paths = @(
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    return $paths
}

function Test-RegistryInstallMatch($props) {
    if (-not $props) { return $false }
    $display = [string]$props.DisplayName
    $quiet = [string]$props.QuietUninstallString
    $uninst = [string]$props.UninstallString
    $pub = [string]$props.Publisher
    $keyName = [string]$props.PSChildName
    $bundle = [string]$props.BundleCachePath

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

function Find-ShortcutTargets {
    $results = @()
    $lnkNames = @('HitzQMS.lnk', 'Hospital Queue Management System.lnk')
    $searchRoots = @(
        [Environment]::GetFolderPath('CommonPrograms'),
        [Environment]::GetFolderPath('Programs'),
        [Environment]::GetFolderPath('Desktop'),
        [Environment]::GetFolderPath('CommonDesktopDirectory')
    )
    foreach ($root in $searchRoots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        foreach ($name in $lnkNames) {
            $lnk = Join-Path $root $name
            if (-not (Test-Path -LiteralPath $lnk)) { continue }
            try {
                $sh = New-Object -ComObject WScript.Shell
                $sc = $sh.CreateShortcut($lnk)
                $target = [string]$sc.TargetPath
                if ($target -match '(?i)Hospital-QMS\.exe$' -and (Test-Path -LiteralPath $target)) {
                    $results += [pscustomobject]@{
                        Source = "Shortcut:$lnk"
                        InstallDir = Split-Path -Parent $target
                        ExePath = $target
                    }
                }
            } catch { }
        }
    }
    return $results
}

function Find-RunningHospitalQms {
    $procs = @()
    try {
        $procs = @(Get-Process -Name 'Hospital-QMS' -ErrorAction SilentlyContinue)
    } catch { }
    $out = @()
    foreach ($p in $procs) {
        try {
            $path = $p.Path
            if ($path -and (Test-Path -LiteralPath $path)) {
                $out += [pscustomobject]@{
                    Source = "Process:PID $($p.Id)"
                    InstallDir = Split-Path -Parent $path
                    ExePath = $path
                }
            }
        } catch { }
    }
    return $out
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
            UninstallKey = $candidate.UninstallKey
        }
    } else {
        $map[$norm].Sources += $candidate.Source
        if (-not $map[$norm].DisplayVersion -and $candidate.DisplayVersion) {
            $map[$norm].DisplayVersion = $candidate.DisplayVersion
        }
        if (-not $map[$norm].DisplayName -and $candidate.DisplayName) {
            $map[$norm].DisplayName = $candidate.DisplayName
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
                    UninstallKey = [string]$props.PSChildName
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
            UninstallKey = $null
        })
    }

    foreach ($sc in (Find-ShortcutTargets)) {
        Merge-InstallCandidate $map $sc.InstallDir $sc
    }
    foreach ($rp in (Find-RunningHospitalQms)) {
        Merge-InstallCandidate $map $rp.InstallDir $rp
    }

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
            UninstallKey = $e.UninstallKey
        }
    }
    return @($list | Sort-Object InstallDir)
}

function Get-EffectiveConfig {
    $userCfgPath = Get-UserConfigPath
    $userCfg = Read-JsonFileSafe $userCfgPath
    $machineMode = Get-MachineInstallationMode
    $runtime = Read-JsonFileSafe $Script:RuntimeJsonFile

    $installationMode = $null
    $deviceRole = $null
    if ($userCfg) {
        if ($userCfg.installationMode) {
            $installationMode = ([string]$userCfg.installationMode).Trim().ToLowerInvariant()
        }
        if ($userCfg.deviceRole) {
            $deviceRole = ([string]$userCfg.deviceRole).Trim().ToLowerInvariant()
        }
    }
    if (-not $installationMode -and $machineMode) { $installationMode = $machineMode }
    if (-not $deviceRole -and $runtime) {
        $deviceRole = ([string]$runtime.deviceRole, [string]$runtime.role | Where-Object { $_ } | Select-Object -First 1)
        if ($deviceRole) { $deviceRole = $deviceRole.Trim().ToLowerInvariant() }
    }

    $serverUrl = if ($userCfg) { [string]$userCfg.serverUrl } else { $null }
    $serverHost = if ($userCfg) { [string]$userCfg.serverHost } else { $null }
    $serverPort = if ($userCfg) { $userCfg.serverPort } else { $null }
    if (-not $serverHost -and $runtime) { $serverHost = [string]$runtime.serverHost }
    if (-not $serverPort -and $runtime) { $serverPort = $runtime.serverPort }

    $baseUrl = Normalize-BaseUrl $serverUrl $serverHost $serverPort

    return [pscustomobject]@{
        UserConfigPath = $userCfgPath
        UserConfig = $userCfg
        MachineInstallationMode = $machineMode
        RuntimeJson = $runtime
        InstallationMode = $installationMode
        DeviceRole = $deviceRole
        ServerUrl = $serverUrl
        ServerHost = $serverHost
        ServerPort = $serverPort
        BaseUrl = $baseUrl
    }
}

function Assert-NotServerModeForClientRepair {
    $cfg = Get-EffectiveConfig
    if ($cfg.InstallationMode -eq 'server' -or $cfg.MachineInstallationMode -eq 'server') {
        Write-Warn 'This machine is configured as installationMode=server (Main Server).'
        Write-Info 'This utility targets workstations connecting to a Main Server.'
        Write-Info 'Client-only configuration repair (options 7/8) is not available on the Main Server.'
        return $false
    }
    return $true
}

function Select-InstallIfNeeded {
    if ($Script:Ctx.SelectedInstall) { return $Script:Ctx.SelectedInstall }
    $found = Find-HitzInstallations
    if ($found.Count -eq 0) {
        Write-Warn 'No HitzQMS installation detected (registry, default path, shortcuts, or running process).'
        return $null
    }
    if ($found.Count -eq 1) {
        $Script:Ctx.SelectedInstall = $found[0]
        return $found[0]
    }
    Write-Host ''
    Write-Host 'Multiple HitzQMS installations detected — select the correct one:' -ForegroundColor Yellow
    for ($i = 0; $i -lt $found.Count; $i++) {
        $f = $found[$i]
        Write-Host ("  [{0}] {1}" -f ($i + 1), $f.InstallDir)
        Write-Host ("       Version: {0}  |  Sources: {1}" -f ($(if ($f.Version) { $f.Version } else { 'unknown' })), $f.Sources) -ForegroundColor Gray
    }
    Write-Host ''
    $pick = Read-Host 'Enter number (or blank to cancel)'
    if ([string]::IsNullOrWhiteSpace($pick)) { return $null }
    $idx = 0
    if (-not [int]::TryParse($pick.Trim(), [ref]$idx)) { return $null }
    if ($idx -lt 1 -or $idx -gt $found.Count) { return $null }
    $Script:Ctx.SelectedInstall = $found[$idx - 1]
    return $Script:Ctx.SelectedInstall
}

function Invoke-HttpGet([string]$Url, [hashtable]$Headers = @{}, [int]$TimeoutSec = 8) {
    try {
        $params = @{
            Uri = $Url
            Method = 'Get'
            UseBasicParsing = $true
            TimeoutSec = $TimeoutSec
            ErrorAction = 'Stop'
        }
        if ($Headers.Count -gt 0) { $params.Headers = $Headers }
        $resp = Invoke-WebRequest @params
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
    $api = Invoke-HttpGet "$base/api/health"
    $db = Invoke-HttpGet "$base/api/health/database"
    return @{ Api = $api; Database = $db; BaseUrl = $base }
}

function Test-SocketIoPolling([string]$BaseUrl) {
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
        return @{ Ok = $false; StatusCode = 0; Error = 'No server URL configured' }
    }
    $base = $BaseUrl.Trim().TrimEnd('/')
    $url = "$base/socket.io/?EIO=4&transport=polling"
    $r = Invoke-HttpGet $url -TimeoutSec 10
    $ok = $r.Ok -and ($r.Content -match '^\d+\{' -or $r.Content -match '"sid"')
    return @{
        Ok = $ok
        StatusCode = $r.StatusCode
        Error = if ($ok) { $null } else { if ($r.Error) { $r.Error } else { 'Unexpected Socket.IO polling response' } }
        Url = $url
    }
}

function Read-SecureCredential([string]$UserPrompt, [string]$PassPrompt) {
    $user = Read-Host $UserPrompt
    if ([string]::IsNullOrWhiteSpace($user)) { return $null }
    $sec = Read-Host $PassPrompt -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    return @{ Username = $user.Trim(); Password = $plain }
}

function Get-AdminAccessToken([string]$BaseUrl, [string]$Username, [string]$Password) {
    $base = $BaseUrl.Trim().TrimEnd('/')
    $loginUrl = "$base/api/auth/login"
    $bodyObj = @{
        username = $Username
        password = $Password
        component = 'admin'
    }
    $body = $bodyObj | ConvertTo-Json -Compress
    try {
        $resp = Invoke-WebRequest -Uri $loginUrl -Method Post -Body $body `
            -ContentType 'application/json; charset=utf-8' -UseBasicParsing -TimeoutSec 15 -ErrorAction Stop
        $json = $resp.Content | ConvertFrom-Json
        if (-not $json.success) {
            return @{ Ok = $false; Token = $null; Error = [string]$json.message }
        }
        $token = $null
        if ($json.PSObject.Properties['accessToken']) { $token = [string]$json.accessToken }
        elseif ($json.PSObject.Properties['token']) { $token = [string]$json.token }
        if ([string]::IsNullOrWhiteSpace($token)) {
            return @{ Ok = $false; Token = $null; Error = 'Login succeeded but no accessToken in response' }
        }
        return @{ Ok = $true; Token = $token; Error = $null }
    } catch {
        return @{ Ok = $false; Token = $null; Error = $_.Exception.Message }
    }
}

function Invoke-ActionDetect {
    Write-Host '--- Automatic Detection ---' -ForegroundColor Cyan
    $installs = Find-HitzInstallations
    $cfg = Get-EffectiveConfig
    $userCfgPath = $cfg.UserConfigPath

    Write-Info "User config: $userCfgPath $(if (Test-Path -LiteralPath $userCfgPath) { '(found)' } else { '(missing)' })"
    Write-Info "ProgramData (read-only): $Script:ProgramDataDir"
    if (Test-Path -LiteralPath $Script:InstallModeFile) {
        $m = (Get-Content -LiteralPath $Script:InstallModeFile -Raw).Trim()
        Write-Info "installation-mode.txt: $m"
    }
    if (Test-Path -LiteralPath $Script:RuntimeJsonFile) {
        Write-Info 'qms-runtime.json: present (not modified by this tool)'
    }

    if ($installs.Count -eq 0) {
        Write-Warn 'No install directory with Hospital-QMS.exe found via targeted detection.'
    } else {
        $installCount = @($installs).Count
        Write-Ok ("Found {0} installation candidate(s):" -f $installCount)
        foreach ($inst in $installs) {
            Write-Host "  - $($inst.InstallDir)" -ForegroundColor White
            Write-Host "    Exe: $($inst.ExePath)" -ForegroundColor Gray
            Write-Host "    Version: $(if ($inst.Version) { $inst.Version } else { 'unknown' })" -ForegroundColor Gray
            Write-Host "    Detected via: $($inst.Sources)" -ForegroundColor DarkGray
        }
    }

    Write-Host ''
    Write-Info "Effective installationMode: $(if ($cfg.InstallationMode) { $cfg.InstallationMode } else { '(unknown)' })"
    Write-Info "Effective deviceRole: $(if ($cfg.DeviceRole) { $cfg.DeviceRole } else { '(unknown)' })"
    Write-Info "Server base URL: $(if ($cfg.BaseUrl) { $cfg.BaseUrl } else { '(not configured)' })"

    if ($installs.Count -gt 1) {
        Write-Host ''
        $sel = Select-InstallIfNeeded
        if ($sel) { Write-Ok "Selected install: $($sel.InstallDir)" }
    } elseif ($installs.Count -eq 1) {
        $Script:Ctx.SelectedInstall = $installs[0]
    }
}

function Invoke-ActionCheckInstall {
    Write-Host '--- Installation and Version ---' -ForegroundColor Cyan
    $inst = Select-InstallIfNeeded
    if (-not $inst) { return }
    Write-Ok "Install path: $($inst.InstallDir)"
    Write-Ok "Executable: $($inst.ExePath)"
    $vi = $null
    try { $vi = (Get-Item -LiteralPath $inst.ExePath).VersionInfo } catch { }
    if ($vi) {
        Write-Info "File version: $($vi.FileVersion)"
        Write-Info "Product version: $($vi.ProductVersion)"
    }
    $cfg = Get-EffectiveConfig
    Write-Info "AppId (expected): $($Script:AppId)"
    Write-Info "Uninstall key (expected): $($Script:UninstallGuid)"
    Write-Info "Config installationMode: $(if ($cfg.InstallationMode) { $cfg.InstallationMode } else { 'unknown' })"
    Write-Info "Config deviceRole: $(if ($cfg.DeviceRole) { $cfg.DeviceRole } else { 'unknown' })"
}

function Invoke-ActionCheckServerConnection {
    Write-Host '--- Main Server Connection ---' -ForegroundColor Cyan
    $cfg = Get-EffectiveConfig
    if (-not $cfg.BaseUrl) {
        Write-Fail 'No serverUrl/serverHost/serverPort in user config (and no usable runtime hints).'
        Write-Info 'Use option 7 to repair client server configuration after confirming the Main Server IP/hostname.'
        return
    }
    Write-Info "Target: $($cfg.BaseUrl)"
    if (Test-IsLoopbackHost $cfg.BaseUrl) {
        Write-Warn 'Server URL points to localhost/127.0.0.1 — workstations should use the LAN Main Server address.'
    }
    $health = Test-ApiHealth $cfg.BaseUrl
    if ($health.Api.Ok) {
        Write-Ok "HTTP reachable — /api/health returned $($health.Api.StatusCode)"
    } else {
        Write-Fail "Cannot reach /api/health — $($health.Api.Error)"
    }
    $Script:Ctx.LastDiagnostics['ServerConnection'] = $health
}

function Invoke-ActionCheckApiHealth {
    Write-Host '--- HTTP API and Database Health ---' -ForegroundColor Cyan
    $cfg = Get-EffectiveConfig
    if (-not $cfg.BaseUrl) {
        Write-Fail 'Server base URL not configured.'
        return
    }
    $h = Test-ApiHealth $cfg.BaseUrl
    if ($h.Api.Ok) {
        Write-Ok "/api/health — HTTP $($h.Api.StatusCode)"
        if ($h.Api.Json) {
            $summary = ($h.Api.Json | ConvertTo-Json -Compress -Depth 4)
            if ($summary.Length -gt 400) { $summary = $summary.Substring(0, 400) + '...' }
            Write-Info $summary
        }
    } else {
        Write-Fail "/api/health — $($h.Api.Error)"
    }
    if ($h.Database.Ok) {
        Write-Ok "/api/health/database — HTTP $($h.Database.StatusCode)"
        if ($h.Database.Json) {
            $summary = ($h.Database.Json | ConvertTo-Json -Compress -Depth 4)
            if ($summary.Length -gt 400) { $summary = $summary.Substring(0, 400) + '...' }
            Write-Info $summary
        }
    } else {
        Write-Fail "/api/health/database — $($h.Database.Error)"
    }
    $Script:Ctx.LastDiagnostics['ApiHealth'] = $h
}

function Invoke-ActionCheckSocketIo {
    Write-Host '--- Socket.IO Connectivity ---' -ForegroundColor Cyan
    $cfg = Get-EffectiveConfig
    if (-not $cfg.BaseUrl) {
        Write-Fail 'Server base URL not configured.'
        return
    }
    $s = Test-SocketIoPolling $cfg.BaseUrl
    Write-Info "Probe: $($s.Url)"
    if ($s.Ok) {
        Write-Ok "Socket.IO polling handshake OK (HTTP $($s.StatusCode))"
    } else {
        Write-Fail "Socket.IO probe failed — $($s.Error)"
        Write-Info 'Verify Main Server is running, firewall allows LAN HTTP, and serverUrl/port match the Main Server.'
    }
    $Script:Ctx.LastDiagnostics['SocketIo'] = $s
}

function Invoke-ActionCheckVideoTools {
    Write-Host '--- Video Processing (Main Server FFmpeg) ---' -ForegroundColor Cyan
    $cfg = Get-EffectiveConfig
    if (-not $cfg.BaseUrl) {
        Write-Fail 'Server base URL not configured.'
        return
    }
    Write-Info 'Workstations never install FFmpeg locally — this checks the Main Server only.'
    Write-Host ''
    $cred = Read-SecureCredential 'Admin username' 'Admin password (hidden)'
    if (-not $cred) {
        Write-Warn 'Login cancelled.'
        return
    }
    $login = Get-AdminAccessToken $cfg.BaseUrl $cred.Username $cred.Password
    # Clear password from memory
    $cred.Password = $null
    if (-not $login.Ok) {
        Write-Fail "Admin login failed — $($login.Error)"
        return
    }
    Write-Ok 'Admin login successful (token not displayed).'
    $headers = @{ Authorization = "Bearer $($login.Token)" }
    $login.Token = $null
    $url = "$($cfg.BaseUrl.Trim().TrimEnd('/'))/api/media/tools-status"
    $r = Invoke-HttpGet $url -Headers $headers -TimeoutSec 15
    if (-not $r.Ok) {
        Write-Fail "tools-status request failed — $($r.Error)"
        return
    }
    $j = $r.Json
    if (-not $j) {
        Write-Warn 'Empty JSON from tools-status.'
        return
    }
    $ready = [bool]$j.ready
    $ff = [bool]$j.ffmpegReady
    $fp = [bool]$j.ffprobeReady
    Write-Host ''
    Write-Host ("  ready:         {0}" -f $ready)
    Write-Host ("  ffmpegReady:   {0}" -f $ff)
    Write-Host ("  ffprobeReady:  {0}" -f $fp)
    if ($j.processingLocation) { Write-Host ("  location:      {0}" -f $j.processingLocation) }
    if (-not $ready) {
        Write-Host ''
        Write-Warn 'Video tools are not ready on the Main Server.'
        Write-Info 'Repair on the Main Server only: run the Universal Installer (Upgrade/Repair Main Server) so FFmpeg/FFprobe are provisioned under C:\QMS-VideoTools. Do not install FFmpeg on this workstation. Then re-check option 6.'
        if ($j.installHint) { Write-Info "Hint: $($j.installHint)" }
    } else {
        Write-Ok 'Main Server video processing tools are ready.'
    }
    $Script:Ctx.LastDiagnostics['VideoTools'] = @{
        ready = $ready; ffmpegReady = $ff; ffprobeReady = $fp
    }
}

function Prompt-MainServerUrl {
    param([string]$Current)
    Write-Host ''
    if ($Current) { Write-Info "Current server URL: $Current" }
    Write-Info 'Enter Main Server base URL (example: http://192.168.1.10:5100)'
    $userInput = Read-Host 'Main Server URL'
    if ([string]::IsNullOrWhiteSpace($userInput)) { return $null }
    $userInput = $userInput.Trim().TrimEnd('/')
    if ($userInput -notmatch '^https?://') { $userInput = "http://$userInput" }
    return $userInput
}

function Invoke-ActionRepairServerConfig {
    Write-Host '--- Repair Client Server Configuration ---' -ForegroundColor Cyan
    if (-not (Assert-NotServerModeForClientRepair)) { return }
    $cfgPath = Get-UserConfigPath
    $cfg = Get-EffectiveConfig
    $existing = $cfg.UserConfig
    if (-not $existing) {
        Write-Warn 'No qms-config.json found — a new client config will be created with preserved defaults where possible.'
        $existing = [pscustomobject]@{}
    }

    $currentBase = $cfg.BaseUrl
    $needsPrompt = $false
    if (-not $currentBase) { $needsPrompt = $true }
    elseif (Test-IsLoopbackHost $currentBase) {
        Write-Warn 'Server configuration uses localhost/127.0.0.1 — not valid for a LAN workstation.'
        $needsPrompt = $true
    }

    $newBase = $currentBase
    if ($needsPrompt) {
        $newBase = Prompt-MainServerUrl $currentBase
        if (-not $newBase) {
            Write-Warn 'Repair cancelled.'
            return
        }
    } else {
        $change = Read-Host 'Server URL looks configured. Enter new Main Server URL to change (or press Enter to keep)'
        if (-not [string]::IsNullOrWhiteSpace($change)) {
            $newBase = Prompt-MainServerUrl $currentBase
        }
    }

    if ([string]::IsNullOrWhiteSpace($newBase)) { return }

    Write-Info "Validating $newBase/api/health ..."
    $test = Test-ApiHealth $newBase
    if (-not $test.Api.Ok) {
        Write-Fail "Main Server health check failed — cannot save. $($test.Api.Error)"
        return
    }
    Write-Ok 'Main Server /api/health OK — saving configuration.'

    try {
        $uri = [Uri]$newBase
        $serverHost = $uri.Host
        $port = $uri.Port
        $scheme = $uri.Scheme
    } catch {
        Write-Fail "Invalid URL: $newBase"
        return
    }

    $backup = Backup-UserConfig
    if ($backup) { Write-Ok "Backup: $backup" }

    $hash = @{}
    if ($existing -is [pscustomobject]) {
        foreach ($p in $existing.PSObject.Properties) { $hash[$p.Name] = $p.Value }
    } elseif ($existing -is [hashtable]) {
        foreach ($k in $existing.Keys) { $hash[$k] = $existing[$k] }
    }

    if ($port -gt 0) { $hash['serverUrl'] = ('{0}://{1}:{2}' -f $scheme, $serverHost, $port) }
    else { $hash['serverUrl'] = ('{0}://{1}' -f $scheme, $serverHost) }
    $hash['serverHost'] = $serverHost
    $hash['serverPort'] = $port
    if (-not $hash['installationMode']) { $hash['installationMode'] = 'client' }
    $hash['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')

    Write-JsonFileUtf8 $cfgPath $hash
    Write-Ok "Updated user config: $cfgPath"
    Write-Info 'Preserved: deviceId, deviceRole, deviceToken (if present), printer settings, and other fields.'
    $Script:Ctx.LastDiagnostics['RepairServerConfig'] = @{ BaseUrl = $hash['serverUrl']; Backup = $backup }
}

function Invoke-ActionRepairAppConfig {
    Write-Host '--- Repair Workstation Application Configuration ---' -ForegroundColor Cyan
    if (-not (Assert-NotServerModeForClientRepair)) { return }
    $cfgPath = Get-UserConfigPath
    $eff = Get-EffectiveConfig
    $existing = $eff.UserConfig
    if (-not (Test-Path -LiteralPath $cfgPath)) {
        Write-Warn 'qms-config.json missing — cannot repair without an existing workstation profile.'
        Write-Info 'Launch HitzQMS once and complete setup, or restore config from backup.'
        return
    }

    $hash = @{}
    foreach ($p in $existing.PSObject.Properties) { $hash[$p.Name] = $p.Value }

    $changed = $false

    if (-not $hash['installationMode'] -or $hash['installationMode'] -eq '') {
        $hash['installationMode'] = 'client'
        $changed = $true
        Write-Ok 'Set installationMode=client'
    }

    $role = [string]$hash['deviceRole']
    if ($role) {
        $role = $role.Trim().ToLowerInvariant()
        if ($role -eq 'waiting_display') {
            Write-Warn "Legacy deviceRole 'waiting_display' detected — manual correction to 'waiting' may be required."
            Write-Info 'This tool does not auto-change device roles (policy). Update role in Admin if needed.'
        } elseif ($Script:ValidDeviceRoles -notcontains $role -and $role -ne 'client') {
            Write-Warn "Unrecognized deviceRole '$role' — not modified."
        }
    }

    $base = Normalize-BaseUrl ([string]$hash['serverUrl']) ([string]$hash['serverHost']) $hash['serverPort']
    if ($base -and (Test-IsLoopbackHost $base)) {
        Write-Warn 'Server points to loopback — run option 7 to set the Main Server URL.'
    } elseif ($base) {
        try {
            $uri = [Uri]$base
            $syncUrl = "$($uri.Scheme)://$($uri.Host):$($uri.Port)"
            if ([string]$hash['serverUrl'] -ne $syncUrl) {
                $hash['serverUrl'] = $syncUrl
                $hash['serverHost'] = $uri.Host
                $hash['serverPort'] = $uri.Port
                $changed = $true
                Write-Ok 'Synchronized serverUrl/serverHost/serverPort fields.'
            }
        } catch { }
    }

    if ($hash.ContainsKey('setupCompleted') -and $hash['setupCompleted'] -eq $false) {
        Write-Info 'setupCompleted=false — complete in-app setup wizard when possible.'
    }

    if (-not $changed) {
        Write-Ok 'No automatic repairs needed (roles and secrets untouched).'
        return
    }

    $backup = Backup-UserConfig
    if ($backup) { Write-Ok "Backup: $backup" }
    $hash['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')
    Write-JsonFileUtf8 $cfgPath $hash
    Write-Ok "Updated: $cfgPath"
}

function Invoke-ActionLaunchApp {
    Write-Host '--- Launch HitzQMS ---' -ForegroundColor Cyan
    $inst = Select-InstallIfNeeded
    if (-not $inst) { return }
    if (-not (Test-Path -LiteralPath $inst.ExePath)) {
        Write-Fail "Executable not found: $($inst.ExePath)"
        return
    }
    Write-Ok "Starting $($inst.ExePath)"
    Start-Process -FilePath $inst.ExePath -WorkingDirectory $inst.InstallDir
}

function Get-InstallerCandidates {
    $dirs = @(
        $Script:Root,
        (Join-Path $Script:Root '..\dist-installer'),
        (Join-Path $Script:Root '..\..\dist-installer')
    )
    $files = @()
    foreach ($d in $dirs) {
        try {
            $resolved = [System.IO.Path]::GetFullPath($d)
            if (-not (Test-Path -LiteralPath $resolved)) { continue }
            $found = Get-ChildItem -LiteralPath $resolved -Filter $Script:InstallerPattern -File -ErrorAction SilentlyContinue
            $files += @($found)
        } catch { }
    }
    return @($files | Sort-Object LastWriteTime -Descending | Select-Object -Unique FullName, Name, Length, LastWriteTime)
}

function Get-ExpectedSha256([string]$InstallerFileName) {
    $manifestPath = Join-Path $Script:Root 'release-manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) { return $null }
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($entry in @($manifest.installers)) {
            if ([string]$entry.fileName -eq $InstallerFileName) {
                return [string]$entry.sha256
            }
        }
    } catch { }
    return $null
}

function Invoke-ActionInstallUpgrade {
    Write-Host '--- Install / Upgrade (Local Universal Installer) ---' -ForegroundColor Cyan
    $candidates = Get-InstallerCandidates
    if ($candidates.Count -eq 0) {
        Write-Fail "No installer matching '$($Script:InstallerPattern)' beside this script or dist-installer."
        Write-Info 'Copy HitzQMS-IBCC-Peshawar-Setup-*-x64.exe next to this tool or into dist-installer.'
        return
    }

    $pick = $candidates[0]
    if ($candidates.Count -gt 1) {
        Write-Host 'Multiple installers found:'
        for ($i = 0; $i -lt $candidates.Count; $i++) {
            $c = $candidates[$i]
            Write-Host ("  [{0}] {1} ({2:N0} bytes, {3})" -f ($i + 1), $c.Name, $c.Length, $c.LastWriteTime)
        }
        $n = Read-Host 'Select installer number'
        $idx = 0
        if ([int]::TryParse($n, [ref]$idx) -and $idx -ge 1 -and $idx -le $candidates.Count) {
            $pick = $candidates[$idx - 1]
        }
    }

    $installerPath = $pick.FullName
    Write-Info "Installer: $installerPath"
    Write-Host 'Computing SHA-256 (may take a moment)...' -ForegroundColor Gray
    $hash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Info "SHA-256: $hash"

    $expected = Get-ExpectedSha256 $pick.Name
    if ($expected) {
        $expected = $expected.Trim().ToLowerInvariant()
        if ($expected -eq $hash) {
            Write-Ok 'SHA-256 matches release-manifest.json'
        } else {
            Write-Fail 'SHA-256 does NOT match release-manifest.json'
            $cont = Read-Host 'Continue anyway? (yes/no)'
            if ($cont -notmatch '^(y|yes)$') { return }
        }
    } else {
        Write-Warn 'No release-manifest.json entry for this file (or manifest missing).'
        $manual = Read-Host 'Optional: paste expected SHA-256 to verify (or Enter to skip)'
        if (-not [string]::IsNullOrWhiteSpace($manual)) {
            if ($manual.Trim().ToLowerInvariant() -eq $hash) { Write-Ok 'Manual hash match.' }
            else {
                Write-Fail 'Manual hash mismatch.'
                $cont = Read-Host 'Continue anyway? (yes/no)'
                if ($cont -notmatch '^(y|yes)$') { return }
            }
        }
    }

    Write-Host ''
    Write-Warn 'This will launch the official NSIS installer (UAC elevation may be required).'
    Write-Info 'This tool does not copy or replace Hospital-QMS.exe directly.'
    $confirm = Read-Host 'Proceed with install/upgrade? (yes/no)'
    if ($confirm -notmatch '^(y|yes)$') {
        Write-Info 'Cancelled.'
        return
    }

    if (-not (Test-IsAdmin)) {
        Write-Info 'Launching installer with elevation prompt (Start-Process -Verb RunAs)...'
    }
    try {
        Start-Process -FilePath $installerPath -Verb RunAs -WorkingDirectory (Split-Path -Parent $installerPath)
        Write-Ok 'Installer launched.'
    } catch {
        Write-Fail "Could not start installer: $($_.Exception.Message)"
    }
}

function Invoke-ActionDiagnosticReport {
    Write-Host '--- Generate Diagnostic Report ---' -ForegroundColor Cyan
    $outDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'HitzQMS\Diagnostics'
    if (-not (Test-Path -LiteralPath $outDir)) {
        New-Item -ItemType Directory -Path $outDir -Force | Out-Null
    }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $reportPath = Join-Path $outDir "HitzQMS-Workstation-Diagnostic-$stamp.txt"

    $inst = Find-HitzInstallations
    $sel = $Script:Ctx.SelectedInstall
    if (-not $sel -and $inst.Count -eq 1) { $sel = $inst[0] }
    $cfg = Get-EffectiveConfig
    $health = Test-ApiHealth $cfg.BaseUrl
    $socket = Test-SocketIoPolling $cfg.BaseUrl

    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $lines = New-Object System.Collections.Generic.List[string]
    [void]$lines.Add("HitzQMS Workstation Diagnostic Report")
    [void]$lines.Add("Generated: $(Get-Date -Format 'o')")
    [void]$lines.Add("Tool: HitzQMS_Workstation_Repair.ps1")
    [void]$lines.Add("")
    [void]$lines.Add("=== Windows ===")
    if ($os) {
        [void]$lines.Add("OS: $($os.Caption) $($os.Version) build $($os.BuildNumber)")
    }
    [void]$lines.Add("Elevated admin: $(Test-IsAdmin)")
    [void]$lines.Add("")
    [void]$lines.Add("=== Installation ===")
    if ($sel) {
        [void]$lines.Add("Selected install: $($sel.InstallDir)")
        [void]$lines.Add("Executable: $($sel.ExePath)")
        [void]$lines.Add("Version: $($sel.Version)")
    } else {
        [void]$lines.Add("Install candidates: $($inst.Count)")
        foreach ($i in $inst) { [void]$lines.Add("  - $($i.InstallDir) ($($i.Version))") }
    }
    [void]$lines.Add("")
    [void]$lines.Add("=== Configuration (redacted) ===")
    [void]$lines.Add("User config path: $($cfg.UserConfigPath)")
    [void]$lines.Add("Machine installation-mode.txt: $(if (Test-Path $Script:InstallModeFile) { (Get-Content $Script:InstallModeFile -Raw).Trim() } else { 'n/a' })")
    [void]$lines.Add("installationMode: $($cfg.InstallationMode)")
    [void]$lines.Add("deviceRole: $($cfg.DeviceRole)")
    if ($cfg.UserConfig) {
        $red = Redact-SecretsFromObject $cfg.UserConfig | ConvertTo-Json -Depth 8
        [void]$lines.Add("User config JSON: $red")
    }
    [void]$lines.Add("")
    [void]$lines.Add("=== Connectivity ===")
    [void]$lines.Add("Base URL: $($cfg.BaseUrl)")
    [void]$lines.Add("/api/health: ok=$($health.Api.Ok) code=$($health.Api.StatusCode) err=$($health.Api.Error)")
    [void]$lines.Add("/api/health/database: ok=$($health.Database.Ok) code=$($health.Database.StatusCode) err=$($health.Database.Error)")
    [void]$lines.Add("Socket.IO polling: ok=$($socket.Ok) code=$($socket.StatusCode) err=$($socket.Error)")
    if ($Script:Ctx.LastDiagnostics['VideoTools']) {
        $vt = $Script:Ctx.LastDiagnostics['VideoTools']
        [void]$lines.Add("Video tools (last check): ready=$($vt.ready) ffmpeg=$($vt.ffmpegReady) ffprobe=$($vt.ffprobeReady)")
    }
    if ($Script:Ctx.LastDiagnostics['RepairServerConfig']) {
        $rc = $Script:Ctx.LastDiagnostics['RepairServerConfig']
        [void]$lines.Add("Last server config repair: $($rc.BaseUrl) backup=$($rc.Backup)")
    }
    [void]$lines.Add("")
    [void]$lines.Add("=== Policy ===")
    [void]$lines.Add("ProgramData pgdata/credentials/backups/media: NOT scanned or modified")
    [void]$lines.Add("FFmpeg on workstation: NOT installed by this tool")

    [System.IO.File]::WriteAllLines($reportPath, $lines, [System.Text.UTF8Encoding]::new($false))
    Write-Ok "Report written: $reportPath"
}

function Invoke-MainAction([string]$Name) {
    switch ($Name) {
        'Detect' { Invoke-ActionDetect }
        'CheckInstall' { Invoke-ActionCheckInstall }
        'CheckServerConnection' { Invoke-ActionCheckServerConnection }
        'CheckApiHealth' { Invoke-ActionCheckApiHealth }
        'CheckSocketIo' { Invoke-ActionCheckSocketIo }
        'CheckVideoTools' { Invoke-ActionCheckVideoTools }
        'RepairServerConfig' { Invoke-ActionRepairServerConfig }
        'RepairAppConfig' { Invoke-ActionRepairAppConfig }
        'LaunchApp' { Invoke-ActionLaunchApp }
        'InstallUpgrade' { Invoke-ActionInstallUpgrade }
        'DiagnosticReport' { Invoke-ActionDiagnosticReport }
        'Exit' { return }
        default { Write-Fail "Unknown action: $Name" }
    }
}

function Show-InteractiveMenu {
    while ($true) {
        Write-Banner
        Write-Host '  1.  Automatically Detect HitzQMS Installation'
        Write-Host '  2.  Check Installation and Version'
        Write-Host '  3.  Check Main Server Connection'
        Write-Host '  4.  Check HTTP API and Database Health'
        Write-Host '  5.  Check Socket.IO Connectivity'
        Write-Host '  6.  Check Video Processing Availability on Main Server'
        Write-Host '  7.  Repair Client Server Configuration'
        Write-Host '  8.  Repair Workstation Application Configuration'
        Write-Host '  9.  Launch HitzQMS'
        Write-Host '  10. Install/Upgrade Using a Local Universal Installer'
        Write-Host '  11. Generate Diagnostic Report'
        Write-Host '  12. Exit'
        Write-Host ''
        $choice = Read-Host 'Select option (1-12)'
        $action = switch ($choice.Trim()) {
            '1' { 'Detect' }
            '2' { 'CheckInstall' }
            '3' { 'CheckServerConnection' }
            '4' { 'CheckApiHealth' }
            '5' { 'CheckSocketIo' }
            '6' { 'CheckVideoTools' }
            '7' { 'RepairServerConfig' }
            '8' { 'RepairAppConfig' }
            '9' { 'LaunchApp' }
            '10' { 'InstallUpgrade' }
            '11' { 'DiagnosticReport' }
            '12' { 'Exit' }
            default { $null }
        }
        if (-not $action) {
            Write-Warn 'Invalid selection.'
            continue
        }
        if ($action -eq 'Exit') { break }
        Write-Host ''
        Invoke-MainAction $action
        Write-Host ''
        Read-Host 'Press Enter to return to menu' | Out-Null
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
} catch {
    Write-Fail $_.Exception.Message
    exit 1
}
