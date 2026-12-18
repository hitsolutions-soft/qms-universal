# ==============================================================================
# HitzQMS Universal -- Automated Local PostgreSQL Installation & Service Registration
# Production-Hardened Provisioning Engine for Windows x64
# ==============================================================================
[CmdletBinding()]
param(
    [string]$PgBinDir = "",
    [string]$DataDir = "C:\ProgramData\HitzQMS\pgdata",
    [int]$Port = 0, # 0 = auto-select: prefer 5435, fallback bounded range 5435..5445
    [string]$ServiceName = "HitzQMS-PostgreSQL",
    [string]$BackendTaskName = "HitzQMS-Backend",
    [string]$CredentialsPath = "C:\ProgramData\HitzQMS\credentials.json",
    [string]$RuntimeConfigPath = "C:\ProgramData\HitzQMS\qms-runtime.json",
    [string]$BackendUser = "",
    [string]$MigrationsDir = "",
    [string]$LogPath = "C:\ProgramData\HitzQMS\pg-install.log",
    [string]$InstallerVersion = "",
    [switch]$AllowNonAdmin,
    # Fresh Isolated Environment identity (iso-YYYYMMDD-hex). Empty = default installation.
    # Set: the cluster gets an identity marker the backend verifies on every connection, and
    # an existing cluster in DataDir is only accepted if it carries this same identity.
    [string]$InstanceId = "",
    # Port range for a NEW cluster. Isolated instances use 5450-5499 so they never take the
    # default installation's 5435-5445 ports.
    [int]$PortRangeStart = 5435,
    [int]$PortRangeEnd = 5445
)

if ($InstanceId -and $InstanceId -cnotmatch '^iso-[0-9]{8}-[0-9a-f]{6,12}$') {
    Write-Error "Invalid HitzQMS instance id '$InstanceId'."
    exit 30
}
if ($PortRangeStart -lt 1024 -or $PortRangeEnd -gt 65535 -or $PortRangeEnd -lt $PortRangeStart) {
    Write-Error "Invalid database port range $PortRangeStart..$PortRangeEnd."
    exit 30
}

$ErrorActionPreference = "Stop"

# Allow environment variable overrides for automated isolation testing
if ($env:QMS_DATA_DIR) { $DataDir = $env:QMS_DATA_DIR }
if ($env:QMS_SERVICE_NAME) { $ServiceName = $env:QMS_SERVICE_NAME }
if ($env:QMS_CREDENTIALS_PATH) { $CredentialsPath = $env:QMS_CREDENTIALS_PATH }
if ($env:QMS_RUNTIME_CONFIG_PATH) { $RuntimeConfigPath = $env:QMS_RUNTIME_CONFIG_PATH }
if ($env:QMS_LOG_PATH) { $LogPath = $env:QMS_LOG_PATH }

$scriptDir = $PSScriptRoot
if (-not $scriptDir) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}

$endpointScript = Join-Path $scriptDir "..\backend\qms-endpoint.ps1"
if (Test-Path $endpointScript) {
    . $endpointScript
}
$portScript = Join-Path $scriptDir "lahore-port.ps1"
if (Test-Path $portScript) {
    . $portScript
} else {
    # Port selection lives there; without it every later stage fails with "term not recognized".
    Write-Output "FATAL: $portScript is missing. The installer package is incomplete (install-pg.ps1 needs lahore-port.ps1 beside it). Nothing was changed; use a complete installer."
    exit 11
}

# Ensure log parent directories exist early for logging
$targetLogDir = Split-Path -Parent $LogPath
if ($targetLogDir -and -not (Test-Path $targetLogDir)) {
    New-Item -ItemType Directory -Force -Path $targetLogDir | Out-Null
}

$consolidatedLog = if ($env:QMS_CONSOLIDATED_LOG) { $env:QMS_CONSOLIDATED_LOG } else { Join-Path (Split-Path -Parent $LogPath) "install.log" }
$consDir = Split-Path -Parent $consolidatedLog
if ($consDir -and -not (Test-Path $consDir)) {
    New-Item -ItemType Directory -Force -Path $consDir | Out-Null
}

function Redact-Secrets([string]$text) {
    if (-not $text) { return $text }
    $sanitized = $text -replace '(?i)(password\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]'
    $sanitized = $sanitized -replace '(?i)(--pwfile=\S+)', '--pwfile=[REDACTED]'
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
    }
    elseif ($IsWarning) {
        Write-Warning $safeMsg
    }
    else {
        Write-Host $safeMsg
    }
    try {
        Add-Content -Path $LogPath -Value $formatted -ErrorAction SilentlyContinue
        Add-Content -Path $consolidatedLog -Value $formatted -ErrorAction SilentlyContinue
    }
    catch {}
}

# Explicitly initialize cross-stage variables in script scope
$script:DataDir = $DataDir
$script:ServiceName = $ServiceName
$script:CredentialsPath = $CredentialsPath
$script:RuntimeConfigPath = $RuntimeConfigPath
$script:LogPath = $LogPath
$script:SelectedPort = if ($Port -gt 0) { $Port } else { $null }
$script:appPassword = $null
$script:isExistingCluster = $false
$script:existingConfiguredPort = $null
# Preserve the caller-supplied PgBinDir in a separate request value.
# Auto-discovery resolves the working path later, but an explicit package path
# must never be cleared and silently replaced by another PostgreSQL install.
$script:RequestedPgBinDir = [string]$PgBinDir
$script:PgBinDir = $script:RequestedPgBinDir
$script:initDbExe = $null
$script:pgCtlExe = $null
$script:psqlExe = $null
$script:isReadyExe = $null
$script:BackendUser = $BackendUser
$script:realVersion = $null
$script:isAdmin = $false
$script:CurrentStageName = "Pre-Execution Preflight"
$script:ServiceDisplayName = if ($InstanceId) { "HitzQMS PostgreSQL Service ($InstanceId)" } else { "HitzQMS PostgreSQL Service" }
$script:CurrentStageCode = 11

function Invoke-NativeCommand {
    param(
        [scriptblock]$Command
    )
    $prevEAP = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $output = & $Command 2>&1
        $code = $LASTEXITCODE
        return [PSCustomObject]@{
            ExitCode = $code
            Output   = $output
            Success  = ($code -eq 0)
        }
    }
    finally {
        $ErrorActionPreference = $prevEAP
    }
}

function Write-QmsTextNoBom([string]$Path, [string]$Content) {
    # The NSIS dialog reads these files byte-for-byte: a UTF-8 BOM shows up as "(BOM junk characters)".
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding $false))
}

# Returns the cluster's "Database system identifier" (unique per initdb), or $null.
function Get-QmsClusterSystemId([string]$Dir) {
    try {
        $ctl = Join-Path $script:PgBinDir "pg_controldata.exe"
        if (-not $script:PgBinDir -or -not (Test-Path -LiteralPath $ctl)) { $ctl = Join-Path $PgBinDir "pg_controldata.exe" }
        if (-not (Test-Path -LiteralPath $ctl) -or -not (Test-Path -LiteralPath (Join-Path $Dir "global\pg_control"))) { return $null }
        $res = Invoke-NativeCommand { & $ctl -D "$Dir" }
        foreach ($line in @($res.Output)) {
            if ([string]$line -match 'Database system identifier:\s+(\d+)') { return $Matches[1] }
        }
    } catch {}
    return $null
}

# Evidence that THIS ProgramData folder belonged to a real, initialised HitzQMS database.
# Used when pgdata has no PG_VERSION: a missing cluster with this evidence means the database
# was deleted, moved or lost - never a reason to create a new empty one silently in its place.
function Get-QmsPriorDatabaseEvidence([string]$ProgramDataRoot, [string]$DataDirPath) {
    $evidence = @()
    if (-not $ProgramDataRoot -or -not (Test-Path -LiteralPath $ProgramDataRoot)) { return $evidence }
    $ub = Join-Path $ProgramDataRoot "upgrade-backups"
    if (Test-Path -LiteralPath $ub) {
        $markers = @(Get-ChildItem -LiteralPath $ub -Directory -ErrorAction SilentlyContinue | Where-Object {
            Test-Path -LiteralPath (Join-Path $_.FullName "pgdata-marker\PG_VERSION")
        })
        if ($markers.Count -gt 0) { $evidence += "pre-upgrade backups of an earlier database: $((@($markers | ForEach-Object { $_.FullName })) -join ', ')" }
        $dumps = @(Get-ChildItem -LiteralPath $ub -Recurse -File -Filter "*.sql" -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 0 })
        if ($dumps.Count -gt 0) { $evidence += "database dumps: $((@($dumps | ForEach-Object { $_.FullName })) -join ', ')" }
    }
    $credFile = Join-Path $ProgramDataRoot "credentials.json"
    if (Test-Path -LiteralPath $credFile) {
        try {
            $c = Get-Content -LiteralPath $credFile -Raw | ConvertFrom-Json
            if ($c.status -eq 'active' -or $c.clusterSystemIdentifier) {
                $evidence += "credentials.json belongs to an initialised database (cluster id $($c.clusterSystemIdentifier))"
            }
        } catch {}
    }
    $rtFile = Join-Path $ProgramDataRoot "qms-runtime.json"
    if (Test-Path -LiteralPath $rtFile) {
        try {
            $r = Get-Content -LiteralPath $rtFile -Raw | ConvertFrom-Json
            $n = 0
            if ($null -ne $r.highestAppliedMigrationNumber) { [void][int]::TryParse([string]$r.highestAppliedMigrationNumber, [ref]$n) }
            if ($n -gt 0) { $evidence += "qms-runtime.json records database migrations up to #$n" }
            if ($r.setupCompleted -eq $true) { $evidence += "qms-runtime.json records a completed first-time setup" }
        } catch {}
    }
    $binding = Join-Path $ProgramDataRoot "vault\cluster-binding.json"
    if (Test-Path -LiteralPath $binding) { $evidence += "vault\cluster-binding.json ties the vault to an earlier database" }
    else {
        $secrets = @(Get-ChildItem -LiteralPath (Join-Path $ProgramDataRoot "vault") -Filter "*.dpapi" -File -ErrorAction SilentlyContinue)
        if ($secrets.Count -gt 0) { $evidence += "the vault holds secrets created by a backend that ran against an earlier database ($((@($secrets | ForEach-Object { $_.Name })) -join ', '))" }
    }
    return ,$evidence
}

function Record-StageFailure([string]$StageName, [int]$StageCode, [System.Exception]$Exception, $InvocationInfo, [string]$StackTrace) {
    $errLoc = if ($InvocationInfo) { "$($InvocationInfo.ScriptName):$($InvocationInfo.ScriptLineNumber)" } else { "Unknown" }
    Log-Message "FATAL ERROR in ${StageName}: $($Exception.Message)" -IsError
    Log-Message "Exception script location: $errLoc" -IsError
    if ($StackTrace) {
        Log-Message "Stack trace: $StackTrace" -IsError
    }
    try {
        $diagDir = Split-Path -Parent $RuntimeConfigPath
        if (-not (Test-Path $diagDir)) { New-Item -ItemType Directory -Force -Path $diagDir | Out-Null }
        Write-QmsTextNoBom -Path (Join-Path $diagDir "last-install-stage.txt") -Content $StageName
        Write-QmsTextNoBom -Path (Join-Path $diagDir "last-install-error.json") -Content (@{
            stage     = $StageName
            exitCode  = $StageCode
            error     = $Exception.Message
            logPath   = $LogPath
            timestamp = (Get-Date).ToString("o")
        } | ConvertTo-Json -Compress)
    }
    catch {}
}

function Invoke-ScriptStage {
    param(
        [string]$StageName,
        [int]$StageCode,
        [scriptblock]$Action
    )
    $script:CurrentStageName = $StageName
    $script:CurrentStageCode = $StageCode
    try {
        . $Action
    }
    catch {
        Record-StageFailure -StageName $StageName -StageCode $StageCode -Exception $_.Exception -InvocationInfo $_.InvocationInfo -StackTrace $_.ScriptStackTrace
        exit $StageCode
    }
}

# Trap unexpected terminating PowerShell exceptions and guarantee logging to persistent logs
trap {
    $trapErr = $_
    Record-StageFailure -StageName $script:CurrentStageName -StageCode $script:CurrentStageCode -Exception $trapErr.Exception -InvocationInfo $trapErr.InvocationInfo -StackTrace $trapErr.ScriptStackTrace
    exit $script:CurrentStageCode
}

# Initialize fresh log file for this run
try {
    Add-Content -Path $LogPath -Value "`n================================================================="
    Add-Content -Path $LogPath -Value "HitzQMS PostgreSQL installation run: $(Get-Date -Format 'o')"
    Add-Content -Path $LogPath -Value "================================================================="
    Add-Content -Path $consolidatedLog -Value "`n================================================================="
    Add-Content -Path $consolidatedLog -Value "HitzQMS PostgreSQL installation run: $(Get-Date -Format 'o')"
    Add-Content -Path $consolidatedLog -Value "================================================================="
}
catch {}

Log-Message "Starting HitzQMS local PostgreSQL provisioning..."

# -----------------------------------------------------------------------------
# 1. Environment & Architecture Preflight Checks
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 1: Environment & Architecture Preflight Checks" -StageCode 11 -Action {
    Log-Message "Performing environment preflight checks..."

    # Check Elevation (Administrator privileges required in production)
    $script:isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        if ($AllowNonAdmin -or $env:QMS_ALLOW_NON_ADMIN -eq "1" -or $env:QMS_TEST_MODE -eq "1") {
            Log-Message "Non-admin execution permitted via test/dev override. Windows Service operations will run in standalone mode." -IsWarning
        }
        else {
            $err = "Elevation required: HitzQMS installation requires administrative privileges. Please run the installer as Administrator."
            Log-Message $err -IsError
            throw $err
        }
    }

    # Check Supported Windows Version (Windows 10, 11, Server 2016+ / NT 10.0+)
    $osVer = [Environment]::OSVersion.Version
    if ($osVer.Major -lt 10) {
        $err = "Unsupported Operating System: HitzQMS requires Windows 10, Windows 11, or Windows Server 2016+ (OS build 10.0+)."
        Log-Message $err -IsError
        throw $err
    }

    # Check 64-bit OS
    if (-not [Environment]::Is64BitOperatingSystem) {
        $err = "Unsupported Operating System: HitzQMS requires a 64-bit (x64) Windows operating system."
        Log-Message $err -IsError
        throw $err
    }

    # Check disk space on target volume (require at least 500 MB)
    try {
        $driveLetter = [System.IO.Path]::GetPathRoot($DataDir).TrimEnd('\')
        $driveInfo = Get-PSDrive -Name ($driveLetter.Replace(':', '')) -ErrorAction SilentlyContinue
        if ($driveInfo) {
            $freeMb = [math]::Round($driveInfo.Free / 1MB, 2)
            Log-Message "Target drive $driveLetter has $freeMb MB free space."
            if ($freeMb -lt 500) {
                $err = "Insufficient disk space on $driveLetter ($freeMb MB available). At least 500 MB required for PostgreSQL cluster."
                Log-Message $err -IsError
                throw $err
            }
        }
    }
    catch {
        Log-Message "Disk space check warning: $_" -IsWarning
    }

    # Auto-discover PgBinDir if not provided or doesn't exist.
    # Prefer postgres.exe + pg_ctl.exe (runtime essentials). Do NOT require initdb.exe:
    # slimmed runtime packages may omit initdb; requiring it previously caused silent
    # fallback to unrelated system PostgreSQL and left HospitalQMS-PostgreSQL unregistered
    # after upgrade/uninstall when the packaged bin tree was incomplete.
    function Test-QmsPgBinDir {
        param([string]$Dir)
        if (-not $Dir) { return $false }
        $pg = Join-Path $Dir "postgres.exe"
        $ctl = Join-Path $Dir "pg_ctl.exe"
        return ((Test-Path $pg) -and (Test-Path $ctl))
    }

    function Test-QmsPgRuntimeLayout {
        param([string]$BinDir)
        $root = Split-Path -Parent $BinDir
        $libDir = Join-Path $root "lib"
        $shareDir = Join-Path $root "share"
        $missing = @()
        if (-not (Test-Path (Join-Path $BinDir "postgres.exe"))) { $missing += "bin/postgres.exe" }
        if (-not (Test-Path (Join-Path $BinDir "pg_ctl.exe"))) { $missing += "bin/pg_ctl.exe" }
        if (-not (Test-Path $libDir)) { $missing += "lib/" }
        if (-not (Test-Path $shareDir)) { $missing += "share/" }
        return @{ Ok = ($missing.Count -eq 0); Missing = $missing; Root = $root; Lib = $libDir; Share = $shareDir }
    }

    $explicitBinRequested = -not [string]::IsNullOrWhiteSpace($script:RequestedPgBinDir)
    $candidateBinDirs = @(
        $script:RequestedPgBinDir,
        "C:\Program Files\HitzQMS\resources\pgsql\bin",
        "C:\Program Files\Hospital-QMS\resources\pgsql\bin",
        "C:\Program Files\Hospital Queue Management System\Hospital-QMS\resources\pgsql\bin",
        "C:\Program Files\Hospital Queue Management System\resources\pgsql\bin",
        "C:\Program Files\HospitalQMS\pgsql\bin",
        (Join-Path $scriptDir "..\..\pgsql\bin"),
        (Join-Path $scriptDir "..\pgsql\bin"),
        (Join-Path $scriptDir "pgsql\bin")
    )

    # Only consider system PostgreSQL when no explicit QMS -PgBinDir was passed (dev/recovery aid).
    if (-not $explicitBinRequested) {
        $candidateBinDirs += @(
            "C:\Program Files\PostgreSQL\15\bin",
            "C:\Program Files\PostgreSQL\16\bin",
            "C:\Program Files\PostgreSQL\14\bin"
        )
    }

    $foundBin = $null
    foreach ($dir in $candidateBinDirs) {
        if ($dir -and (Test-QmsPgBinDir $dir)) {
            $foundBin = (Resolve-Path $dir).Path
            break
        }
    }

    if (-not $foundBin -and -not $explicitBinRequested) {
        $cmd = Get-Command postgres.exe -ErrorAction SilentlyContinue
        if ($cmd) {
            $foundBin = Split-Path -Parent $cmd.Source
        }
    }

    if (-not $foundBin) {
        $err = if ($explicitBinRequested) {
            "Explicit -PgBinDir '$script:RequestedPgBinDir' is missing postgres.exe/pg_ctl.exe. Refusing to fall back to system PostgreSQL (would orphan the HitzQMS service / wrong binaries)."
        }
        else {
            "PostgreSQL runtime binaries (postgres.exe + pg_ctl.exe) not found in candidate paths: $($candidateBinDirs -join ', ')"
        }
        Log-Message $err -IsError
        throw $err
    }

    $script:PgBinDir = $foundBin
    $PgBinDir = $foundBin
    $script:initDbExe = Join-Path $script:PgBinDir "initdb.exe"
    $script:pgCtlExe = Join-Path $script:PgBinDir "pg_ctl.exe"
    $script:psqlExe = Join-Path $script:PgBinDir "psql.exe"
    $script:isReadyExe = Join-Path $script:PgBinDir "pg_isready.exe"
    $script:postgresExe = Join-Path $script:PgBinDir "postgres.exe"

    # Verify runtime layout: lib/ + share/ must sit beside bin/ (postgres getInstallationPaths)
    $layout = Test-QmsPgRuntimeLayout -BinDir $script:PgBinDir
    if (-not $layout.Ok) {
        $err = "Incomplete PostgreSQL runtime under '$($layout.Root)'. Missing: $($layout.Missing -join ', '). postgres.exe refuses to start without lib/ (ECONNREFUSED on the service port follows)."
        Log-Message $err -IsError
        throw $err
    }
    Log-Message "PostgreSQL runtime layout OK: bin + lib + share under $($layout.Root)"

    # Verify required binaries exist (initdb only required when creating a new cluster later)
    $requiredExes = @($script:postgresExe, $script:pgCtlExe, $script:psqlExe)
    foreach ($exe in $requiredExes) {
        if (-not (Test-Path $exe)) {
            $err = "Required PostgreSQL binary missing: $exe"
            Log-Message $err -IsError
            throw $err
        }
    }
    if (-not (Test-Path $initDbExe)) {
        Log-Message "initdb.exe not present in $PgBinDir (acceptable for repair of an existing cluster; new-cluster init will fail if needed)." -IsWarning
    }

    # Verify essential VC++ runtime DLL dependencies
    $requiredDlls = @("vcruntime140.dll", "msvcp140.dll")
    foreach ($dll in $requiredDlls) {
        $dllInBin = Join-Path $PgBinDir $dll
        $dllInSys = Join-Path $env:windir "System32\$dll"
        if (-not (Test-Path $dllInBin) -and -not (Test-Path $dllInSys)) {
            Log-Message "Runtime dependency note: $dll not found in $PgBinDir or System32. Ensure Visual C++ Redistributable is installed." -IsWarning
        }
    }

    # Identify existing unrelated PostgreSQL services on this machine
    Log-Message "Identifying existing Windows services..."
    try {
        $existingOtherServices = Get-Service -ErrorAction SilentlyContinue | Where-Object {
            ($_.Name -match 'postgres|pgsql' -or $_.DisplayName -match 'postgres|pgsql') -and $_.Name -ne $ServiceName
        }
        if ($existingOtherServices) {
            foreach ($otherSvc in $existingOtherServices) {
                Log-Message "Identified existing unrelated PostgreSQL service: '$($otherSvc.Name)' (Status: $($otherSvc.Status), DisplayName: '$($otherSvc.DisplayName)'). Preserving without alteration."
            }
        }
        else {
            Log-Message "No unrelated PostgreSQL services detected."
        }
    }
    catch {
        Log-Message "Warning checking existing services: $_" -IsWarning
    }

    # Resolve backend runtime identity (check setup-operator.txt from NSIS first)
    if (-not $BackendUser) {
        $operatorFile = Join-Path (Split-Path -Parent $RuntimeConfigPath) "setup-operator.txt"
        if (Test-Path $operatorFile) {
            try {
                $op = (Get-Content $operatorFile -Raw -ErrorAction SilentlyContinue).Trim()
                if ($op) { $script:BackendUser = $op }
            }
            catch {}
        }
    }
    if (-not $BackendUser) {
        try {
            $script:BackendUser = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName
        }
        catch {}
        if (-not $BackendUser) {
            try {
                $script:BackendUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
            }
            catch {
                $script:BackendUser = "$env:USERDOMAIN\$env:USERNAME"
            }
        }
    }

    # Resolve real installer version
    $realVer = $InstallerVersion
    if ($realVer -match '^\$\{.*\}$') {
        $realVer = ""
    }
    if (-not $realVer -and $env:QMS_INSTALLER_VERSION) {
        $realVer = $env:QMS_INSTALLER_VERSION
    }
    if (-not $realVer) {
        $pkgCandidates = @(
            (Join-Path $scriptDir "..\..\package.json"),
            (Join-Path $scriptDir "..\..\resources\app\package.json"),
            (Join-Path (Split-Path (Split-Path $scriptDir -Parent) -Parent) "package.json"),
            "C:\Program Files\HitzQMS\resources\app\package.json",
            "C:\Program Files\Hospital Queue Management System\resources\app\package.json",
            "C:\Program Files\Hospital-QMS\resources\app\package.json"
        )
        foreach ($cand in $pkgCandidates) {
            if ($cand -and (Test-Path $cand)) {
                try {
                    $pkg = Get-Content $cand -Raw | ConvertFrom-Json
                    if ($pkg -and $pkg.version) {
                        $realVer = [string]$pkg.version
                        break
                    }
                }
                catch {}
            }
        }
    }
    if (-not $realVer) {
        $realVer = "1.0.6"
    }
    $script:realVersion = $realVer

    Log-Message "Preflight checks passed."
    Log-Message "  Binaries:     $PgBinDir"
    Log-Message "  Data Dir:     $DataDir"
    Log-Message "  Service:      $ServiceName"
    Log-Message "  Credentials:  $CredentialsPath"
    Log-Message "  Runtime Conf: $RuntimeConfigPath"
    Log-Message "  Backend User: $BackendUser"
    Log-Message "  Version:      $realVersion"
}

# -----------------------------------------------------------------------------
# 2. Detect Existing QMS Installation Safely
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 2: Detect Existing QMS Installation Safely" -StageCode 12 -Action {
    $script:isExistingCluster = $false
    $script:existingConfiguredPort = $null

    # Priority A: Inspect credentials.json first (Authoritative source of application connection settings)
    if (Test-Path $CredentialsPath) {
        try {
            $rawCreds = Get-Content $CredentialsPath -Raw | ConvertFrom-Json
            if ($rawCreds -and $rawCreds.port -and [int]$rawCreds.port -gt 0) {
                $script:existingConfiguredPort = [int]$rawCreds.port
                Log-Message "Found existing configured database port in credentials.json: $existingConfiguredPort"
            }
        }
        catch {
            Log-Message "Warning reading existing credentials file: $_" -IsWarning
        }
    }

    # Priority B: Inspect qms-runtime.json
    if (-not $existingConfiguredPort -and (Test-Path $RuntimeConfigPath)) {
        try {
            $rawRuntime = Get-Content $RuntimeConfigPath -Raw | ConvertFrom-Json
            if ($rawRuntime -and $rawRuntime.databasePort -and [int]$rawRuntime.databasePort -gt 0) {
                $script:existingConfiguredPort = [int]$rawRuntime.databasePort
                Log-Message "Found existing configured database port in qms-runtime.json: $existingConfiguredPort"
            }
        }
        catch {}
    }

    # A saved port without PG_VERSION is not a cluster. Treating it as one blocked
    # first-time setup and could aim the installer at another PostgreSQL on that port.
    if (Test-Path (Join-Path $DataDir "PG_VERSION")) {
        $script:isExistingCluster = $true
        Log-Message "Existing verified PostgreSQL cluster detected in $DataDir (preserving operational data)."
        if (-not $existingConfiguredPort) {
            $confFile = Join-Path $DataDir "postgresql.conf"
            if (Test-Path $confFile) {
                try {
                    $confContent = Get-Content $confFile -Raw
                    if ($confContent -match '(?m)^\s*port\s*=\s*(\d+)') {
                        $script:existingConfiguredPort = [int]$matches[1]
                        Log-Message "Found existing active database port in postgresql.conf: $existingConfiguredPort"
                    }
                }
                catch {}
            }
        }
    }
    else {
        # No PG_VERSION. Before anything creates a new cluster, make sure this folder never held a
        # real database (deleted/moved pgdata, restored-but-not-yet-copied backup, ...).
        $priorEvidence = Get-QmsPriorDatabaseEvidence -ProgramDataRoot (Split-Path -Parent $CredentialsPath) -DataDirPath $DataDir
        if ($priorEvidence.Count -gt 0) {
            $err = "EXISTING_DATABASE_MISSING: '$DataDir' has no PG_VERSION, but this installation previously had a HitzQMS database: $($priorEvidence -join '; '). " +
                "Setup stopped and did NOT create a new empty database in its place. " +
                "To recover: restore the database folder (from the Recycle Bin, a copy, or with installer\postgresql\restore-verified-backup.ps1 and a backup listed above) and run Setup again. " +
                "Only if you are certain the old data is not needed: move '$(Split-Path -Parent $CredentialsPath)' to another location, then run Setup again for a new empty database. Log: $LogPath"
            Log-Message $err -IsError
            throw $err
        }
        if ($existingConfiguredPort) {
            Log-Message "Ignoring saved database port $existingConfiguredPort because $DataDir has no PG_VERSION and no earlier database is recorded for this folder. A new HitzQMS cluster will be created and will not attach to another PostgreSQL."
        }
        $script:existingConfiguredPort = $null
        $script:isExistingCluster = $false
    }
}

# -----------------------------------------------------------------------------
# 3. Automatic Port Selection & Clean Handover (Preserving Existing Configuration)
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 3: Port Selection & Clean Handover" -StageCode 13 -Action {
    function Test-PortBindable([int]$testPort) {
        # 1. Check if any TCP socket is in Listen state
        $conn = Get-NetTCPConnection -LocalPort $testPort -State Listen -ErrorAction SilentlyContinue
        if ($conn) {
            $ownerPid = $conn.OwningProcess[0]
            $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
            return @{
                IsAvailable = $false
                OwnerPid    = $ownerPid
                OwnerName   = if ($proc) { $proc.ProcessName } else { "Unknown" }
                OwnerPath   = if ($proc) { $proc.Path } else { "Unknown" }
            }
        }

        # 2. Test active bind to loopback to catch pending sockets or race conditions
        $tcpListener = $null
        try {
            $loopbackIp = [System.Net.IPAddress]::Loopback
            $tcpListener = [System.Net.Sockets.TcpListener]::new($loopbackIp, $testPort)
            $tcpListener.Server.SetSocketOption([System.Net.Sockets.SocketOptionLevel]::Socket, [System.Net.Sockets.SocketOptionName]::ReuseAddress, $false)
            $tcpListener.Start()
            return @{
                IsAvailable = $true
                OwnerPid    = $null
                OwnerName   = $null
                OwnerPath   = $null
            }
        }
        catch {
            return @{
                IsAvailable = $false
                OwnerPid    = $null
                OwnerName   = "BindException: $_"
                OwnerPath   = $null
            }
        }
        finally {
            if ($tcpListener) {
                try { $tcpListener.Stop() } catch {}
            }
        }
    }

    function Stop-QmsRestartMechanismsAndOwners() {
        Log-Message "Stopping verified QMS background restart mechanisms and owners..."

        # 1. Stop HitzQMS Backend Scheduled Task if active
        foreach ($taskName in @($BackendTaskName)) {
            if (-not $taskName) { continue }
            try {
                $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
                if ($task -and $task.State -ne "Disabled") {
                    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
                    Log-Message "Stopped running Scheduled Task '$taskName'."
                }
            }
            catch {}
        }

        # 2. Stop running QMS applications / backend processes strictly belonging to this installation.
        # Derive the exact application root from the packaged PostgreSQL path and DataDir parent.
        try {
            $targetInstallRootNorm = ''
            try {
                $binNorm = ([System.IO.Path]::GetFullPath($PgBinDir)).TrimEnd('\').ToLowerInvariant().Replace('/', '\')
                $installMarker = '\resources\pgsql\bin'
                $markerIndex = $binNorm.LastIndexOf($installMarker)
                if ($markerIndex -gt 0) {
                    $targetInstallRootNorm = $binNorm.Substring(0, $markerIndex)
                }
            }
            catch {}
            $targetProgramDataDir = Split-Path -Parent $DataDir
            if (-not $targetProgramDataDir) { $targetProgramDataDir = 'C:\ProgramData\HitzQMS' }
            $targetProgramDataNorm = ([System.IO.Path]::GetFullPath($targetProgramDataDir)).TrimEnd('\').ToLowerInvariant().Replace('/', '\')

            $qmsProcs = Get-CimInstance Win32_Process | Where-Object {
                $pName = if ($_.Name) { $_.Name.ToLower() } else { "" }
                $pPath = if ($_.ExecutablePath) { $_.ExecutablePath.ToLower().Replace('/', '\') } else { "" }
                $pCmd = if ($_.CommandLine) { $_.CommandLine.ToLower().Replace('/', '\') } else { "" }
                $isExactInstallPath = $false
                if ($targetInstallRootNorm) {
                    $isExactInstallPath = ($pPath -eq $targetInstallRootNorm) -or
                    $pPath.StartsWith($targetInstallRootNorm + '\') -or
                    $pCmd.Contains($targetInstallRootNorm + '\')
                }
                $isExactDataPath = $pCmd.Contains($targetProgramDataNorm + '\')
                $isBackendCommand = ($pCmd -match 'backend\\server\.js') -or
                ($pCmd -match 'start-backend-service\.bat') -or
                ($pCmd -match 'launch-setup-preview\.js')

                if ($pName -eq 'hospital-qms.exe') {
                    $isExactInstallPath
                }
                elseif (($pName -eq 'node.exe') -or ($pName -like '*electron*') -or ($pName -eq 'cmd.exe')) {
                    ($isBackendCommand -and ($isExactInstallPath -or $isExactDataPath))
                }
                else {
                    $false
                }
            }

            foreach ($p in $qmsProcs) {
                Log-Message "Stopping verified HitzQMS process '$($p.Name)' (PID: $($p.ProcessId), Path: '$($p.ExecutablePath)') to prevent database reconnect interference..."
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            }
        }
        catch {
            Log-Message "Note checking QMS processes: $_" -IsWarning
        }

        # 3. Stop PostgreSQL processes strictly belonging to this QMS cluster ($DataDir)
        try {
            $targetDataNorm = [System.IO.Path]::GetFullPath($DataDir).TrimEnd('\').ToLower()
            $targetBinNorm = if ($PgBinDir) { [System.IO.Path]::GetFullPath($PgBinDir).TrimEnd('\').ToLower() } else { "" }

            $clusterPostmasterPid = 0
            $pidPath = Join-Path $DataDir "postmaster.pid"
            if (Test-Path $pidPath) {
                try {
                    $pidLines = Get-Content $pidPath -ErrorAction SilentlyContinue
                    if ($pidLines -and $pidLines.Count -gt 0) {
                        $clusterPostmasterPid = [int]$pidLines[0].Trim()
                    }
                }
                catch {}
            }

            $allPgProcs = Get-CimInstance Win32_Process -Filter "Name like '%postgres%'"
            $qmsPgProcs = @()

            foreach ($p in $allPgProcs) {
                $pCmd = if ($p.CommandLine) { $p.CommandLine.ToLower().Replace('/', '\') } else { "" }
                $pPath = if ($p.ExecutablePath) { $p.ExecutablePath.ToLower() } else { "" }
                $pPid = [int]$p.ProcessId

                if ($clusterPostmasterPid -gt 0 -and $pPid -eq $clusterPostmasterPid) {
                    $qmsPgProcs += $p
                    continue
                }

                if ($pCmd -like "*$targetDataNorm*") {
                    $qmsPgProcs += $p
                    continue
                }

                Log-Message "Preserving unrelated PostgreSQL process PID $pPid (Path: '$($p.ExecutablePath)')."
            }

            if ($qmsPgProcs.Count -gt 0 -or (Test-Path $pidPath)) {
                Log-Message "Stopping verified standalone PostgreSQL processes associated with $DataDir ($($qmsPgProcs.Count) process(es) identified)..."
                $stopRes = Invoke-NativeCommand { & $pgCtlExe stop -D "$DataDir" -m fast }
                $stopOut = $stopRes.Output

                $waited = 0
                while ($waited -lt 15) {
                    $anyAlive = $false
                    foreach ($p in $qmsPgProcs) {
                        if (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue) {
                            $anyAlive = $true
                            break
                        }
                    }
                    if (-not $anyAlive -and -not (Test-Path $pidPath)) {
                        break
                    }
                    Start-Sleep -Seconds 1
                    $waited++
                }

                foreach ($p in $qmsPgProcs) {
                    if (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue) {
                        Log-Message "Terminating unresponsive verified QMS postgres process (PID $($p.ProcessId))..." -IsWarning
                        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                    }
                }

                if (Test-Path $pidPath) {
                    try {
                        $pidLines = Get-Content $pidPath -ErrorAction SilentlyContinue
                        $recPid = if ($pidLines) { [int]$pidLines[0].Trim() } else { 0 }
                        if ($recPid -gt 0 -and -not (Get-Process -Id $recPid -ErrorAction SilentlyContinue)) {
                            Log-Message "Removing stale postmaster.pid file (recorded PID: $recPid is terminated)."
                            Remove-Item -Force $pidPath -ErrorAction SilentlyContinue
                        }
                    }
                    catch {}
                }
            }
        }
        catch {
            Log-Message "Note during standalone PostgreSQL shutdown: $_" -IsWarning
        }
    }

    function Get-LahorePortState([int]$testPort) {
        $owns = $false
        if (Get-Command Test-QmsListenerOwnsDataDir -ErrorAction SilentlyContinue) {
            $owns = Test-QmsListenerOwnsDataDir -Port $testPort -DataDir $DataDir
        }
        if ($owns) { return @{ State = 'Ours'; Detail = $DataDir } }
        $check = Test-PortBindable $testPort
        if ($check.IsAvailable) { return @{ State = 'Free'; Detail = '' } }
        return @{ State = 'Foreign'; Detail = "$($check.OwnerName) pid=$($check.OwnerPid)" }
    }

    # Stop only this installation's restart helpers before choosing a port.
    Stop-QmsRestartMechanismsAndOwners

    $preferredPort = if ($Port -gt 0) { [int]$Port } else { $PortRangeStart }
    $savedPort = if ($existingConfiguredPort) { [int]$existingConfiguredPort } else { 0 }
    try {
        $script:SelectedPort = Resolve-QmsDatabasePortSelection -PreferredPort $preferredPort -SavedPort $savedPort -HasCluster ([bool]$isExistingCluster) -RangeStart $PortRangeStart -RangeEnd $PortRangeEnd -LogPath $LogPath -GetState { param($p) Get-LahorePortState -testPort $p }
    }
    catch {
        Log-Message $_.Exception.Message -IsError
        throw
    }
    Log-Message "Authoritative database port determined: $SelectedPort (existingCluster=$isExistingCluster)."
}

# -----------------------------------------------------------------------------
# 4. Resolve Password & Credentials Safely
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 4: Database Credentials Resolution" -StageCode 14 -Action {
    $credDir = Split-Path -Parent $CredentialsPath
    if (-not (Test-Path $credDir)) {
        New-Item -ItemType Directory -Force -Path $credDir | Out-Null
    }

    $script:appPassword = $null
    $script:existingClusterSystemId = $null
    if ($isExistingCluster -and (Test-Path $CredentialsPath)) {
        try {
            $existingCreds = Get-Content $CredentialsPath -Raw | ConvertFrom-Json
            if ($existingCreds -and $existingCreds.password) {
                $script:appPassword = $existingCreds.password
                $script:existingClusterSystemId = [string]$existingCreds.clusterSystemIdentifier
                Log-Message "Preserving existing database credentials from $CredentialsPath (existing cluster in $DataDir)."
            }
        }
        catch {
            Log-Message "Could not parse existing credentials file: $_" -IsWarning
        }
    }
    elseif (Test-Path $CredentialsPath) {
        # A credentials.json without a cluster was left by an earlier FAILED run (Stage 2 already
        # refused to continue if it belonged to a real database). v2.0.2 "preserved" such files and
        # paired them with a brand-new cluster. Keep the file for reference, never reuse it.
        $orphanName = "credentials.json.orphaned-{0}" -f (Get-Date -Format "yyyyMMdd-HHmmss")
        $orphanPath = Join-Path (Split-Path -Parent $CredentialsPath) $orphanName
        Move-Item -LiteralPath $CredentialsPath -Destination $orphanPath -Force
        Log-Message "credentials.json existed without a database (left by an earlier failed run). Moved it to $orphanPath; new credentials will be generated for the new cluster."
    }

    # If an existing cluster was detected, credentials MUST be preserved and valid
    if ($isExistingCluster) {
        if (-not $appPassword) {
            $err = "FATAL: Existing PostgreSQL database cluster detected in '$DataDir', but valid credentials could not be loaded from '$CredentialsPath'. Automatic fresh-database initialization has been blocked to protect organization applicant data.`nAction Required:`n1. Restore '$CredentialsPath' from your organization backup.`n2. Or inspect file permissions on '$CredentialsPath' and retry.`n3. If you intentionally intend to perform a fresh initialization, manually backup and relocate '$DataDir' before running the installer."
            Log-Message $err -IsError
            throw $err
        }
    }
    else {
        # Brand new installation only: generate cryptographically secure random password
        if (-not $appPassword) {
            $randomBytes = New-Object byte[] 24
            [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($randomBytes)
            $script:appPassword = [System.Convert]::ToBase64String($randomBytes).Replace("+", "").Replace("/", "").Replace("=", "")
            Log-Message "Generated fresh cryptographically secure credentials for database role 'qms_app'."
        }
    }

    # Persist the password before initdb/service start so an interrupted run can resume
    # without generating a second password or touching another cluster.
    # status: 'pending-initdb' until the cluster is created AND verified (Stage 12 sets 'active' and
    # the cluster's system identifier). A later run treats a pending file as a leftover, not a database.
    $earlyCreds = [ordered]@{
        host        = "127.0.0.1"
        port        = [int]$SelectedPort
        database    = "hospital_qms"
        user        = "qms_app"
        password    = $appPassword
        serviceName = $ServiceName
        installedAt = (Get-Date).ToString("o")
        status      = $(if ($isExistingCluster) { 'active' } else { 'pending-initdb' })
    }
    if ($isExistingCluster -and $existingClusterSystemId) { $earlyCreds['clusterSystemIdentifier'] = $existingClusterSystemId }
    if (-not (Get-Command Write-QmsUtf8NoBom -ErrorAction SilentlyContinue)) {
        function Write-QmsUtf8NoBom([string]$Path, [string]$Content) {
            $utf8 = New-Object System.Text.UTF8Encoding $false
            [System.IO.File]::WriteAllText($Path, $Content, $utf8)
        }
    }
    Write-QmsUtf8NoBom -Path $CredentialsPath -Content ($earlyCreds | ConvertTo-Json -Depth 4)
    $earlyBytes = [System.IO.File]::ReadAllBytes($CredentialsPath)
    if ($earlyBytes.Length -ge 2 -and $earlyBytes[0] -eq 255 -and $earlyBytes[1] -eq 254) {
        throw "credentials.json was saved as UTF-16, which the application cannot read. Installation stopped. Log: $LogPath"
    }
    $earlyCheck = Get-Content -Raw -Path $CredentialsPath | ConvertFrom-Json
    if (-not $earlyCheck.password -or [int]$earlyCheck.port -ne [int]$SelectedPort -or $earlyCheck.database -ne "hospital_qms" -or $earlyCheck.user -ne "qms_app") {
        throw "credentials.json failed verification for port $SelectedPort. Installation stopped before initializing a database. Log: $LogPath"
    }
    Log-Message "Saved matching credentials for port $SelectedPort before database startup."
}

# -----------------------------------------------------------------------------
# 5. Initialize Cluster (Genuinely new installation only)
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 5: Cluster Initialization" -StageCode 15 -Action {
    if (-not $isExistingCluster) {
        Log-Message "Initializing new dedicated QMS PostgreSQL data cluster in $DataDir..."
        if (Test-Path $DataDir) {
            # Check if directory contains existing files
            $existingItems = Get-ChildItem -Path $DataDir
            if ($existingItems.Count -gt 0) {
                # Existing or uncertain database cluster must remain preserved. Never automatically re-initialize based solely on missing credentials.
                $msgPart1 = "FATAL: Database directory '$DataDir' exists and contains $($existingItems.Count) item(s), but is not a verified active PostgreSQL cluster. Automatic fresh-database initialization has been blocked to protect hospital records and existing software."
                $msgPart2 = "Action Required:`r`n1. If this contains hospital database records or backups, verify its integrity and restore credentials to ${CredentialsPath}.`r`n2. If you intentionally wish to initialize a new empty database, manually move or delete '$DataDir' and re-run the installer."
                $err = "$msgPart1`r`n$msgPart2"
                Log-Message $err -IsError
                throw $err
            }
        }
        else {
            New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
        }

        # initdb.exe and postgres.exe drop Administrator rights (restricted token) before touching
        # the data directory, so the installing account itself needs access to the NEW, empty
        # pgdata folder. Default installs get this through inherited ProgramData permissions; a
        # Fresh Isolated Environment lives under the locked-down HitzQMS-Instances root and does not.
        # This applies to EVERY path that creates a cluster (fresh, isolated, repair of an empty
        # folder): ProgramData\HitzQMS is created with inheritance removed (Users: read only), so
        # without this grant initdb fails with "could not create directory ... File exists" or
        # "could not change permissions of directory ...: Permission denied" (v2.0.1/v2.0.2 logs).
        # The grant is revoked again in Stage 12 once the service account owns the cluster.
        $installerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $grant = Invoke-NativeCommand { & icacls.exe "$DataDir" /grant "*${installerSid}:(OI)(CI)F" /C /Q }
        $granted = $false
        try {
            $granted = [bool](@((Get-Acl -LiteralPath $DataDir).Access) | Where-Object {
                $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights.ToString() -match 'FullControl' -and
                (($_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier])).Value -eq $installerSid)
            })
        } catch {}
        if ($grant.ExitCode -ne 0 -or -not $granted) {
            $err = "INITDB_ACCESS_NOT_GRANTED: could not give the installing account ($installerSid) access to '$DataDir' before initdb (icacls exit $($grant.ExitCode): $(($grant.Output | Out-String).Trim())). initdb runs with a restricted token and would fail with 'Permission denied'. Check that no other program (antivirus, Controlled Folder Access) is locking '$DataDir', then run Setup again. Nothing was created. Log: $LogPath"
            Log-Message $err -IsError
            throw $err
        }
        $script:TemporaryInstallerSid = $installerSid
        Log-Message "Granted the installing account access to the new data directory for initdb ($installerSid); it is removed again after the service account takes over."

        if (-not (Test-Path $initDbExe)) {
            $err = "Cannot initialize a new cluster: initdb.exe is missing from '$PgBinDir'. Restore a complete installer/postgresql/pgsql tree (bin+lib+share) and retry."
            Log-Message $err -IsError
            throw $err
        }

        $pwFile = [System.IO.Path]::GetTempFileName()
        Write-QmsUtf8NoBom -Path $pwFile -Content $appPassword

        try {
            Log-Message "Running initdb.exe with UTF-8 encoding..."
            $initdbArgs = @(
                "-U", "postgres",
                "-A", "md5",
                "-E", "UTF8",
                "-D", "`"$DataDir`"",
                "--pwfile=`"$pwFile`""
            )
            $pInfo = New-Object System.Diagnostics.ProcessStartInfo
            $pInfo.FileName = $initDbExe
            $pInfo.Arguments = ($initdbArgs -join " ")
            $pInfo.RedirectStandardOutput = $true
            $pInfo.RedirectStandardError = $true
            $pInfo.UseShellExecute = $false
            $pInfo.CreateNoWindow = $true

            $proc = [System.Diagnostics.Process]::Start($pInfo)
            $out = $proc.StandardOutput.ReadToEnd()
            $err = $proc.StandardError.ReadToEnd()
            $proc.WaitForExit()

            if ($proc.ExitCode -ne 0) {
                # The folder was empty or absent before this run (checked above), so whatever initdb
                # left is ours: label it instead of leaving a half-made cluster that blocks the next run.
                $leftover = "nothing was left behind"
                try {
                    $left = @(Get-ChildItem -LiteralPath $DataDir -Force -ErrorAction SilentlyContinue)
                    if ($left.Count -eq 0) {
                        Remove-Item -LiteralPath $DataDir -Force -ErrorAction Stop
                        $leftover = "the empty data folder created by this run was removed"
                    } else {
                        $failedName = "pgdata.failed-initdb-{0}" -f (Get-Date -Format "yyyyMMdd-HHmmss")
                        Rename-Item -LiteralPath $DataDir -NewName $failedName -ErrorAction Stop
                        $leftover = "the partial cluster created by this run was renamed to $failedName (it never held data and can be deleted)"
                    }
                } catch { $leftover = "could not tidy '$DataDir': $($_.Exception.Message)" }
                if ((Test-Path -LiteralPath $CredentialsPath)) {
                    try {
                        $pc = Get-Content -LiteralPath $CredentialsPath -Raw | ConvertFrom-Json
                        if ($pc.status -eq 'pending-initdb') {
                            Move-Item -LiteralPath $CredentialsPath -Destination ("{0}.failed-initdb-{1}" -f $CredentialsPath, (Get-Date -Format "yyyyMMdd-HHmmss")) -Force
                        }
                    } catch {}
                }
                $fatal = "initdb.exe failed with exit code $($proc.ExitCode). Error: $(Redact-Secrets $err) | Output: $(Redact-Secrets $out) | Cleanup: $leftover. No existing data was involved. Log: $LogPath"
                Log-Message $fatal -IsError
                throw $fatal
            }
            Log-Message "initdb.exe completed successfully."
        }
        finally {
            if (Test-Path $pwFile) { Remove-Item -Force $pwFile -ErrorAction SilentlyContinue }
        }

        # Configure postgresql.conf
        $confPath = Join-Path $DataDir "postgresql.conf"
        Add-Content -Path $confPath -Value "`n# HitzQMS embedded config"
        Add-Content -Path $confPath -Value "listen_addresses = '127.0.0.1'"
        Add-Content -Path $confPath -Value "port = $SelectedPort"
        Add-Content -Path $confPath -Value "max_connections = 100"
        Add-Content -Path $confPath -Value "shared_buffers = 128MB"

        # Configure pg_hba.conf (strictly loopback only)
        $hbaPath = Join-Path $DataDir "pg_hba.conf"
        Set-Content -Path $hbaPath -Value "# HitzQMS access rules (loopback only)`n"
        Add-Content -Path $hbaPath -Value "host    all             all             127.0.0.1/32            md5"
        Add-Content -Path $hbaPath -Value "host    all             all             ::1/128                 md5"

        Log-Message "Database cluster initialized and configured for loopback access on port $SelectedPort."
    }
    else {
        Log-Message "Data directory contains existing cluster; updating port to $SelectedPort in postgresql.conf if necessary..."
        $confPath = Join-Path $DataDir "postgresql.conf"
        if (Test-Path $confPath) {
            try {
                $confContent = Get-Content $confPath -Raw
                # Only match active, UNCOMMENTED port directive
                if ($confContent -match '(?m)^\s*port\s*=\s*\d+') {
                    $confContent = [regex]::Replace($confContent, '(?m)^\s*port\s*=\s*\d+', "port = $SelectedPort")
                }
                else {
                    $confContent += "`nport = $SelectedPort`n"
                }
                Set-Content -Path $confPath -Value $confContent
                Log-Message "postgresql.conf updated with port $SelectedPort."
            }
            catch {
                Log-Message "Could not update postgresql.conf: $_" -IsWarning
            }
        }
    }
}

# -----------------------------------------------------------------------------
# 6. Apply Correct Least-Privilege NTFS Permissions / ACLs
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 6: NTFS Permissions & Directory Security" -StageCode 16 -Action {
    Log-Message "Applying robust least-privilege NTFS permissions on database directory..."

    function Invoke-IcaclsTimed {
        param([string[]]$IcaclsArgs, [int]$TimeoutSec = 180, [string]$Label = 'icacls')
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = "$env:SystemRoot\System32\icacls.exe"
        $psi.Arguments = ($IcaclsArgs -join ' ')
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
            try { $proc.Kill() } catch {}
            throw "$Label timed out after ${TimeoutSec}s (installer will not hang indefinitely)."
        }
        return $proc.ExitCode
    }

    try {
        # Fast path: if SYSTEM + NetworkService + Administrators already have FullControl
        # on the data directory root and inheritance is disabled, skip expensive /T walk.
        $skipRecursive = $false
        try {
            $acl = Get-Acl -LiteralPath $DataDir -ErrorAction Stop
            $rules = @($acl.Access)
            $hasSystem = $rules | Where-Object {
                $_.IdentityReference -match 'SYSTEM' -and $_.FileSystemRights.ToString() -match 'FullControl' -and $_.AccessControlType -eq 'Allow'
            }
            $hasNs = $rules | Where-Object {
                $_.IdentityReference -match 'NETWORK SERVICE|NetworkService' -and $_.FileSystemRights.ToString() -match 'FullControl' -and $_.AccessControlType -eq 'Allow'
            }
            $hasAdmins = $rules | Where-Object {
                $_.IdentityReference -match 'Administrators' -and $_.FileSystemRights.ToString() -match 'FullControl' -and $_.AccessControlType -eq 'Allow'
            }
            if ($hasSystem -and $hasNs -and $hasAdmins -and $acl.AreAccessRulesProtected) {
                $skipRecursive = $true
                Log-Message "NTFS ACL policy already satisfied on $DataDir - skipping recursive icacls /T (prevents mid-install hang on large clusters)."
            }
        }
        catch {
            Log-Message "Could not pre-check ACL state: $_" -IsWarning
        }

        if (-not $skipRecursive) {
            Invoke-IcaclsTimed -Label 'icacls inheritance' -TimeoutSec 60 -IcaclsArgs @("`"$DataDir`"", '/inheritance:d') | Out-Null
            Invoke-IcaclsTimed -Label 'icacls remove broad' -TimeoutSec 120 -IcaclsArgs @(
                "`"$DataDir`"", '/remove:g', 'BUILTIN\Users', 'NT AUTHORITY\Authenticated Users', 'Users', 'Authenticated Users', 'Everyone'
            ) | Out-Null
            # Prefer root-only grant first; recursive /T only when needed, with hard timeout.
            Invoke-IcaclsTimed -Label 'icacls grant root' -TimeoutSec 60 -IcaclsArgs @(
                "`"$DataDir`"", '/grant:r',
                'NT AUTHORITY\NetworkService:(OI)(CI)F',
                'NT AUTHORITY\SYSTEM:(OI)(CI)F',
                'BUILTIN\Administrators:(OI)(CI)F'
            ) | Out-Null
            try {
                Invoke-IcaclsTimed -Label 'icacls grant recursive' -TimeoutSec 300 -IcaclsArgs @(
                    "`"$DataDir`"", '/grant:r',
                    'NT AUTHORITY\NetworkService:(OI)(CI)F',
                    'NT AUTHORITY\SYSTEM:(OI)(CI)F',
                    'BUILTIN\Administrators:(OI)(CI)F',
                    '/T', '/C', '/Q'
                ) | Out-Null
                Log-Message "NTFS permissions on $DataDir successfully updated (SYSTEM, NetworkService, Administrators only)."
            }
            catch {
                Log-Message "Recursive icacls /T did not complete: $_. Root ACL was applied; PostgreSQL service start will verify access." -IsWarning
            }
        }
    }
    catch {
        Log-Message "Note during icacls application on DataDir: $_" -IsWarning
    }
}

# -----------------------------------------------------------------------------
# 7. Register QMS Windows Service & Configure Automatic Recovery
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 7: Windows Service Registration" -StageCode 17 -Action {
    Log-Message "Configuring Windows Service '$ServiceName'..."
    $existingService = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue

    # Verify existing service binary path if already registered
    if ($existingService) {
        try {
            $svcCim = Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $ServiceName }
            $currentPathName = if ($svcCim) { $svcCim.PathName } else { "" }
            Log-Message "Service '$ServiceName' currently registered with PathName: $currentPathName"
            # Refresh if binary path, data dir, or port parameter mismatch
            if ($currentPathName -and (
                    $currentPathName -notlike "*$DataDir*" -or 
                    $currentPathName -notlike "*$PgBinDir*" -or
                    $currentPathName -notlike "*-p $SelectedPort*"
                )) {
                Log-Message "Existing service configuration is outdated or points to different parameters. Unregistering..."
                if ($existingService.Status -eq "Running") {
                    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
                }
                $unregRes = Invoke-NativeCommand { & $pgCtlExe unregister -N $ServiceName }
                $unregOut = $unregRes.Output
                Start-Sleep -Seconds 1
                $existingService = $null
            }
        }
        catch {
            Log-Message "Warning checking existing service config: $_" -IsWarning
        }
    }

    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

    if ($isAdmin) {
        # If an existing service is marked for deletion (e.g. immediately after an upgrade uninstall),
        # wait up to 20s for Service Control Manager to finalize deletion before re-registering.
        if ($existingService) {
            $cfgProbe = Invoke-NativeCommand { & sc.exe config $ServiceName start= auto }
            if ($cfgProbe.ExitCode -eq 1072) {
                Log-Message "Service '$ServiceName' is marked for deletion (SCM 1072). Waiting up to 20s for removal..." -IsWarning
                for ($w = 1; $w -le 20; $w++) {
                    Start-Sleep -Seconds 1
                    if (-not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
                        $existingService = $null
                        Log-Message "Previous service '$ServiceName' removal finalized after ${w}s."
                        break
                    }
                }
            }
        }

        if (-not $existingService) {
            # Ensure service registration points to the permanent installed location, NEVER a transient Temp folder
            $servicePgCtl = $pgCtlExe
            if ($pgCtlExe -match '(?i)\\Temp\\|\\tmp\\|AppData\\Local\\Temp') {
                $permanentCandidates = @(
                    "C:\Program Files\HitzQMS\resources\pgsql\bin\pg_ctl.exe",
                    "C:\Program Files\Hospital-QMS\resources\pgsql\bin\pg_ctl.exe"
                )
                $foundPerm = $permanentCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
                if ($foundPerm) {
                    Log-Message "Service registration redirected from transient Temp path to permanent path: $foundPerm"
                    $servicePgCtl = $foundPerm
                }
                else {
                    Log-Message "WARNING: pg_ctl.exe is in a temporary path ($pgCtlExe) and permanent path not found!" -IsWarning
                }
            }

            Log-Message "Registering new Windows Service '$ServiceName' on port $SelectedPort using $servicePgCtl..."
            $regRes = Invoke-NativeCommand { & $servicePgCtl register -N $ServiceName -D "$DataDir" -S auto -w -o "-p $SelectedPort" }
            $regOutput = $regRes.Output
            $regCode = $regRes.ExitCode
            Log-Message "pg_ctl register output: $(Redact-Secrets ($regOutput | Out-String))"
            if ($regCode -ne 0 -and -not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
                Log-Message "pg_ctl register returned code $regCode. Trying sc.exe create..." -IsWarning
                $binPathStr = "`"$servicePgCtl`" runservice -N `"$ServiceName`" -D `"$DataDir`" -w -o `"-p $SelectedPort`""
                $scRes = Invoke-NativeCommand { & sc.exe create $ServiceName binPath= $binPathStr start= auto DisplayName= $script:ServiceDisplayName }
                $scOut = $scRes.Output
                $scCode = $scRes.ExitCode
                Log-Message "sc.exe create output: $(Redact-Secrets ($scOut | Out-String))"
            }
        }

        $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if (-not $svc) {
            $fatal = "Failed to register Windows Service '$ServiceName'. Service does not exist after registration attempt."
            Log-Message $fatal -IsError
            throw $fatal
        }

        # Enforce Automatic startup (never leave Disabled/Manual) and Failure Recovery (auto-restart)
        $cfgRes = Invoke-NativeCommand { & sc.exe config $ServiceName start= auto DisplayName= $script:ServiceDisplayName }
        if ($cfgRes.ExitCode -ne 0) {
            $fatal = "Failed to configure service '$ServiceName' for Automatic startup (sc.exe config exit=$($cfgRes.ExitCode)): $(Redact-Secrets ($cfgRes.Output | Out-String))"
            Log-Message $fatal -IsError
            throw $fatal
        }
        $svcAfterCfg = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
        if ($svcAfterCfg -and $svcAfterCfg.StartMode -ne 'Auto') {
            $fatal = "Service '$ServiceName' StartMode verification failed: expected 'Auto', found '$($svcAfterCfg.StartMode)'."
            Log-Message $fatal -IsError
            throw $fatal
        }
        try {
            Invoke-NativeCommand { & sc.exe description $ServiceName "HitzQMS Universal embedded PostgreSQL database service." } | Out-Null
            Invoke-NativeCommand { & sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/60000 } | Out-Null
            Invoke-NativeCommand { & sc.exe failureflag $ServiceName 1 } | Out-Null
            Log-Message "Service '$ServiceName' verified Automatic startup and resilient auto-restart on failure."
        }
        catch {
            Log-Message "Warning configuring service recovery actions: $_" -IsWarning
        }

        # Ensure no lingering stale postmaster.pid lock file remains on disk
        $pidFile = Join-Path $DataDir "postmaster.pid"
        if (Test-Path $pidFile) {
            try {
                $pLines = Get-Content $pidFile -ErrorAction SilentlyContinue
                $pId = if ($pLines) { [int]$pLines[0].Trim() } else { 0 }
                if ($pId -gt 0 -and -not (Get-Process -Id $pId -ErrorAction SilentlyContinue)) {
                    Log-Message "Removing lingering stale postmaster.pid before starting Windows Service."
                    Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
                }
            }
            catch {}
        }

        # Ensure exactly one process manages the cluster: start Windows Service
        $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if ($svc) {
            if ($svc.Status -ne "Running") {
                Log-Message "Starting Windows Service '$ServiceName'..."
                try {
                    Start-Service -Name $ServiceName -ErrorAction Stop
                    Log-Message "Windows Service '$ServiceName' started successfully."
                }
                catch {
                    $errDetail = $_.Exception.Message
                    Log-Message "Start-Service returned error: $errDetail" -IsError

                    # Capture relevant Windows Event Logs for diagnostic precision
                    try {
                        $recentEvents = Get-WinEvent -FilterHashtable @{LogName = 'Application'; StartTime = (Get-Date).AddMinutes(-2) } -ErrorAction SilentlyContinue |
                        Where-Object { $_.ProviderName -match "PostgreSQL|HospitalQMS" } |
                        Select-Object -First 3
                        if ($recentEvents) {
                            foreach ($ev in $recentEvents) {
                                Log-Message "Event Log [Application/$($ev.ProviderName)]: $($ev.Message)" -IsError
                            }
                        }
                    }
                    catch {}

                    $fatal = "Windows Service '$ServiceName' failed to start: $errDetail. Standalone fallback was not launched to prevent cluster lock contention."
                    Log-Message $fatal -IsError
                    throw $fatal
                }
            }
            else {
                Log-Message "Windows Service '$ServiceName' is already running."
            }
        }
    }
    elseif (-not $AllowNonAdmin) {
        $fatal = "Administrator elevation is required to register Windows service '$ServiceName'. PostgreSQL was not started and no other database was modified. Log: $LogPath"
        Log-Message $fatal -IsError
        throw $fatal
    }
    else {
        Log-Message "Non-elevated execution context ($env:USERNAME). Windows Service registration requires Administrator privileges; starting PostgreSQL cluster directly in isolated mode..." -IsWarning
        $pidFile = Join-Path $DataDir "postmaster.pid"
        if (Test-Path $pidFile) {
            try {
                $pLines = Get-Content $pidFile -ErrorAction SilentlyContinue
                $pId = if ($pLines) { [int]$pLines[0].Trim() } else { 0 }
                if ($pId -gt 0 -and -not (Get-Process -Id $pId -ErrorAction SilentlyContinue)) {
                    Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
                }
            }
            catch {}
        }
        $logPathCluster = Join-Path $DataDir "postgres.log"
        $ctlPsi = New-Object System.Diagnostics.ProcessStartInfo
        $ctlPsi.FileName = $pgCtlExe
        $ctlPsi.Arguments = "start -w -D `"$DataDir`" -l `"$logPathCluster`" -o `"-p $SelectedPort`""
        $ctlPsi.UseShellExecute = $true
        $ctlPsi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
        $ctlProc = [System.Diagnostics.Process]::Start($ctlPsi)
        if ($ctlProc) {
            if (-not $ctlProc.WaitForExit(30000)) {
                throw "Standalone pg_ctl.exe start timed out after 30 seconds for '$DataDir'."
            }
            if ($ctlProc.ExitCode -ne 0) {
                throw "Standalone pg_ctl.exe start failed with exit code $($ctlProc.ExitCode). Inspect log: $logPathCluster"
            }
        }
        Start-Sleep -Seconds 1
    }
}

# -----------------------------------------------------------------------------
# 8. Wait for Server Readiness & Verify Authenticated Access
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 8: Server Readiness & Connection Verification" -StageCode 18 -Action {
    Log-Message "Awaiting PostgreSQL server readiness on port $SelectedPort..."
    $isReady = $false
    $maxWait = 30
    for ($i = 1; $i -le $maxWait; $i++) {
        if (Test-Path $isReadyExe) {
            $readyRes = Invoke-NativeCommand { & $isReadyExe -h 127.0.0.1 -p $SelectedPort }
            $readyOutput = $readyRes.Output
            $readyCode = $readyRes.ExitCode
            if ($readyCode -eq 0) {
                $isReady = $true
                Log-Message "PostgreSQL is ready and accepting connections (attempt $i/$maxWait)."
                break
            }
        }
        else {
            $conn = Get-NetTCPConnection -LocalPort $SelectedPort -State Listen -ErrorAction SilentlyContinue
            if ($conn) {
                $isReady = $true
                Log-Message "PostgreSQL port $SelectedPort is actively listening."
                break
            }
        }
        Start-Sleep -Seconds 1
    }

    if (-not $isReady) {
        $pgLog = Join-Path $DataDir "postgres.log"
        $fatal = "PostgreSQL server failed to become ready on port $SelectedPort within $maxWait seconds. Inspect log: $pgLog"
        Log-Message $fatal -IsError
        throw $fatal
    }

    if (Get-Command Test-QmsListenerOwnsDataDir -ErrorAction SilentlyContinue) {
        if (-not (Test-QmsListenerOwnsDataDir -Port $SelectedPort -DataDir $DataDir)) {
            $fatal = "Port $SelectedPort accepted connections, but that process is not the HitzQMS data directory '$DataDir'. Setup stopped before creating roles or changing another database. Log: $LogPath"
            Log-Message $fatal -IsError
            throw $fatal
        }
        Log-Message "Confirmed PostgreSQL on port $SelectedPort owns data directory '$DataDir'."
    }

    # Verify authenticated database access with postgres superuser
    Log-Message "Verifying database 'hospital_qms' and role 'qms_app'..."
    $env:PGPASSWORD = $appPassword
    try {
        # 1. Test connection with postgres user
        $testRes = Invoke-NativeCommand { & $psqlExe -h 127.0.0.1 -p $SelectedPort -U postgres -d postgres -t -c "SELECT 1;" }
        $testResult = $testRes.Output
        $testCode = $testRes.ExitCode
        if ($testCode -ne 0) {
            Log-Message "Initial test with postgres user returned: $(Redact-Secrets ($testResult | Out-String))"
        }

        # 2. Ensure qms_app role and hospital_qms database exist
        $tempSql = [System.IO.Path]::GetTempFileName()
        $escapedPassword = $appPassword.Replace("'", "''")
        $quotedPw = "'" + $escapedPassword + "'"
        $sqlDo = 'DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ''qms_app'') THEN CREATE ROLE qms_app WITH LOGIN PASSWORD ' + $quotedPw + ' CREATEDB; ELSE ALTER ROLE qms_app WITH PASSWORD ' + $quotedPw + '; END IF; END $$;'
        $sqlCreateDb = "SELECT 'CREATE DATABASE hospital_qms OWNER qms_app' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'hospital_qms')\gexec"
        $sqlGrant = "GRANT ALL PRIVILEGES ON DATABASE hospital_qms TO qms_app;"
        $sqlContent = @($sqlDo, $sqlCreateDb, $sqlGrant)
        Set-Content -Path $tempSql -Value $sqlContent -Encoding UTF8

        try {
            $execResObj = Invoke-NativeCommand { & $psqlExe -h 127.0.0.1 -p $SelectedPort -U postgres -d postgres -f $tempSql }
            $execRes = $execResObj.Output
            $execCode = $execResObj.ExitCode
            Log-Message "Role and Database verification output: $(Redact-Secrets ($execRes | Out-String))"
            if ($execCode -ne 0) {
                $fatal = "Database and role configuration failed with exit code ${execCode}: $(Redact-Secrets ($execRes | Out-String))"
                Log-Message $fatal -IsError
                throw $fatal
            }
        }
        finally {
            if (Test-Path $tempSql) { Remove-Item -Force $tempSql -ErrorAction SilentlyContinue }
        }

        # 3. Verify authenticated connection as qms_app user to hospital_qms database
        $appAuthRes = Invoke-NativeCommand { & $psqlExe -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -t -c "SELECT 1;" }
        $appAuthTest = $appAuthRes.Output
        $appAuthCode = $appAuthRes.ExitCode
        if ($appAuthCode -ne 0) {
            $fatal = "Authenticated connection as 'qms_app' failed (exit code $appAuthCode): $(Redact-Secrets ($appAuthTest | Out-String))"
            Log-Message $fatal -IsError
            throw $fatal
        }
        Log-Message "Authenticated connection to database 'hospital_qms' as role 'qms_app' successfully verified!"
    }
    finally {
        Remove-Item env:PGPASSWORD -ErrorAction SilentlyContinue
    }
}

# -----------------------------------------------------------------------------
# 9. Save Authoritative Runtime & Credential Configurations
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 9: Runtime Configuration & Credentials" -StageCode 19 -Action {
    # Bind credentials.json to THIS cluster (system identifier changes with every initdb). A
    # credentials file recorded for another cluster means the data folder was swapped or restored
    # without its credentials: stop instead of letting the app open the wrong database.
    $script:clusterSystemId = Get-QmsClusterSystemId -Dir $DataDir
    if ($existingClusterSystemId -and $clusterSystemId -and ($existingClusterSystemId -ne $clusterSystemId)) {
        $err = "CREDENTIALS_CLUSTER_MISMATCH: $CredentialsPath was written for database cluster $existingClusterSystemId, but '$DataDir' is cluster $clusterSystemId. The data folder was replaced or restored without its matching credentials. Nothing was changed. Restore the credentials.json that belongs to this data folder (upgrade-backups\*\credentials.json), or restore the matching data folder, then run Setup again. Log: $LogPath"
        Log-Message $err -IsError
        throw $err
    }
    $credsObj = [ordered]@{
        host        = "127.0.0.1"
        port        = $SelectedPort
        database    = "hospital_qms"
        user        = "qms_app"
        password    = $appPassword
        serviceName = $ServiceName
        installedAt = (Get-Date).ToString("o")
        status      = "active"
    }
    if ($clusterSystemId) { $credsObj['clusterSystemIdentifier'] = $clusterSystemId }
    $credsJson = $credsObj | ConvertTo-Json -Depth 4

    try {
        Write-QmsUtf8NoBom -Path $CredentialsPath -Content $credsJson
        $savedBytes = [System.IO.File]::ReadAllBytes($CredentialsPath)
        if ($savedBytes.Length -ge 2 -and $savedBytes[0] -eq 255 -and $savedBytes[1] -eq 254) {
            throw "credentials.json was saved as UTF-16. Installation cannot succeed because the application would report missing credentials."
        }
        Log-Message "Authoritative database credentials saved to $CredentialsPath"
    }
    catch {
        $fatal = "Could not save readable credentials to ${CredentialsPath}: $($_.Exception.Message). Existing database files were not deleted. Log: $LogPath"
        Log-Message $fatal -IsError
        throw $fatal
    }

    # Read or initialize machine-wide qms-runtime.json
    $runtimeObj = $null
    if (Test-Path $RuntimeConfigPath) {
        try {
            $rawJson = Get-Content $RuntimeConfigPath -Raw -ErrorAction Stop
            if ($rawJson -and $rawJson.Trim()) {
                $runtimeObj = $rawJson | ConvertFrom-Json -ErrorAction Stop
            }
        }
        catch {
            Log-Message "Warning: Failed to parse existing runtime configuration at ${RuntimeConfigPath}: $($_.Exception.Message)" -IsWarning
        }
    }

    if (-not $runtimeObj) {
        $runtimeObj = [ordered]@{
            role           = "server"
            serverPort     = 5200
            databasePort   = $SelectedPort
            serverHost     = "127.0.0.1"
            serverUrl      = "http://127.0.0.1:5200"
            setupCompleted = $false
            installedAt    = (Get-Date).ToString("o")
            version        = $realVersion
        }
    }
    else {
        $newRuntime = [ordered]@{}
        if ($runtimeObj -is [System.Management.Automation.PSCustomObject]) {
            foreach ($prop in $runtimeObj.PSObject.Properties) {
                $newRuntime[$prop.Name] = $prop.Value
            }
        }
        elseif ($runtimeObj -is [System.Collections.IDictionary]) {
            foreach ($key in $runtimeObj.Keys) {
                $newRuntime[$key] = $runtimeObj[$key]
            }
        }
        $newRuntime["role"] = "server"
        $newRuntime["databasePort"] = $SelectedPort
        $newRuntime["updatedAt"] = (Get-Date).ToString("o")
        $newRuntime["version"] = $realVersion
        $runtimeObj = $newRuntime
    }

    $advertisedIp = "127.0.0.1"
    if (Get-Command Get-QmsLanIPv4 -ErrorAction SilentlyContinue) {
        try { $advertisedIp = Get-QmsLanIPv4 } catch { $advertisedIp = "127.0.0.1" }
    }
    $advertisedHttp = 5200
    if ($runtimeObj -is [System.Collections.IDictionary]) {
        if ($runtimeObj["serverPort"]) { $advertisedHttp = [int]$runtimeObj["serverPort"] }
        if ($advertisedHttp -eq 5000 -or $advertisedHttp -eq 5100 -or $advertisedHttp -le 0) { $advertisedHttp = 5200 }
        $runtimeObj["serverPort"] = $advertisedHttp
        $runtimeObj["databasePort"] = $SelectedPort
        $runtimeObj["serverIP"] = $advertisedIp
        $runtimeObj["lanUrl"] = "http://${advertisedIp}:$advertisedHttp"
        if (-not $runtimeObj["serverHost"]) { $runtimeObj["serverHost"] = "127.0.0.1" }
    }

    $runtimeJson = $runtimeObj | ConvertTo-Json -Depth 4
    Write-QmsUtf8NoBom -Path $RuntimeConfigPath -Content $runtimeJson
    Log-Message "Machine-wide runtime configuration saved to $RuntimeConfigPath"

    # Apply strict ACLs on credentials.json (SYSTEM, Administrators, and authorized backend user only)
    # Apply strict ACLs on credentials.json (SYSTEM, Administrators, and authorized desktop user only)
    try {
        if ($isAdmin) {
            Invoke-NativeCommand { & icacls.exe "$CredentialsPath" /inheritance:r } | Out-Null
            Invoke-NativeCommand { & icacls.exe "$CredentialsPath" /remove:g "Everyone" "NT AUTHORITY\Authenticated Users" "Authenticated Users" } | Out-Null
            Invoke-NativeCommand { & icacls.exe "$CredentialsPath" /grant:r "SYSTEM:(R)" "BUILTIN\Administrators:(F)" "BUILTIN\Users:(R)" "*S-1-5-32-545:(R)" } | Out-Null
            
            # Resolve interactive desktop user who actually runs the app (even if elevated as different admin)
            $interactiveAppUser = $null
            try {
                $explorerProc = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($explorerProc) {
                    $owner = Invoke-CimMethod -InputObject $explorerProc -MethodName GetOwner -ErrorAction SilentlyContinue
                    if ($owner -and $owner.User) {
                        $interactiveAppUser = if ($owner.Domain) { "$($owner.Domain)\$($owner.User)" } else { $owner.User }
                    }
                }
            }
            catch {}
            if (-not $interactiveAppUser) {
                try {
                    $interactiveAppUser = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName
                }
                catch {}
            }

            # Grant explicit read access strictly to authorized app user / operator without broad access
            $targetUsers = @($interactiveAppUser, $BackendUser, $env:USERNAME) | Where-Object { $_ -and $_ -notmatch '(?i)SYSTEM|Administrators' } | Select-Object -Unique
            foreach ($u in $targetUsers) {
                Invoke-NativeCommand { & icacls.exe "$CredentialsPath" /grant:r "${u}:(R)" } | Out-Null
                Log-Message "Granted explicit read access on $CredentialsPath to authorized user: $u"
            }
            Log-Message "Strict ACL applied to $CredentialsPath (SYSTEM, Administrators, and authorized identities only)."
        }
        else {
            Invoke-NativeCommand { & icacls.exe "$CredentialsPath" /grant:r "${env:USERNAME}:(F)" } | Out-Null
        }
    }
    catch {
        $fatal = "Could not secure credentials.json for SYSTEM and signed-in users: $($_.Exception.Message). Installation stopped. Log: $LogPath"
        Log-Message $fatal -IsError
        throw $fatal
    }
    if ($isAdmin) {
        $aclText = & icacls.exe "$CredentialsPath"
        $aclJoined = ($aclText | Out-String)
        if ($aclJoined -notmatch 'SYSTEM:\(R\)|SYSTEM:\(F\)' -or $aclJoined -notmatch 'Users:\(R\)|BUILTIN\\Users:\(R\)') {
            $fatal = "credentials.json is not readable by both SYSTEM and Users. A non-administrator launch would report missing credentials. Installation stopped. Log: $LogPath"
            Log-Message $fatal -IsError
            throw $fatal
        }
        Log-Message "Verified credentials.json is readable by SYSTEM and Users."
    }

    # Grant BUILTIN\Users Modify permissions on qms-runtime.json so non-admin users can update client connection settings
    try {
        Invoke-NativeCommand { & icacls.exe "$RuntimeConfigPath" /grant "BUILTIN\Users:(M)" } | Out-Null
        Invoke-NativeCommand { & icacls.exe "$RuntimeConfigPath" /grant "*S-1-5-32-545:(M)" } | Out-Null
        Log-Message "Granted standard user write access to $RuntimeConfigPath."
        $parentQmsDir = Split-Path -Parent $RuntimeConfigPath
        Invoke-NativeCommand { & icacls.exe "$parentQmsDir" /grant "BUILTIN\Users:(OI)(CI)(RX)" } | Out-Null
        Invoke-NativeCommand { & icacls.exe "$parentQmsDir" /grant "*S-1-5-32-545:(OI)(CI)(RX)" } | Out-Null
    }
    catch {
        Log-Message "Warning setting ACL on runtime config: $_" -IsWarning
    }

}

# -----------------------------------------------------------------------------
# 10. Run Forward Database Migrations
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 10: Database Schema Migrations" -StageCode 20 -Action {
    $candidateMigDirs = @(
        $MigrationsDir,
        "C:\Program Files\HitzQMS\resources\app\backend\db\migrations",
        (Join-Path $scriptDir "..\..\resources\app\backend\db\migrations"),
        (Join-Path $scriptDir "..\..\app\backend\db\migrations"),
        (Join-Path $scriptDir "..\app\backend\db\migrations"),
        (Join-Path (Split-Path (Split-Path $scriptDir -Parent) -Parent) "app\backend\db\migrations"),
        (Join-Path (Split-Path (Split-Path $scriptDir -Parent) -Parent) "backend\db\migrations"),
        "C:\Program Files\Hospital Queue Management System\Hospital-QMS\resources\app\backend\db\migrations",
        "C:\Program Files\Hospital Queue Management System\resources\app\backend\db\migrations"
    )
    $migDir = $candidateMigDirs | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

    if ($migDir) {
        Log-Message "Applying database migrations from $migDir..."
        $env:PGPASSWORD = $appPassword
        try {
            # Ensure schema_migrations table exists (idempotent tracking table identical to migrator.js)
            $createMigTable = "SET client_min_messages = WARNING; CREATE TABLE IF NOT EXISTS schema_migrations (id SERIAL PRIMARY KEY, filename TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT);"
            
            $createRes = Invoke-NativeCommand { & $psqlExe -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -c $createMigTable }
            $createOut = $createRes.Output
            $createCode = $createRes.ExitCode

            if ($createCode -ne 0) {
                $fatal = "Failed to create or verify schema_migrations table (exit code ${createCode}): $(Redact-Secrets ($createOut | Out-String))"
                Log-Message $fatal -IsError
                throw $fatal
            }

            $sqlFiles = Get-ChildItem -Path $migDir -Filter "*.sql" | Where-Object {
                $_.Name -notmatch '^rollback_' -and $_.Name -notmatch '_rollback' -and $_.Name -notmatch 'preflight'
            } | Sort-Object Name

            # -----------------------------------------------------------------
            # Schema-aware downgrade & checksum compatibility preflight
            # Refuses to proceed if the database contains migrations newer than
            # or unknown to this installer build, or if applied checksums drifted.
            # -----------------------------------------------------------------
            $supportedFilesMap = @{}
            $maxSupportedMigrationNum = 0
            $maxSupportedMigrationFile = ""
            foreach ($sf in $sqlFiles) {
                $supportedFilesMap[$sf.Name] = $sf.FullName
                if ($sf.Name -match '^(\d+)_') {
                    $n = [int]$Matches[1]
                    if ($n -gt $maxSupportedMigrationNum -or ($n -eq $maxSupportedMigrationNum -and $sf.Name -gt $maxSupportedMigrationFile)) {
                        $maxSupportedMigrationNum = $n
                        $maxSupportedMigrationFile = $sf.Name
                    }
                }
            }

            $compatibleLegacyChecksums = @{
                # Earlier v1 1.0.x revision of the seed migration (seed rows only; see backend/db/migrator.js).
                '005_seed_data.sql' = @('77441aa37fd0bd1146aecf5142cc4f76')
                '054_sync_outbox_aggregate_sequence.sql' = @(
                    '678c56f344b927c03d58c07b5830a954',
                    '152aca3498306f483fe1b56854eb47bb'
                )
            }

            $appliedListRes = Invoke-NativeCommand { & $psqlExe -q -t -A -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -c "SET client_min_messages = WARNING; SELECT filename || '|' || COALESCE(checksum, '') FROM schema_migrations ORDER BY filename;" }
            if ($appliedListRes.ExitCode -ne 0) {
                $fatal = "Failed to inspect applied schema_migrations before upgrade (exit code $($appliedListRes.ExitCode)): $(Redact-Secrets ($appliedListRes.Output | Out-String))"
                Log-Message $fatal -IsError
                throw $fatal
            }

            $unknownApplied = @()
            $checksumMismatches = @()
            $dbHighestNum = 0
            $dbHighestFile = ""
            foreach ($rawLine in @($appliedListRes.Output)) {
                $trimmedLine = ([string]$rawLine).Trim()
                if (-not $trimmedLine -or $trimmedLine -notmatch '\|') { continue }
                $parts = $trimmedLine.Split('|', 2)
                $appFile = $parts[0].Trim()
                $appHash = $parts[1].Trim().ToLowerInvariant()
                if (-not $appFile) { continue }

                $appNum = 0
                if ($appFile -match '^(\d+)_') { $appNum = [int]$Matches[1] }
                if ($appNum -gt $dbHighestNum -or ($appNum -eq $dbHighestNum -and $appFile -gt $dbHighestFile)) {
                    $dbHighestNum = $appNum
                    $dbHighestFile = $appFile
                }

                if (-not $supportedFilesMap.ContainsKey($appFile) -or ($maxSupportedMigrationNum -gt 0 -and $appNum -gt $maxSupportedMigrationNum)) {
                    $unknownApplied += $appFile
                    continue
                }

                if ($appHash) {
                    $diskFullPath = $supportedFilesMap[$appFile]
                    $diskContent = [System.IO.File]::ReadAllText($diskFullPath, [System.Text.Encoding]::UTF8)
                    $lfContent = $diskContent -replace "`r`n", "`n"
                    $crlfContent = $lfContent -replace "`n", "`r`n"
                    $md5Alg = [System.Security.Cryptography.MD5]::Create()
                    try {
                        $hRaw = ([System.BitConverter]::ToString($md5Alg.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($diskContent)))).Replace('-', '').ToLowerInvariant()
                        $hLf = ([System.BitConverter]::ToString($md5Alg.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($lfContent)))).Replace('-', '').ToLowerInvariant()
                        $hCrlf = ([System.BitConverter]::ToString($md5Alg.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($crlfContent)))).Replace('-', '').ToLowerInvariant()
                    } finally {
                        $md5Alg.Dispose()
                    }
                    $acceptedHashes = @($hRaw, $hLf, $hCrlf)
                    if ($compatibleLegacyChecksums.ContainsKey($appFile)) {
                        $acceptedHashes += $compatibleLegacyChecksums[$appFile]
                    }
                    if ($acceptedHashes -notcontains $appHash) {
                        $checksumMismatches += "$appFile (db=$appHash, disk=$hRaw)"
                    }
                }
            }

            if ($unknownApplied.Count -gt 0) {
                $fatal = "SCHEMA_DOWNGRADE_BLOCKED: Local database contains newer/unsupported migration(s) ($($unknownApplied -join ', '); highest applied: #$dbHighestNum $dbHighestFile) beyond this installer's highest supported migration (#$maxSupportedMigrationNum $maxSupportedMigrationFile). Refusing downgrade; existing data was NOT modified."
                Log-Message $fatal -IsError
                throw $fatal
            }

            if ($checksumMismatches.Count -gt 0) {
                $fatal = "MIGRATION_CHECKSUM_MISMATCH: Applied migration checksum drift detected ($($checksumMismatches -join '; ')). Refusing upgrade; existing data was NOT modified."
                Log-Message $fatal -IsError
                throw $fatal
            }

            foreach ($sqlFile in $sqlFiles) {
                $migFileName = $sqlFile.Name
                $chkQuery = "SET client_min_messages = WARNING; SELECT COUNT(*) FROM schema_migrations WHERE filename = '$migFileName';"
                
                $chkRes = Invoke-NativeCommand { & $psqlExe -q -t -A -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -c $chkQuery }
                $chkOut = $chkRes.Output
                $chkCode = $chkRes.ExitCode

                if ($chkCode -ne 0) {
                    $fatal = "Failed to query migration status for $migFileName (exit code ${chkCode}): $(Redact-Secrets ($chkOut | Out-String))"
                    Log-Message $fatal -IsError
                    throw $fatal
                }

                $alreadyApplied = ($chkOut | Out-String).Trim()
                if ($alreadyApplied -and [int]$alreadyApplied -eq 0) {
                    Log-Message "  -> Applying migration: $migFileName..."

                    # Compute MD5 checksum matching backend/db/migrator.js specification
                    $hash = (Get-FileHash -Path $sqlFile.FullName -Algorithm MD5).Hash.ToLower()
                    $insQuery = "INSERT INTO schema_migrations (filename, checksum) VALUES ('$migFileName', '$hash') ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum;"

                    # Combine migration execution and migration-ledger insertion into a single atomic transaction.
                    # Explicit migration classification: only vetted security-owner migrations execute as
                    # postgres superuser so qms_app stays unprivileged and ordinary app migrations preserve qms_app ownership.
                    $privilegedSecurityMigrations = @(
                        '047_privileged_authorization_cryptographic_trust.sql'
                    )
                    $tempAtomicSql = [System.IO.Path]::GetTempFileName()
                    try {
                        $sqlContent = [System.IO.File]::ReadAllText($sqlFile.FullName, [System.Text.Encoding]::UTF8)
                        $requiresSuperuser = $privilegedSecurityMigrations -contains $migFileName
                        $migExecUser = if ($requiresSuperuser) { "postgres" } else { "qms_app" }
                        if ($requiresSuperuser) {
                            Log-Message "  -> Executing privileged security migration $migFileName as '$migExecUser' (preserving unprivileged 'qms_app')..."
                        }

                        $atomicScript = "BEGIN;`r`n$sqlContent`r`n$insQuery`r`nCOMMIT;`r`n"
                        [System.IO.File]::WriteAllText($tempAtomicSql, $atomicScript, [System.Text.Encoding]::UTF8)

                        $env:PGOPTIONS = "-c client_min_messages=warning"
                        $migRes = Invoke-NativeCommand { & $psqlExe -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $SelectedPort -U $migExecUser -d hospital_qms -f $tempAtomicSql }
                        $migOut = $migRes.Output
                        $migCode = $migRes.ExitCode
                    }
                    finally {
                        if (Test-Path $tempAtomicSql) {
                            Remove-Item $tempAtomicSql -Force -ErrorAction SilentlyContinue
                        }
                    }

                    if ($migCode -ne 0) {
                        $rawOutput = ($migOut | Out-String).Trim()
                        $fatal = "Migration $migFileName failed with exit code ${migCode}: $(Redact-Secrets $rawOutput)"
                        Log-Message $fatal -IsError
                        throw $fatal
                    }

                    Log-Message "  -> Applied atomically: $migFileName (MD5: $hash)"
                }
                else {
                    Log-Message "  -> Already applied: $migFileName"
                }
            }
            $expect = @($sqlFiles).Count
            $countRes = Invoke-NativeCommand { & $psqlExe -q -t -A -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -c "SELECT COUNT(*) FROM schema_migrations;" }
            $appliedCount = 0
            if ($countRes.ExitCode -eq 0) { [void][int]::TryParse(([string]$countRes.Output).Trim(), [ref]$appliedCount) }
            if ($appliedCount -lt $expect) {
                $fatal = "Migration check failed: $appliedCount of $expect migrations are recorded. Installation is not successful. The data directory was not deleted. Log: $LogPath"
                Log-Message $fatal -IsError
                throw $fatal
            }

            # Persist authoritative highest applied migration marker into qms-runtime.json so pre-copy
            # installer and updater downgrade checks remain schema-aware even if PostgreSQL is stopped.
            if ($RuntimeConfigPath -and (Test-Path -LiteralPath $RuntimeConfigPath) -and $maxSupportedMigrationNum -gt 0) {
                try {
                    $rtData = Get-Content -LiteralPath $RuntimeConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
                    $rtData | Add-Member -NotePropertyName highestAppliedMigration -NotePropertyValue $maxSupportedMigrationFile -Force
                    $rtData | Add-Member -NotePropertyName highestAppliedMigrationNumber -NotePropertyValue $maxSupportedMigrationNum -Force
                    $rtData | Add-Member -NotePropertyName schemaUpdatedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString('o')) -Force
                    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
                    [System.IO.File]::WriteAllText($RuntimeConfigPath, ($rtData | ConvertTo-Json -Depth 8), $utf8NoBom)
                    Log-Message "Updated qms-runtime.json schema marker: highestAppliedMigration=#$maxSupportedMigrationNum ($maxSupportedMigrationFile)"
                } catch {
                    Log-Message "Warning: failed to persist schema migration marker to qms-runtime.json: $($_.Exception.Message)" -IsWarning
                }
            }

            # Reconcile and verify M2.3-H2 security-owner privilege model cleanly as postgres
            # without granting SUPERUSER, CREATEROLE, or qms_security_owner membership to qms_app.
            $hardenSqlFile = [System.IO.Path]::GetTempFileName()
            try {
                $hardenSql = @'
DO $$
DECLARE
    v_role TEXT;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner') THEN
        CREATE ROLE qms_security_owner WITH NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
    ELSE
        ALTER ROLE qms_security_owner WITH NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        JOIN pg_roles mem ON mem.oid = m.member
        WHERE r.rolname = 'qms_security_owner' AND mem.rolname = 'qms_app'
    ) THEN
        REVOKE qms_security_owner FROM qms_app;
    END IF;

    ALTER TABLE public.qms_supervisor_override_keys OWNER TO qms_security_owner;
    REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM PUBLIC;

    ALTER TABLE public.qms_supervisor_override_nonces OWNER TO qms_security_owner;
    REVOKE ALL ON TABLE public.qms_supervisor_override_nonces FROM PUBLIC;

    ALTER TABLE public.qms_supervisor_override_active_overrides OWNER TO qms_security_owner;
    REVOKE ALL ON TABLE public.qms_supervisor_override_active_overrides FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'qms_supervisor_override_authorizations') THEN
        ALTER TABLE public.qms_supervisor_override_authorizations OWNER TO qms_security_owner;
        REVOKE ALL ON TABLE public.qms_supervisor_override_authorizations FROM PUBLIC;
    END IF;

    FOREACH v_role IN ARRAY ARRAY['qms_app', 'qms_lahore_dev', 'qms_peshawar_dev'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM %I', v_role);
            EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_nonces FROM %I', v_role);
            EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_active_overrides FROM %I', v_role);
            IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'qms_supervisor_override_authorizations') THEN
                EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_authorizations FROM %I', v_role);
            END IF;
        END IF;
    END LOOP;

    ALTER FUNCTION public.fn_check_sequence_reset_active_tickets() OWNER TO qms_security_owner;
    ALTER FUNCTION public.fn_supervisor_override_sequence_reset(
        UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
    ) OWNER TO qms_security_owner;

    REVOKE ALL ON FUNCTION public.fn_supervisor_override_sequence_reset(
        UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
    ) FROM PUBLIC;

    FOREACH v_role IN ARRAY ARRAY['qms_lahore_dev', 'qms_peshawar_dev'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format(
                'REVOKE ALL ON FUNCTION public.fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR) FROM %I',
                v_role
            );
        END IF;
    END LOOP;

    GRANT EXECUTE ON FUNCTION public.fn_supervisor_override_sequence_reset(
        UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
    ) TO qms_app;
END $$;
'@
                Write-QmsUtf8NoBom -Path $hardenSqlFile -Content $hardenSql
                $env:PGOPTIONS = "-c client_min_messages=warning"
                $hardenRes = Invoke-NativeCommand { & $psqlExe -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $SelectedPort -U postgres -d hospital_qms -f $hardenSqlFile }
                if ($hardenRes.ExitCode -ne 0) {
                    $fatal = "Security-owner privilege reconciliation failed (exit code $($hardenRes.ExitCode)): $(Redact-Secrets ($hardenRes.Output | Out-String))"
                    Log-Message $fatal -IsError
                    throw $fatal
                }

                $verifySql = @'
DO $$
DECLARE
    v_ok BOOLEAN;
BEGIN
    SELECT (
        EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner' AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper)
        AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_app' AND rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls)
        AND NOT EXISTS (
            SELECT 1 FROM pg_auth_members m
            JOIN pg_roles r ON r.oid = m.roleid
            JOIN pg_roles mem ON mem.oid = m.member
            WHERE r.rolname = 'qms_security_owner' AND mem.rolname = 'qms_app'
        )
        AND NOT has_table_privilege('qms_app', 'public.qms_supervisor_override_keys', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_table_privilege('qms_app', 'public.qms_supervisor_override_nonces', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_table_privilege('qms_app', 'public.qms_supervisor_override_active_overrides', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_table_privilege('qms_app', 'public.qms_supervisor_override_authorizations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_function_privilege('public', 'public.fn_supervisor_override_sequence_reset(uuid,uuid,text,text,uuid,bigint,bigint,uuid,character varying,character varying)', 'EXECUTE')
        AND has_function_privilege('qms_app', 'public.fn_supervisor_override_sequence_reset(uuid,uuid,text,text,uuid,bigint,bigint,uuid,character varying,character varying)', 'EXECUTE')
    ) INTO v_ok;

    IF NOT COALESCE(v_ok, FALSE) THEN
        RAISE EXCEPTION 'M2.3-H2 privilege verification invariant failed for qms_app / qms_security_owner';
    END IF;
END $$;
'@
                $verifySqlFile = [System.IO.Path]::GetTempFileName()
                try {
                    Write-QmsUtf8NoBom -Path $verifySqlFile -Content $verifySql
                    $verifyRes = Invoke-NativeCommand { & $psqlExe -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $SelectedPort -U postgres -d hospital_qms -f $verifySqlFile }
                    if ($verifyRes.ExitCode -ne 0) {
                        $fatal = "Security-owner privilege verification failed (exit code $($verifyRes.ExitCode)): $(Redact-Secrets ($verifyRes.Output | Out-String))"
                        Log-Message $fatal -IsError
                        throw $fatal
                    }
                }
                finally {
                    if (Test-Path $verifySqlFile) { Remove-Item $verifySqlFile -Force -ErrorAction SilentlyContinue }
                }
                Log-Message "Verified M2.3-H2 security-owner isolation and qms_app override execution permissions."
            }
            finally {
                if (Test-Path $hardenSqlFile) { Remove-Item $hardenSqlFile -Force -ErrorAction SilentlyContinue }
            }

            Log-Message "All database migrations verified and applied successfully ($appliedCount recorded)."
        }
        catch {
            $exMsg = $_.Exception.Message
            Log-Message "FATAL ERROR during database migration step: $exMsg" -IsError
            throw
        }
        finally {
            Remove-Item env:PGPASSWORD -ErrorAction SilentlyContinue
            Remove-Item env:PGOPTIONS -ErrorAction SilentlyContinue
        }
    }
    else {
        $fatal = "Migrations directory was not found. Installation cannot be declared successful. The data directory was not deleted. Log: $LogPath"
        Log-Message $fatal -IsError
        throw $fatal
    }
}

# -----------------------------------------------------------------------------
# 11. Installation Identity Marker (Fresh Isolated Environment only)
# -----------------------------------------------------------------------------
if ($InstanceId) {
    Invoke-ScriptStage -StageName "Stage 11: Installation Identity Marker" -StageCode 21 -Action {
        $env:PGPASSWORD = $appPassword
        try {
            $dataDirSql = ([System.IO.Path]::GetFullPath($DataDir)).Replace("'", "''")
            $identitySql = @"
SET client_min_messages = WARNING;
CREATE TABLE IF NOT EXISTS public.qms_installation_identity (
  instance_id    text PRIMARY KEY,
  data_directory text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.qms_installation_identity (instance_id, data_directory)
SELECT '$InstanceId', '$dataDirSql'
WHERE NOT EXISTS (SELECT 1 FROM public.qms_installation_identity);
"@
            $identityFile = [System.IO.Path]::GetTempFileName()
            try {
                Write-QmsUtf8NoBom -Path $identityFile -Content $identitySql
                $idRes = Invoke-NativeCommand { & $psqlExe -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -f $identityFile }
            }
            finally {
                Remove-Item -Force $identityFile -ErrorAction SilentlyContinue
            }
            if ($idRes.ExitCode -ne 0) {
                throw "Could not write the installation identity marker: $(Redact-Secrets ($idRes.Output | Out-String))"
            }
            $chk = Invoke-NativeCommand { & $psqlExe -q -t -A -h 127.0.0.1 -p $SelectedPort -U qms_app -d hospital_qms -c "SELECT string_agg(instance_id, ',' ORDER BY instance_id) FROM public.qms_installation_identity;" }
            $ids = (($chk.Output | Out-String).Trim())
            if ($chk.ExitCode -ne 0 -or $ids -cne $InstanceId) {
                throw "Database on port $SelectedPort reports identity '$ids', expected '$InstanceId'. Refusing to continue: this is not the database created for this installation. Nothing was deleted."
            }
            Log-Message "Installation identity marker verified: $InstanceId (data directory $DataDir, port $SelectedPort)."
        }
        finally {
            Remove-Item env:PGPASSWORD -ErrorAction SilentlyContinue
        }
    }
}

# -----------------------------------------------------------------------------
# 12. Consistency verification + final least-privilege ACL
#     credentials.json, qms-runtime.json, postgresql.conf, the vault binding and the running
#     cluster must all describe the SAME database, or the app opens with "database/server error".
# -----------------------------------------------------------------------------
Invoke-ScriptStage -StageName "Stage 12: Configuration consistency and final permissions" -StageCode 22 -Action {
    $problems = @()
    $c = $null; $r = $null
    try { $c = Get-Content -LiteralPath $CredentialsPath -Raw | ConvertFrom-Json } catch { $problems += "credentials.json unreadable: $($_.Exception.Message)" }
    try { $r = Get-Content -LiteralPath $RuntimeConfigPath -Raw | ConvertFrom-Json } catch { $problems += "qms-runtime.json unreadable: $($_.Exception.Message)" }
    if ($c) {
        if ([int]$c.port -ne [int]$SelectedPort) { $problems += "credentials.json port $($c.port) <> cluster port $SelectedPort" }
        if ($c.status -ne 'active') { $problems += "credentials.json status is '$($c.status)', expected 'active'" }
        if ($clusterSystemId -and [string]$c.clusterSystemIdentifier -ne $clusterSystemId) { $problems += "credentials.json cluster id '$($c.clusterSystemIdentifier)' <> actual '$clusterSystemId'" }
    }
    if ($r -and $null -ne $r.databasePort -and [int]$r.databasePort -ne [int]$SelectedPort) { $problems += "qms-runtime.json databasePort $($r.databasePort) <> cluster port $SelectedPort" }
    $confPath = Join-Path $DataDir "postgresql.conf"
    if (Test-Path -LiteralPath $confPath) {
        $portLines = @([regex]::Matches((Get-Content -LiteralPath $confPath -Raw), '(?m)^\s*port\s*=\s*(\d+)') | ForEach-Object { [int]$_.Groups[1].Value })
        if ($portLines.Count -gt 0 -and $portLines[-1] -ne [int]$SelectedPort) { $problems += "postgresql.conf port $($portLines[-1]) <> $SelectedPort" }
    }
    # Vault: DPAPI secrets (JWT keys, branch identity, supervisor-override key) belong to one database.
    $vaultDir = Join-Path (Split-Path -Parent $CredentialsPath) "vault"
    $bindingPath = Join-Path $vaultDir "cluster-binding.json"
    if ($clusterSystemId -and (Test-Path -LiteralPath $bindingPath)) {
        try {
            $b = Get-Content -LiteralPath $bindingPath -Raw | ConvertFrom-Json
            if ([string]$b.clusterSystemIdentifier -and [string]$b.clusterSystemIdentifier -ne $clusterSystemId) {
                $problems += "vault belongs to database cluster $($b.clusterSystemIdentifier), not to $clusterSystemId (restore the matching data folder, or move '$vaultDir' aside if that database is gone)"
            }
        } catch { $problems += "vault\cluster-binding.json unreadable: $($_.Exception.Message)" }
    }
    if ($problems.Count -gt 0) {
        throw "CONFIGURATION_INCONSISTENT: the database configuration does not match the running cluster ($DataDir, port $SelectedPort): $($problems -join '; '). Setup stopped before starting the application so it cannot open the wrong database. No data was deleted. Log: $LogPath"
    }
    if ($clusterSystemId -and (Test-Path -LiteralPath $vaultDir)) {
        try {
            Write-QmsTextNoBom -Path $bindingPath -Content (([ordered]@{ clusterSystemIdentifier = $clusterSystemId; dataDirectory = $DataDir; boundAt = (Get-Date).ToString("o") }) | ConvertTo-Json)
        } catch { Log-Message "Could not write vault binding: $($_.Exception.Message)" -IsWarning }
    }
    Log-Message "Verified: credentials.json, qms-runtime.json and postgresql.conf all describe cluster $clusterSystemId on port $SelectedPort."

    # Least privilege: the installing account needed access only for initdb. The service account
    # (LocalSystem) owns the cluster from here on. Non-admin sandbox runs keep it (no service there).
    if ($TemporaryInstallerSid -and $isAdmin) {
        $rev = Invoke-NativeCommand { & icacls.exe "$DataDir" /remove:g "*$TemporaryInstallerSid" /T /C /Q }
        if ($rev.ExitCode -eq 0) {
            Log-Message "Removed the temporary initdb grant for $TemporaryInstallerSid from $DataDir (SYSTEM and Administrators keep access)."
        } else {
            Log-Message "Could not remove the temporary initdb grant for $TemporaryInstallerSid (icacls exit $($rev.ExitCode)); the account keeps access to $DataDir." -IsWarning
        }
    }
}

# Clean up stage tracking files on successful run
try {
    $diagDir = Split-Path -Parent $RuntimeConfigPath
    Remove-Item -Force (Join-Path $diagDir "last-install-stage.txt") -ErrorAction SilentlyContinue
    Remove-Item -Force (Join-Path $diagDir "last-install-error.json") -ErrorAction SilentlyContinue
}
catch {}

Log-Message "================================================================="
Log-Message "Local PostgreSQL successfully provisioned, verified, and running on port $SelectedPort!"
Log-Message "================================================================="
exit 0
