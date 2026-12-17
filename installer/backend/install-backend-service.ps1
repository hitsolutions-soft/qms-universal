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
    # Log of THIS installer script. It used to be backend-service.log, which is also the backend's
    # own log: the failure diagnostic then "tailed" the installer's own lines and never showed why
    # the backend died. When given backend-service.log, the installer log moves to backend-install.log.
    [string]$LogPath = "C:\ProgramData\HitzQMS\backend-install.log",
    # The backend's own log (written by start-backend-service.bat and server.js).
    [string]$BackendLogPath = "",
    # Fresh Isolated Environment identity (iso-YYYYMMDD-hex). Empty = default installation.
    # When set: the task launches the backend for that instance only, HTTP ports come from
    # HttpPortRangeStart..HttpPortRangeEnd, and only this instance's firewall rules are touched.
    [string]$InstanceId = "",
    [int]$HttpPortRangeStart = 5200,
    [int]$HttpPortRangeEnd = 5215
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

if (-not $BackendLogPath) { $BackendLogPath = Join-Path $programData "backend-service.log" }
try {
    if ([System.IO.Path]::GetFullPath($LogPath) -ieq [System.IO.Path]::GetFullPath($BackendLogPath)) {
        $LogPath = Join-Path $programData "backend-install.log"
    }
} catch {}
# cmd.exe's own stdout/stderr for the scheduled task (batch syntax errors, missing files) - the
# launcher cannot log those itself because cmd aborts before the first echo runs.
$script:LauncherLog = Join-Path $programData "backend-launcher.log"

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
if ($InstanceId -and $InstanceId -cnotmatch '^iso-[0-9]{8}-[0-9a-f]{6,12}$') {
    throw "Invalid HitzQMS instance id '$InstanceId'."
}
if ($HttpPortRangeStart -lt 1024 -or $HttpPortRangeEnd -gt 65535 -or $HttpPortRangeEnd -lt $HttpPortRangeStart) {
    throw "Invalid HTTP port range $HttpPortRangeStart..$HttpPortRangeEnd."
}
# Firewall rule names are scoped per installation identity so an isolated install never
# removes or rewrites the rules of another installation (and vice versa).
# Isolated names deliberately do not start with "HitzQMS Backend": even an older uninstaller's
# "HitzQMS Backend*" wildcard cannot match them. No [ ] (wildcard syntax) in rule names.
$script:FirewallTcpPrefix = if ($InstanceId) { "HitzQMS-Isolated $InstanceId Backend" } else { "HitzQMS Backend" }
$script:FirewallUdpPrefix = if ($InstanceId) { "HitzQMS-Isolated $InstanceId LAN Discovery" } else { "HitzQMS LAN Discovery" }
$script:ExpectedInstallationId = if ($InstanceId) { $InstanceId } else { "" }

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
    (Join-Path $InstallDir "installer\backend\start-backend-service.bat"),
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
Log-Message "  Installation:   $(if ($InstanceId) { $InstanceId } else { 'default' }) (HTTP range $HttpPortRangeStart..$HttpPortRangeEnd)"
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
$boundedHttpRange = $HttpPortRangeStart..$HttpPortRangeEnd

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
        $foreignRuntime = $ownerCmd -match '\.lahore-dev|\.peshawar-dev|\.qms-dev|\\ProgramData\\HospitalQMS\\'
        $isQmsBackendCmd = $ownerCmd -match 'backend\\server\.js|start-backend-service\.bat'
        if (-not $foreignRuntime -and $isQmsBackendCmd -and $proc -and ($proc.ProcessName -match "node" -or $proc.ProcessName -match "Hospital-QMS")) {
            $SelectedHttpPort = $existingHttpPort
            Log-Message "Port $existingHttpPort in use by existing QMS backend process (reusing)."
        } elseif ($foreignRuntime) {
            Log-Message "Port $existingHttpPort belongs to another installation or development runtime. Selecting a different HitzQMS HTTP port."
        }
    }
}

if ($SelectedHttpPort -and $InstanceId -and ($SelectedHttpPort -lt $HttpPortRangeStart -or $SelectedHttpPort -gt $HttpPortRangeEnd)) {
    Log-Message "Ignoring saved port $($SelectedHttpPort): outside this isolated instance's range $HttpPortRangeStart..$HttpPortRangeEnd."
    $SelectedHttpPort = $null
}

if (-not $SelectedHttpPort -and $HttpPort -gt 0 -and $HttpPort -ne 5000 -and $HttpPort -ne 5100 -and (-not $InstanceId -or ($HttpPort -ge $HttpPortRangeStart -and $HttpPort -le $HttpPortRangeEnd))) {
    $check = Test-PortBindable $HttpPort
    if ($check.IsAvailable) { $SelectedHttpPort = $HttpPort }
}

if (-not $SelectedHttpPort) {
    Log-Message "Scanning bounded HTTP port range ($HttpPortRangeStart..$HttpPortRangeEnd)..."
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
    if ($InstanceId) {
        throw "No free HTTP port in $HttpPortRangeStart..$HttpPortRangeEnd for isolated instance $InstanceId. Nothing of another installation was changed."
    }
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
    $earlyCredsPath = Join-Path $programData "credentials.json"
    if (Get-Command Resolve-QmsDatabasePort -ErrorAction SilentlyContinue) {
        try {
            $detectedDbPort = Resolve-QmsDatabasePort -RuntimePath $RuntimeConfigPath -CredentialsPath $earlyCredsPath -ServiceName $ServiceName
        } catch {
            $detectedDbPort = 5435
        }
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
$ruleName = "$($script:FirewallTcpPrefix) (Port $SelectedHttpPort)"
try {
    Remove-NetFirewallRule -DisplayName "$($script:FirewallTcpPrefix)*" -ErrorAction SilentlyContinue | Out-Null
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
# belonging to this installation root, ProgramData directory, or a prior Universal/Hospital-QMS install
# (strictly excluding isolated dev runtimes and Branch 1 C:\ProgramData\HospitalQMS).
function Stop-QmsProcessTree {
    param([int]$RootPid)
    if ($RootPid -le 0) { return }
    try {
        $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId = {0}" -f $RootPid) -ErrorAction SilentlyContinue)
        foreach ($child in $children) {
            Stop-QmsProcessTree -RootPid ([int]$child.ProcessId)
        }
    } catch {}
    Stop-Process -Id $RootPid -Force -ErrorAction SilentlyContinue
}

function Test-IsStoppableUniversalBackendProcess {
    param($ProcObj)
    if (-not $ProcObj) { return $false }
    $cmd = if ($ProcObj.CommandLine) { $ProcObj.CommandLine.ToLowerInvariant().Replace('/', '\') } else { '' }
    $ex = if ($ProcObj.ExecutablePath) { $ProcObj.ExecutablePath.ToLowerInvariant().Replace('/', '\') } else { '' }
    if ($cmd -match '\.lahore-dev|\.peshawar-dev|\.qms-dev|\\programdata\\hospitalqms\\') { return $false }
    $isBackendCmd = ($cmd -match 'backend\\server\.js') -or ($cmd -match 'start-backend-service\.bat')
    if (-not $isBackendCmd) { return $false }
    $isInstallRef = $cmd.Contains($script:InstallRootNorm + '\') -or (Test-QmsPathUnderInstallRoot $ex)
    $isDataRef = $cmd.Contains($script:ProgramDataNorm + '\')
    $isKnownProdDir = $cmd.Contains('c:\program files\hitzqms\') -or
        $cmd.Contains('c:\program files\hospital-qms\') -or
        $ex.StartsWith('c:\program files\hitzqms\') -or
        $ex.StartsWith('c:\program files\hospital-qms\')
    return ($isInstallRef -or $isDataRef -or $isKnownProdDir)
}

try {
    $priorProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        Test-IsStoppableUniversalBackendProcess $_
    }
    foreach ($pp in @($priorProcs)) {
        Log-Message "Stopping prior HitzQMS backend/wrapper PID $($pp.ProcessId) ($($pp.Name)) before re-registration..."
        Stop-QmsProcessTree -RootPid ([int]$pp.ProcessId)
    }
} catch {
    Log-Message "Note while stopping prior wrapper loops: $_" -IsWarning
}

# -----------------------------------------------------------------------------
# Launcher dry run: prove the launcher parses and finds every file BEFORE it becomes a SYSTEM
# task. v2.0.2 shipped a launcher with a batch syntax error; the task exited 255 with no log line
# and the installer waited 90 s for a backend that could never start.
# -----------------------------------------------------------------------------
function Invoke-QmsLauncherDryRun {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot "System32\cmd.exe"
    $psi.Arguments = if ($InstanceId) { "/d /c `"`"$launcherBat`" $InstanceId`"" } else { "/d /c `"`"$launcherBat`"`"" }
    $psi.WorkingDirectory = $InstallDir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables["QMS_LAUNCHER_DRYRUN"] = "1"
    if (-not $InstanceId) {
        $psi.EnvironmentVariables["QMS_PROGRAMDATA_DIR"] = $programData
        $psi.EnvironmentVariables["QMS_PG_SERVICE_NAME"] = $ServiceName
    }
    $p = [System.Diagnostics.Process]::Start($psi)
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(60000)) {
        try { $p.Kill() } catch {}
        return [pscustomobject]@{ Ok = $false; ExitCode = -1; Output = "launcher dry run timed out after 60 s" }
    }
    $p.WaitForExit()
    $text = (($outTask.Result + "`n" + $errTask.Result).Trim())
    return [pscustomobject]@{
        Ok       = ($p.ExitCode -eq 0 -and $text -match 'QMS_LAUNCHER_DRYRUN_OK')
        ExitCode = $p.ExitCode
        Output   = $text
    }
}

$dry = Invoke-QmsLauncherDryRun
if (-not $dry.Ok) {
    $fatal = "Backend launcher check FAILED before registering the scheduled task: '$launcherBat' exited $($dry.ExitCode). Launcher output: $($dry.Output). The launcher must be repaired or reinstalled; the database was not touched. Full log: $LogPath"
    Log-Message $fatal -IsError
    throw $fatal
}
Log-Message "Backend launcher dry run passed ($($dry.Output))."

$taskRegistered = $false
try {
    # Isolated instance: the launcher receives the instance id and pins QMS_INSTANCE_ID.
    # cmd.exe's own output goes to backend-launcher.log so a launcher that dies before its first
    # echo (syntax error, missing file) still leaves the real error on disk.
    $taskArgument = if ($InstanceId) { "/d /c `"`"$launcherBat`" $InstanceId >> `"$($script:LauncherLog)`" 2>&1`"" } else { "/d /c `"`"$launcherBat`" >> `"$($script:LauncherLog)`" 2>&1`"" }
    $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $taskArgument -WorkingDirectory $InstallDir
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
        $cmdStr = if ($InstanceId) { "cmd.exe /d /c `"`"$launcherBat`" $InstanceId >> `"$($script:LauncherLog)`" 2>&1`"" } else { "cmd.exe /d /c `"`"$launcherBat`" >> `"$($script:LauncherLog)`" 2>&1`"" }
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

# Ensure SYSTEM & Administrators have full control on ProgramData root and runtime directories
# (vault/ and sync-state/ retain /inheritance:r so Users NEVER inherit access into protected security state).
try {
    & icacls.exe "$programData" /grant "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 2>&1 | Out-Null
    if (Test-Path $RuntimeConfigPath) {
        & icacls.exe "$RuntimeConfigPath" /grant "SYSTEM:(F)" "BUILTIN\Administrators:(F)" 2>&1 | Out-Null
    }
} catch {
    Log-Message "Note updating root ACL on $($programData): $_" -IsWarning
}

$syncStateDir = Join-Path $programData "sync-state"
if (Test-Path $syncStateDir) {
    try {
        & icacls.exe "$syncStateDir" /inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 2>&1 | Out-Null
        Log-Message "Verified protected ACL on $syncStateDir (SYSTEM and Administrators only)."
    } catch {
        Log-Message "Note securing sync-state directory $($syncStateDir): $_" -IsWarning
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
$udpRuleName = "$($script:FirewallUdpPrefix) (UDP $discoveryPort)"
try {
    Remove-NetFirewallRule -DisplayName "$($script:FirewallUdpPrefix)*" -ErrorAction SilentlyContinue | Out-Null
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
# Stop prior HitzQMS backend listeners on the selected port and wait for release
# so the health gate strictly verifies THIS newly registered SYSTEM backend task.
try {
    $listeners = Get-NetTCPConnection -LocalPort $SelectedHttpPort -State Listen -ErrorAction SilentlyContinue
    $stoppedAny = $false
    foreach ($l in @($listeners)) {
        $op = Get-CimInstance Win32_Process -Filter "ProcessId = $($l.OwningProcess)" -ErrorAction SilentlyContinue
        if (-not $op) { continue }
        if (Test-IsStoppableUniversalBackendProcess $op) {
            Log-Message "Stopping prior HitzQMS backend PID $($l.OwningProcess) ($($op.Name)) on port $SelectedHttpPort before readiness gate..."
            Stop-QmsProcessTree -RootPid ([int]$l.OwningProcess)
            $stoppedAny = $true
        } else {
            Log-Message "Preserving unrelated process PID $($l.OwningProcess) ($($op.Name)) on port $SelectedHttpPort."
        }
    }
    if ($stoppedAny) {
        $releaseDeadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $releaseDeadline) {
            $portCheck = Test-PortBindable $SelectedHttpPort
            if ($portCheck.IsAvailable) {
                Log-Message "Confirmed port $SelectedHttpPort is released and ready for '$TaskName'."
                break
            }
            Start-Sleep -Milliseconds 300
        }
    }
} catch {
    Log-Message "Note while clearing prior QMS listeners: $_" -IsWarning
}

# Verify local PostgreSQL is ready BEFORE launching the scheduled task to avoid concurrent
# writes to qms-runtime.json / backend-service.log between installer and start-backend-service.bat.
if (Get-Command Invoke-QmsPostgresReady -ErrorAction SilentlyContinue) {
    try {
        $pgReady = Invoke-QmsPostgresReady -HttpPort $SelectedHttpPort -RuntimePath $RuntimeConfigPath -CredentialsPath $credsPath -ServiceName $ServiceName -LogPath $LogPath -MaxWaitSeconds 30
        if ($pgReady.Listening) {
            Log-Message "Local PostgreSQL is accepting connections on 127.0.0.1:$($pgReady.Port). Advertised LAN address: $($pgReady.LanIp):$SelectedHttpPort"
        } else {
            Log-Message "Local PostgreSQL was not yet accepting connections on port $($pgReady.Port). Starting backend task; health gate will verify recovery or surface failure." -IsWarning
        }
    } catch {
        Log-Message "PostgreSQL readiness check note: $_" -IsWarning
    }
}

$taskStartTriggered = $false
try {
    $runOut = & schtasks.exe /run /tn "$TaskName" 2>&1
    if ($LASTEXITCODE -eq 0) {
        $taskStartTriggered = $true
        Log-Message "Initiated startup run for scheduled task '$TaskName'."
    } else {
        Log-Message "schtasks /run returned exit=$LASTEXITCODE ($(Redact-Secrets ($runOut | Out-String).Trim())). Falling back to Start-ScheduledTask..." -IsWarning
    }
} catch {
    Log-Message "Could not run task '$TaskName' via schtasks: $_. Falling back to Start-ScheduledTask..." -IsWarning
}

if (-not $taskStartTriggered) {
    try {
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
        $taskStartTriggered = $true
        Log-Message "Initiated startup run for scheduled task '$TaskName' via Start-ScheduledTask."
    } catch {
        $fatal = "Failed to start scheduled task '$TaskName': $($_.Exception.Message). Existing database was NOT deleted."
        Log-Message $fatal -IsError
        throw $fatal
    }
}

function Invoke-QmsHealthProbe {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [int]$TimeoutMs = 4000
    )
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'GET'
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.KeepAlive = $false
    $httpResp = $null
    try {
        $httpResp = [System.Net.HttpWebResponse]$req.GetResponse()
        $statusCode = [int]$httpResp.StatusCode
        $stream = $httpResp.GetResponseStream()
        $rawBody = ''
        if ($stream) {
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            try { $rawBody = $reader.ReadToEnd() } finally { $reader.Dispose() }
        }
        $parsed = $null
        if ($rawBody) { try { $parsed = $rawBody | ConvertFrom-Json } catch {} }
        return @{ Reachable = $true; StatusCode = $statusCode; Body = $parsed; RawBody = $rawBody; Error = $null }
    } catch {
        # PowerShell 5.1 wraps .NET method WebException inside MethodInvocationException.InnerException
        $we = $null
        if ($_.Exception -is [System.Net.WebException]) {
            $we = $_.Exception
        } elseif ($_.Exception -and $_.Exception.InnerException -is [System.Net.WebException]) {
            $we = $_.Exception.InnerException
        }
        if ($we -and $we.Response) {
            $errResp = $null
            try {
                $errResp = [System.Net.HttpWebResponse]$we.Response
                $statusCode = [int]$errResp.StatusCode
                $stream = $errResp.GetResponseStream()
                $rawBody = ''
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
                    try { $rawBody = $reader.ReadToEnd() } finally { $reader.Dispose() }
                }
                $parsed = $null
                if ($rawBody) { try { $parsed = $rawBody | ConvertFrom-Json } catch {} }
                return @{ Reachable = $true; StatusCode = $statusCode; Body = $parsed; RawBody = $rawBody; Error = $we.Message }
            } catch {}
            finally {
                if ($errResp) { try { $errResp.Close() } catch {} }
            }
        }
        $errMsg = if ($we) { $we.Message } else { $_.Exception.Message }
        return @{ Reachable = $false; StatusCode = 0; Body = $null; RawBody = ''; Error = $errMsg }
    } finally {
        if ($httpResp) { try { $httpResp.Close() } catch {} }
    }
}

$healthUrl = "http://127.0.0.1:$SelectedHttpPort/api/health"
$healthStartedAt = Get-Date
$healthDeadline = $healthStartedAt.AddSeconds(90)
$healthOk = $false
$lastHealthError = ''
$lastLoggedStage = ''
$lastHealthRaw = ''
$consecutiveAuthFailures = 0
$consecutiveTaskStoppedPolls = 0
$fatalMigrationCodes = @('UNSUPPORTED_NEWER_MIGRATIONS', 'MIGRATION_CHECKSUM_MISMATCH', 'MIGRATION_PRIVILEGE_ERROR', 'MIGRATION_STATE_MISSING')

Log-Message "Waiting for backend readiness at $healthUrl (up to 90s)..."
while ((Get-Date) -lt $healthDeadline) {
    $probe = Invoke-QmsHealthProbe -Url $healthUrl -TimeoutMs 4000
    $resp = $probe.Body

    if ($probe.Reachable -and $probe.StatusCode -eq 200 -and $resp) {
        $isQms = ($resp.service -eq 'HitzQMS' -or $resp.app -eq 'hospital-qms' -or $resp.productName -eq 'HitzQMS')
        if ($isQms -and $script:ExpectedInstallationId -and ([string]$resp.installationId -ne $script:ExpectedInstallationId)) {
            $lastHealthError = "Port $SelectedHttpPort answered as installation '$($resp.installationId)', expected '$($script:ExpectedInstallationId)'"
            Start-Sleep -Milliseconds 1000
            continue
        }
        $dbOk = ($resp.db -and ($resp.db.connected -eq $true)) -or ($resp.databaseStatus -eq 'CONNECTED')
        $migrationsOk = ($resp.migrationsReady -eq $true)
        $startupOk = ($null -eq $resp.startupReady) -or ($resp.startupReady -eq $true)
        if ($isQms -and $dbOk -and $migrationsOk -and $startupOk) {
            $healthOk = $true
            $appliedInfo = if ($resp.migration -and $null -ne $resp.migration.appliedCount) { "$($resp.migration.appliedCount)/$($resp.migration.totalFiles)" } else { "verified" }
            $dbPortInfo = if ($resp.db -and $resp.db.port) { $resp.db.port } else { "unknown" }
            Log-Message "Backend health OK: version=$($resp.version) port=$SelectedHttpPort dbPort=$dbPortInfo dbConnected=true migrationsReady=true migrations=$appliedInfo"
            break
        }
        $lastHealthError = "HTTP 200 returned without full readiness (status=$($resp.status), dbConnected=$dbOk, migrationsReady=$migrationsOk, startupReady=$startupOk)"
    } elseif ($probe.Reachable -and $resp) {
        $lastHealthRaw = $probe.RawBody
        $dbState = if ($resp.db -and $resp.db.state) { [string]$resp.db.state } else { [string]$resp.databaseStatus }
        $dbPort = if ($resp.db -and $resp.db.port) { [string]$resp.db.port } else { '?' }
        $dbErr = if ($resp.db -and $resp.db.lastError) { [string]$resp.db.lastError } else { '' }
        $isAuthFail = ($resp.db -and $resp.db.isAuthFailure -eq $true)
        $dbExhausted = ($resp.db -and $resp.db.retriesExhausted -eq $true)
        $migStatus = if ($resp.migration -and $resp.migration.status) { [string]$resp.migration.status } else { '' }
        $migFatalCode = if ($resp.migration -and $resp.migration.fatalCode) { [string]$resp.migration.fatalCode } else { '' }
        $migErr = if ($resp.migration -and $resp.migration.error) { [string]$resp.migration.error } else { '' }
        $migExhausted = ($resp.migration -and $resp.migration.retriesExhausted -eq $true)

        $stageKey = "$($probe.StatusCode)|$($resp.status)|$dbState|$dbPort|$isAuthFail|$migStatus|$migFatalCode"
        if ($stageKey -ne $lastLoggedStage) {
            $lastLoggedStage = $stageKey
            $detailSuffix = if ($migErr) { " migrationError=$migErr" } elseif ($dbErr) { " dbError=$dbErr" } else { '' }
            Log-Message "Backend startup status: HTTP $($probe.StatusCode) status=$($resp.status) (dbState=$dbState, dbPort=$dbPort, authFail=$isAuthFail, migration=$migStatus$detailSuffix)"
        }

        $lastHealthError = "HTTP $($probe.StatusCode) $($resp.status): $($resp.message)"
        if ($dbErr -and $lastHealthError -notlike "*$dbErr*") { $lastHealthError += " [dbError: $dbErr]" }
        if ($migErr -and $lastHealthError -notlike "*$migErr*") { $lastHealthError += " [migrationError: $migErr]" }

        # Fail fast on non-recoverable schema, auth, or exhausted migration failures (never mask behind timeout)
        if ($resp.status -eq 'incompatible_schema' -or ($migFatalCode -and ($fatalMigrationCodes -contains $migFatalCode))) {
            Log-Message "Non-recoverable schema/migration block reported by backend ($migFatalCode); aborting readiness wait immediately." -IsError
            break
        }
        if ($isAuthFail) {
            $consecutiveAuthFailures++
            if ($dbExhausted -or $consecutiveAuthFailures -ge 3) {
                Log-Message "Persistent PostgreSQL authentication failure reported by backend on port ${dbPort} ($dbErr); aborting readiness wait." -IsError
                break
            }
        } else {
            $consecutiveAuthFailures = 0
        }
        if ($resp.status -eq 'migration_failed' -and $migExhausted) {
            Log-Message "Backend startup migration retries exhausted ($migErr); aborting readiness wait." -IsError
            break
        }
    } else {
        $lastHealthError = if ($probe.Error) { $probe.Error } else { "HTTP $($probe.StatusCode) unreachable" }
        # Check if scheduled task terminated prematurely after initial 12s launch grace
        if (((Get-Date) - $healthStartedAt).TotalSeconds -ge 12) {
            try {
                $tState = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
                $tInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
                if ($tState -and $tState.State -ne 'Running' -and $tInfo -and $tInfo.LastTaskResult -ne 0 -and $tInfo.LastTaskResult -ne 267009) {
                    $consecutiveTaskStoppedPolls++
                    if ($consecutiveTaskStoppedPolls -ge 3) {
                        $lastHealthError = "Scheduled task '$TaskName' exited with LastTaskResult=$($tInfo.LastTaskResult) (State=$($tState.State)) before backend became reachable."
                        Log-Message $lastHealthError -IsError
                        break
                    }
                } else {
                    $consecutiveTaskStoppedPolls = 0
                }
            } catch {}
        }
    }
    Start-Sleep -Seconds 2
}

if (-not $healthOk) {
    # Capture accurate diagnostics for immediate root-cause visibility (all secrets redacted)
    try {
        $tState = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        $tInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($tState) {
            $lastResHex = if ($tInfo) { ('0x{0:X8}' -f ($tInfo.LastTaskResult -band 0xFFFFFFFF)) } else { 'N/A' }
            Log-Message "DIAG ScheduledTask '$TaskName': State=$($tState.State), LastTaskResult=$lastResHex, LastRunTime=$($tInfo.LastRunTime)" -IsError
        }
    } catch {}
    try {
        $pgSvc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if ($pgSvc) {
            Log-Message "DIAG PostgreSQL Service '$ServiceName': Status=$($pgSvc.Status)" -IsError
        } else {
            Log-Message "DIAG PostgreSQL Service '$ServiceName': NOT FOUND" -IsError
        }
    } catch {}
    if ($lastHealthRaw) {
        $snippet = if ($lastHealthRaw.Length -gt 800) { $lastHealthRaw.Substring(0, 800) + '...' } else { $lastHealthRaw }
        Log-Message "DIAG Last /api/health payload: $snippet" -IsError
    }
    # The backend's OWN output (server.js stdout/stderr via the launcher) and cmd.exe's output for
    # the task. Each line is written through Log-Message so it lands in this installer's log, the
    # consolidated install.log and the orchestrator log - never only on a console nobody sees.
    foreach ($diagLog in @($BackendLogPath, $script:LauncherLog)) {
        if (-not (Test-Path -LiteralPath $diagLog)) {
            Log-Message "DIAG $diagLog does not exist: the launcher never wrote a line (it did not start, or died while parsing)." -IsError
            continue
        }
        try {
            $tailLines = @(Get-Content -LiteralPath $diagLog -Tail 100 -ErrorAction Stop)
            if ($tailLines.Count -eq 0) {
                Log-Message "DIAG $diagLog is EMPTY: the backend process wrote nothing before exiting." -IsError
                continue
            }
            Log-Message "DIAG last $($tailLines.Count) line(s) of ${diagLog}:" -IsError
            foreach ($tl in $tailLines) {
                Log-Message ("  | " + ([string]$tl))
            }
        } catch {
            Log-Message "DIAG could not read ${diagLog}: $($_.Exception.Message)" -IsError
        }
    }

    $fatal = "Backend readiness gate FAILED: $healthUrl did not report healthy HitzQMS + database within 90s. Last error: $lastHealthError. Backend output: $BackendLogPath and $($script:LauncherLog). The database was not modified by this step."
    Log-Message $fatal -IsError
    throw $fatal
}

Log-Message "================================================================="
Log-Message "Backend Scheduled Task '$TaskName' configured on port $SelectedHttpPort and health-verified!"
Log-Message "================================================================="
exit 0
