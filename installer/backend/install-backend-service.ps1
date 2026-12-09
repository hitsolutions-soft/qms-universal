# ==============================================================================
# HitzQMS Universal -- Automated Unattended Backend Scheduled Task Registration
# Registers HitzQMS-Backend as a Windows Scheduled Task starting at boot
# Running under NT AUTHORITY\SYSTEM with no execution time limit and auto-restart.
# Configures Windows Firewall for LAN clients on selected backend HTTP port.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$InstallDir = "",
    [string]$TaskName = "HitzQMS-Backend",
    [string]$ServiceName = "HitzQMS-PostgreSQL",
    [int]$HttpPort = 0,
    [string]$RuntimeConfigPath = "C:\ProgramData\HitzQMS\qms-runtime.json",
    [string]$LogPath = "C:\ProgramData\HitzQMS\backend-service.log"
)

$ErrorActionPreference = "Stop"

$scriptDir = $PSScriptRoot
if (-not $scriptDir) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}

$endpointScript = Join-Path $scriptDir "qms-endpoint.ps1"
if (Test-Path $endpointScript) {
    . $endpointScript
}

# Ensure universal ProgramData directory exists
$programData = Split-Path -Parent $RuntimeConfigPath
if (-not $programData) { $programData = "C:\ProgramData\HitzQMS" }
if (-not (Test-Path $programData)) {
    New-Item -ItemType Directory -Force -Path $programData | Out-Null
}

$consolidatedLog = Join-Path $programData "install.log"

function Redact-Secrets([string]$text) {
    if (-not $text) { return $text }
    $sanitized = $text -replace '(?i)(password\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]'
    $sanitized = $sanitized -replace '(?i)(token\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]'
    $sanitized = $sanitized -replace '(?i)(postgres(?:ql)?://[^:]+:)[^@]+(@)', '$1[REDACTED]$2'
    return $sanitized
}

function Log-Message([string]$msg, [switch]$IsWarning, [switch]$IsError) {
    $timestamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    $safeMsg = Redact-Secrets $msg
    $formatted = "[$timestamp] $safeMsg"
    if ($IsError) {
        Write-Error $safeMsg -ErrorAction Continue
    } elseif ($IsWarning) {
        Write-Warning $safeMsg
    } else {
        Write-Host $safeMsg
    }
    try {
        Add-Content -Path $LogPath -Value $formatted -ErrorAction SilentlyContinue
        Add-Content -Path $consolidatedLog -Value $formatted -ErrorAction SilentlyContinue
    } catch {}
}

if (-not $TaskName -or $TaskName -notmatch '^[A-Za-z0-9._-]+$') {
    throw "Invalid scheduled task name '$TaskName'."
}

# Trap unexpected terminating PowerShell exceptions and guarantee logging to persistent logs
trap {
    $trapErr = $_
    $errLoc = if ($trapErr.InvocationInfo) { "$($trapErr.InvocationInfo.ScriptName):$($trapErr.InvocationInfo.ScriptLineNumber)" } else { "Unknown" }
    Log-Message "FATAL: Unhandled PowerShell exception in install-backend-service.ps1: $($trapErr.Exception.Message)" -IsError
    Log-Message "Exception script location: $errLoc" -IsError
    if ($trapErr.ScriptStackTrace) {
        Log-Message "Stack trace: $($trapErr.ScriptStackTrace)" -IsError
    }
    exit 1
}

# Check elevation
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Log-Message "Elevation warning: Registering system background task and Windows Firewall rules requires administrative elevation." -IsWarning
}

# Resolve installation directory
if (-not $InstallDir) {
    $candidates = @(
        "C:\Program Files\HitzQMS",
        "C:\Program Files\Hospital-QMS",
        (Resolve-Path "$scriptDir\..\..\..").Path,
        (Resolve-Path "$scriptDir\..\..").Path,
        (Resolve-Path "$scriptDir\..").Path
    )
    foreach ($cand in $candidates) {
        if ($cand -and (Test-Path (Join-Path $cand "Hospital-QMS.exe"))) {
            $InstallDir = $cand
            break
        }
    }
}

if (-not $InstallDir) {
    $InstallDir = "C:\Program Files\HitzQMS"
}

# Process cleanup below is allowed to match only this exact installation root
# and this exact ProgramData root.
$script:InstallRootNorm = ([System.IO.Path]::GetFullPath($InstallDir)).TrimEnd('\').ToLowerInvariant().Replace('/', '\')
$script:ProgramDataNorm = ([System.IO.Path]::GetFullPath($programData)).TrimEnd('\').ToLowerInvariant().Replace('/', '\')
function Test-QmsPathUnderInstallRoot([string]$Candidate) {
    if (-not $Candidate) { return $false }
    $candidateNorm = $Candidate.ToLowerInvariant().Replace('/', '\')
    return ($candidateNorm -eq $script:InstallRootNorm) -or $candidateNorm.StartsWith($script:InstallRootNorm + '\')
}

# Resolve permanent launcher batch script (never register transient Temp paths in Task Scheduler)
$permanentCandidates = @(
    (Join-Path $InstallDir "resources\installer\backend\start-backend-service.bat"),
    "C:\Program Files\HitzQMS\resources\installer\backend\start-backend-service.bat",
    (Join-Path $programData "start-backend-service.bat")
)

$launcherBat = $null
foreach ($cand in $permanentCandidates) {
    if ($cand -and (Test-Path $cand)) {
        $launcherBat = $cand
        break
    }
}

if (-not $launcherBat) {
    $tempBat = Join-Path $scriptDir "start-backend-service.bat"
    if (Test-Path $tempBat) {
        if ($tempBat -match '(?i)\\Temp\\|\\tmp\\|AppData\\Local\\Temp') {
            $permanentDest = Join-Path $programData "start-backend-service.bat"
            Copy-Item -Path $tempBat -Destination $permanentDest -Force
            $launcherBat = $permanentDest
            Log-Message "Copied start-backend-service.bat from transient Temp to permanent location: $launcherBat"
        } else {
            $launcherBat = $tempBat
        }
    } else {
        $launcherBat = Join-Path $InstallDir "resources\installer\backend\start-backend-service.bat"
    }
}

Log-Message "================================================================="
Log-Message "HitzQMS -- Unattended Backend Task & Firewall Provisioning"
Log-Message "================================================================="
Log-Message "  Scheduled Task: $TaskName"
Log-Message "  Install Dir:    $InstallDir"
Log-Message "  Launcher:       $launcherBat"
Log-Message "  Identity:       NT AUTHORITY\SYSTEM"
Log-Message "-----------------------------------------------------------------"

# -----------------------------------------------------------------------------
# 1. Automatic Backend Port Selection (Prefer 5000, Bounded Range 5200..5215)
# -----------------------------------------------------------------------------
function Test-PortBindable([int]$testPort) {
    $conn = Get-NetTCPConnection -LocalPort $testPort -State Listen -ErrorAction SilentlyContinue
    if ($conn) {
        $ownerPid = $conn.OwningProcess[0]
        $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
        return @{
            IsAvailable = $false
            OwnerPid    = $ownerPid
            OwnerName   = if ($proc) { $proc.ProcessName } else { "Unknown" }
        }
    }

    $tcpListener = $null
    try {
        $anyIp = [System.Net.IPAddress]::Any
        $tcpListener = [System.Net.Sockets.TcpListener]::new($anyIp, $testPort)
        $tcpListener.Server.SetSocketOption([System.Net.Sockets.SocketOptionLevel]::Socket, [System.Net.Sockets.SocketOptionName]::ReuseAddress, $false)
        $tcpListener.Start()
        return @{ IsAvailable = $true; OwnerPid = $null; OwnerName = $null }
    } catch {
        return @{ IsAvailable = $false; OwnerPid = $null; OwnerName = "BindException" }
    } finally {
        if ($tcpListener) { try { $tcpListener.Stop() } catch {} }
    }
}

$SelectedHttpPort = $null
$boundedHttpRange = 5200..5215

# Read existing configured port from qms-runtime.json if available
$existingHttpPort = $null
if (Test-Path $RuntimeConfigPath) {
    try {
        $rtData = Get-Content $RuntimeConfigPath -Raw | ConvertFrom-Json
        if ($rtData -and $rtData.serverPort) {
            $parsedPort = [int]$rtData.serverPort
            if ($parsedPort -ne 5000 -and $parsedPort -ne 5100) {
                $existingHttpPort = $parsedPort
            }
        }
    } catch {}
}

if ($existingHttpPort) {
    $check = Test-PortBindable $existingHttpPort
    if ($check.IsAvailable) {
        $SelectedHttpPort = $existingHttpPort
        Log-Message "Preserving existing stable configured backend port: $SelectedHttpPort"
    } else {
        # Check if already in use by existing QMS backend process
        $proc = Get-Process -Id $check.OwnerPid -ErrorAction SilentlyContinue
        $ownerCmd = ''
        try {
            $ownerProc = Get-CimInstance Win32_Process -Filter "ProcessId = $($check.OwnerPid)" -ErrorAction SilentlyContinue
            if ($ownerProc -and $ownerProc.CommandLine) { $ownerCmd = $ownerProc.CommandLine }
        } catch {}
        $foreignRuntime = $ownerCmd -match '\.lahore-dev|\.peshawar-dev|\\ProgramData\\HospitalQMS\\'
        if (-not $foreignRuntime -and $proc -and ($proc.ProcessName -match "node" -or $proc.ProcessName -match "Hospital-QMS")) {
            $SelectedHttpPort = $existingHttpPort
            Log-Message "Port $existingHttpPort in use by existing QMS backend process (reusing)."
        } elseif ($foreignRuntime) {
            Log-Message "Port $existingHttpPort belongs to another installation or development runtime. Selecting a different HitzQMS HTTP port."
        }
    }
}

if (-not $SelectedHttpPort -and $HttpPort -gt 0 -and $HttpPort -ne 5000 -and $HttpPort -ne 5100) {
    $check = Test-PortBindable $HttpPort
    if ($check.IsAvailable) { $SelectedHttpPort = $HttpPort }
}

if (-not $SelectedHttpPort) {
    Log-Message "Scanning bounded HTTP port range (5200..5215)..."
    foreach ($candidate in $boundedHttpRange) {
        $check = Test-PortBindable $candidate
        if ($check.IsAvailable) {
            $SelectedHttpPort = $candidate
            Log-Message "Selected available backend port: $SelectedHttpPort"
            break
        } else {
            Log-Message "Port $candidate occupied by process '$($check.OwnerName)' (PID $($check.OwnerPid)). Trying next..."
        }
    }
}

if (-not $SelectedHttpPort) {
    $SelectedHttpPort = 5200
    Log-Message "Defaulting backend port to $SelectedHttpPort"
}

# Update qms-runtime.json with selected backend port
try {
    $runtimeObj = $null
    if (Test-Path $RuntimeConfigPath) {
        $runtimeObj = Get-Content $RuntimeConfigPath -Raw | ConvertFrom-Json
    }
    $detectedLanIp = "127.0.0.1"
    if (Get-Command Get-QmsLanIPv4 -ErrorAction SilentlyContinue) {
        try { $detectedLanIp = Get-QmsLanIPv4 } catch { $detectedLanIp = "127.0.0.1" }
    }
    $detectedDbPort = 5435
    if (Get-Command Resolve-QmsDatabasePort -ErrorAction SilentlyContinue) {
        try { $detectedDbPort = Resolve-QmsDatabasePort -RuntimePath $RuntimeConfigPath } catch { $detectedDbPort = 5435 }
    }

    if (-not $runtimeObj) {
        $runtimeObj = [ordered]@{
            role           = "server"
            serverPort     = $SelectedHttpPort
            databasePort   = $detectedDbPort
            serverHost     = "127.0.0.1"
            serverUrl      = "http://127.0.0.1:$SelectedHttpPort"
            serverIP       = $detectedLanIp
            lanUrl         = "http://${detectedLanIp}:$SelectedHttpPort"
            setupCompleted = $false
        }
    } else {
        $newRuntime = [ordered]@{}
        if ($runtimeObj -is [System.Management.Automation.PSCustomObject]) {
            foreach ($prop in $runtimeObj.PSObject.Properties) {
                $newRuntime[$prop.Name] = $prop.Value
            }
        } elseif ($runtimeObj -is [System.Collections.IDictionary]) {
            foreach ($key in $runtimeObj.Keys) {
                $newRuntime[$key] = $runtimeObj[$key]
            }
        }
        $newRuntime["serverPort"] = $SelectedHttpPort
        $newRuntime["serverUrl"] = "http://127.0.0.1:$SelectedHttpPort"
        if (-not $newRuntime["databasePort"]) { $newRuntime["databasePort"] = $detectedDbPort }
        $newRuntime["serverIP"] = $detectedLanIp
        $newRuntime["lanUrl"] = "http://${detectedLanIp}:$SelectedHttpPort"
        if (-not $newRuntime["serverHost"]) { $newRuntime["serverHost"] = "127.0.0.1" }
        $runtimeObj = $newRuntime
    }
    if (Get-Command Write-QmsUtf8NoBom -ErrorAction SilentlyContinue) {
        Write-QmsUtf8NoBom -Path $RuntimeConfigPath -Content ($runtimeObj | ConvertTo-Json -Depth 4)
    } else {
        $utf8 = New-Object System.Text.UTF8Encoding $false
        [System.IO.File]::WriteAllText($RuntimeConfigPath, ($runtimeObj | ConvertTo-Json -Depth 4), $utf8)
    }
    Log-Message "Updated runtime configuration with serverPort: $SelectedHttpPort"
} catch {
    Log-Message "Could not update $($RuntimeConfigPath): $_" -IsWarning
}

# -----------------------------------------------------------------------------
# 2. Configure Windows Firewall for Selected Backend Port
# -----------------------------------------------------------------------------
Log-Message "Configuring Windows Firewall for the HitzQMS backend on port $SelectedHttpPort..."
$ruleName = "HitzQMS Backend (Port $SelectedHttpPort)"
try {
    Remove-NetFirewallRule -DisplayName "HitzQMS Backend*" -ErrorAction SilentlyContinue | Out-Null
} catch {}

$firewallConfigured = $false
try {
    # Create narrowly scoped inbound firewall rule on Domain and Private profiles
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -LocalPort $SelectedHttpPort `
        -Protocol TCP `
        -Action Allow `
        -Profile Domain,Private `
        -Description "Allows counter terminals, kiosk displays, and LAN client workstations to access the HitzQMS server." `
        -ErrorAction Stop | Out-Null
    $firewallConfigured = $true
    Log-Message "Windows Firewall inbound rule created for port $SelectedHttpPort on Domain/Private profiles."
} catch {
    Log-Message "PowerShell New-NetFirewallRule note: $_. Falling back to netsh advfirewall..." -IsWarning
    try {
        & netsh.exe advfirewall firewall delete rule name="$ruleName" 2>&1 | Out-Null
        & netsh.exe advfirewall firewall add rule name="$ruleName" dir=in action=allow protocol=TCP localport=$SelectedHttpPort profile=private,domain 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            $firewallConfigured = $true
            Log-Message "Windows Firewall configured via netsh for port $SelectedHttpPort."
        }
    } catch {
        Log-Message "Firewall setup warning: $_" -IsWarning
    }
}

if (-not $firewallConfigured) {
    Log-Message "Warning: Windows Firewall rule for port $SelectedHttpPort could not be automatically registered. LAN clients may need manual firewall allowance." -IsWarning
}

# -----------------------------------------------------------------------------
# 3. Register Scheduled Task with AtStartup Trigger (NT AUTHORITY\SYSTEM)
# -----------------------------------------------------------------------------
try {
    & schtasks.exe /query /tn "$TaskName" 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Log-Message "Stopping and removing existing scheduled task '$TaskName'..."
        & schtasks.exe /end /tn "$TaskName" 2>&1 | Out-Null
        & schtasks.exe /delete /tn "$TaskName" /f 2>&1 | Out-Null
    }
} catch {}

# Cleanly stop any prior wrapper loop (cmd.exe start-backend-service.bat) or backend process
# strictly owned by this installation root or ProgramData directory before starting the new task.
try {
    $priorProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $cmd = if ($_.CommandLine) { $_.CommandLine.ToLowerInvariant().Replace('/', '\') } else { '' }
        $ex = if ($_.ExecutablePath) { $_.ExecutablePath.ToLowerInvariant().Replace('/', '\') } else { '' }
        $isInstallRef = $cmd.Contains($script:InstallRootNorm + '\') -or (Test-QmsPathUnderInstallRoot $ex)
        $isDataRef = $cmd.Contains($script:ProgramDataNorm + '\')
        $isBackendCmd = ($cmd -match 'backend\\server\.js') -or ($cmd -match 'start-backend-service\.bat')
        ($isInstallRef -or $isDataRef) -and $isBackendCmd
    }
    foreach ($pp in @($priorProcs)) {
        Log-Message "Stopping prior HitzQMS backend/wrapper PID $($pp.ProcessId) ($($pp.Name)) before re-registration..."
        Stop-Process -Id $pp.ProcessId -Force -ErrorAction SilentlyContinue
    }
} catch {
    Log-Message "Note while stopping prior wrapper loops: $_" -IsWarning
}

$taskRegistered = $false
try {
    $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$launcherBat`"" -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew
    
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    $taskRegistered = $true
    Log-Message "Registered Scheduled Task '$TaskName' via PowerShell ScheduledTasks module (ExecutionTimeLimit: None)."
} catch {
    Log-Message "PowerShell Register-ScheduledTask note: $_. Falling back to schtasks.exe..." -IsWarning
}

if (-not $taskRegistered) {
    try {
        $cmdStr = "cmd.exe /c `"$launcherBat`""
        & schtasks.exe /create /tn "$TaskName" /tr "$cmdStr" /sc ONSTART /ru "NT AUTHORITY\SYSTEM" /rl HIGHEST /f 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            $taskRegistered = $true
            # Remove execution time limit from XML definition to ensure no 72-hour cutoff
            try {
                $xmlPath = "$env:TEMP\$TaskName.xml"
                & schtasks.exe /query /tn "$TaskName" /xml > "$xmlPath" 2>&1
                if (Test-Path $xmlPath) {
                    $xmlContent = Get-Content $xmlPath -Raw
                    $xmlContent = $xmlContent -replace '<ExecutionTimeLimit>PT\d+H</ExecutionTimeLimit>', '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'
                    Set-Content -Path $xmlPath -Value $xmlContent -Encoding Unicode
                    & schtasks.exe /create /tn "$TaskName" /xml "$xmlPath" /ru "NT AUTHORITY\SYSTEM" /f 2>&1 | Out-Null
                    Remove-Item $xmlPath -Force -ErrorAction SilentlyContinue
                }
            } catch {}
            Log-Message "Registered Scheduled Task '$TaskName' via schtasks.exe with /sc ONSTART and indefinite execution."
        }
    } catch {
        Log-Message "Could not register task via schtasks.exe: $_" -IsWarning
    }
}

if (-not $taskRegistered) {
    $fatal = "Failed to register backend scheduled task '$TaskName'. Background service will not start automatically on boot."
    Log-Message $fatal -IsError
    throw $fatal
}

# -----------------------------------------------------------------------------
# 4. Assign Security ACLs to Scripts and Credentials
# -----------------------------------------------------------------------------
# Protect launcher script from unauthorized modification (SYSTEM & Admins only)
if (Test-Path $launcherBat) {
    try {
        & icacls.exe "$launcherBat" /inheritance:d 2>&1 | Out-Null
        & icacls.exe "$launcherBat" /remove:g "BUILTIN\Users" "NT AUTHORITY\Authenticated Users" "Users" "Authenticated Users" "Everyone" 2>&1 | Out-Null
        & icacls.exe "$launcherBat" /grant:r "SYSTEM:(F)" "BUILTIN\Administrators:(F)" 2>&1 | Out-Null
        Log-Message "Secured backend launcher script with least-privilege permissions."
    } catch {
        Log-Message "Note securing launcher script: $_" -IsWarning
    }
}

$credsPath = Join-Path $programData "credentials.json"
if (Test-Path $credsPath) {
    try {
        & icacls.exe "$credsPath" /grant:r "SYSTEM:(F)" "BUILTIN\Administrators:(F)" 2>&1 | Out-Null
        Log-Message "Granted full control on $credsPath to scheduled task identity (SYSTEM)."
    } catch {
        Log-Message "Could not update ACL on $($credsPath): $_" -IsWarning
    }
}

# Ensure DPAPI vault directory exists and is strictly owned by SYSTEM & Administrators.
# Never overwrite, delete, or alter existing vault files (preserves branch credentials on upgrade).
$vaultDir = Join-Path $programData "vault"
try {
    if (-not (Test-Path $vaultDir)) {
        New-Item -ItemType Directory -Force -Path $vaultDir | Out-Null
    }
    & icacls.exe "$vaultDir" /inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 2>&1 | Out-Null
    Log-Message "Secured DPAPI vault directory $vaultDir (SYSTEM and Administrators only; existing credentials preserved)."
} catch {
    Log-Message "Note securing vault directory $($vaultDir): $_" -IsWarning
}

# Preserve existing .env (including QMS_DISABLE_CLOUD_SYNC=0) and ensure SYSTEM can read/update it.
$envFilePath = Join-Path $programData ".env"
if (Test-Path $envFilePath) {
    try {
        & icacls.exe "$envFilePath" /grant:r "SYSTEM:(F)" "BUILTIN\Administrators:(F)" 2>&1 | Out-Null
        Log-Message "Preserved existing runtime environment file $envFilePath (SYSTEM & Administrators access verified)."
    } catch {
        Log-Message "Note updating ACL on $($envFilePath): $_" -IsWarning
    }
}

# Ensure SYSTEM has full access to runtime ProgramData directories (uploads, manual_tickets, logs)
foreach ($subDir in @("uploads", "manual_tickets", "media-processing")) {
    $subPath = Join-Path $programData $subDir
    try {
        if (-not (Test-Path $subPath)) { New-Item -ItemType Directory -Force -Path $subPath | Out-Null }
        & icacls.exe "$subPath" /grant "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 2>&1 | Out-Null
    } catch {}
}

# -----------------------------------------------------------------------------
# 5. UDP discovery firewall (41234) — LocalSubnet, Domain/Private
# -----------------------------------------------------------------------------
$discoveryPort = 41234
$udpRuleName = "HitzQMS LAN Discovery (UDP $discoveryPort)"
try {
    Remove-NetFirewallRule -DisplayName "HitzQMS LAN Discovery*" -ErrorAction SilentlyContinue | Out-Null
} catch {}
try {
    New-NetFirewallRule `
        -DisplayName $udpRuleName `
        -Direction Inbound `
        -LocalPort $discoveryPort `
        -Protocol UDP `
        -Action Allow `
        -Profile Domain,Private `
        -RemoteAddress LocalSubnet `
        -Description "UDP discovery for HitzQMS workstations locating the Main Server on the LAN." `
        -ErrorAction Stop | Out-Null
    Log-Message "Windows Firewall UDP discovery rule created for port $discoveryPort (Domain/Private, LocalSubnet)."
} catch {
    Log-Message "UDP discovery firewall rule note: $_" -IsWarning
    try {
        & netsh.exe advfirewall firewall add rule name="$udpRuleName" dir=in action=allow protocol=UDP localport=$discoveryPort profile=private,domain remoteip=localsubnet 2>&1 | Out-Null
    } catch {}
}

# Narrow TCP rule to LocalSubnet when possible (re-create with RemoteAddress)
try {
    Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Out-Null
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -LocalPort $SelectedHttpPort `
        -Protocol TCP `
        -Action Allow `
        -Profile Domain,Private `
        -RemoteAddress LocalSubnet `
        -Description "Allows LAN QMS workstations to reach HitzQMS HTTP/Socket.IO (LocalSubnet)." `
        -ErrorAction Stop | Out-Null
    Log-Message "Windows Firewall TCP rule refreshed for port $SelectedHttpPort (Domain/Private, LocalSubnet)."
} catch {
    Log-Message "TCP LocalSubnet refresh note: $_" -IsWarning
}

# -----------------------------------------------------------------------------
# 6. Start Scheduled Task & Verify Backend Health (blocking readiness gate)
# -----------------------------------------------------------------------------
# Stop prior HitzQMS backend listeners on the selected port so health reflects THIS install.
try {
    $listeners = Get-NetTCPConnection -LocalPort $SelectedHttpPort -State Listen -ErrorAction SilentlyContinue
    foreach ($l in @($listeners)) {
        $op = Get-CimInstance Win32_Process -Filter "ProcessId = $($l.OwningProcess)" -ErrorAction SilentlyContinue
        if (-not $op) { continue }
        $cmd = if ($op.CommandLine) { $op.CommandLine.ToLower().Replace('/', '\') } else { '' }
        $ex = if ($op.ExecutablePath) { $op.ExecutablePath.ToLower().Replace('/', '\') } else { '' }
        $isInstallRootReferenced = $cmd.Contains($script:InstallRootNorm + '\') -or (Test-QmsPathUnderInstallRoot $ex)
        $isDataReferenced = $cmd.Contains($script:ProgramDataNorm + '\')
        $isBackendCommand = ($cmd -match 'backend\\server\.js') -or ($cmd -match 'start-backend-service\.bat')
        $isOurQms = (($isInstallRootReferenced -or $isDataReferenced) -and $isBackendCommand)
        if ($isOurQms) {
            Log-Message "Stopping prior HitzQMS backend PID $($l.OwningProcess) on port $SelectedHttpPort before readiness gate..."
            Stop-Process -Id $l.OwningProcess -Force -ErrorAction SilentlyContinue
        } else {
            Log-Message "Preserving unrelated process PID $($l.OwningProcess) on port $SelectedHttpPort."
        }
    }
} catch {
    Log-Message "Note while clearing prior QMS listeners: $_" -IsWarning
}

try {
    & schtasks.exe /run /tn "$TaskName" 2>&1 | Out-Null
    Log-Message "Initiated startup run for scheduled task '$TaskName'."
} catch {
    Log-Message "Could not immediately run task '$TaskName': $_" -IsWarning
}

if (Get-Command Invoke-QmsPostgresReady -ErrorAction SilentlyContinue) {
    try {
        $pgReady = Invoke-QmsPostgresReady -HttpPort $SelectedHttpPort -RuntimePath $RuntimeConfigPath -CredentialsPath $credsPath -ServiceName $ServiceName -LogPath $LogPath
        if ($pgReady.Listening) {
            Log-Message "Local PostgreSQL is accepting connections on 127.0.0.1:$($pgReady.Port). Advertised LAN address: $($pgReady.LanIp):$SelectedHttpPort"
        } else {
            Log-Message "Local PostgreSQL was not yet accepting connections on the detected port. Health gate will confirm." -IsWarning
        }
    } catch {
        Log-Message "PostgreSQL readiness check note: $_" -IsWarning
    }
}

$healthUrl = "http://127.0.0.1:$SelectedHttpPort/api/health"
$healthDeadline = (Get-Date).AddSeconds(90)
$healthOk = $false
$lastHealthError = ''
Log-Message "Waiting for backend readiness at $healthUrl (up to 90s)..."
while ((Get-Date) -lt $healthDeadline) {
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3 -ErrorAction Stop
        $dbOk = $false
        if ($resp.db -and ($resp.db.connected -eq $true)) { $dbOk = $true }
        elseif ($resp.databaseStatus -eq 'CONNECTED') { $dbOk = $true }
        elseif ($resp.database -eq 'Connected') { $dbOk = $true }
        elseif ($resp.status -eq 'ok') { $dbOk = $true }
        if ($resp -and ($resp.service -eq 'HitzQMS' -or $resp.app -eq 'hospital-qms') -and $dbOk) {
            $healthOk = $true
            Log-Message "Backend health OK: version=$($resp.version) port=$SelectedHttpPort dbConnected=true"
            break
        }
        $lastHealthError = "health responded but database not connected (status=$($resp.status))"
    } catch {
        $lastHealthError = $_.Exception.Message
    }
    Start-Sleep -Seconds 2
}

if (-not $healthOk) {
    $fatal = "Backend readiness gate FAILED: $healthUrl did not report healthy HitzQMS + database within 90s. Last error: $lastHealthError. Existing database was NOT deleted."
    Log-Message $fatal -IsError
    throw $fatal
}

Log-Message "================================================================="
Log-Message "Backend Scheduled Task '$TaskName' configured on port $SelectedHttpPort and health-verified!"
Log-Message "================================================================="
exit 0
