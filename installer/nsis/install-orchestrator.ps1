#Requires -Version 5.1
<#
.SYNOPSIS
  HitzQMS V2 staged installation orchestrator (Main Server path).

.DESCRIPTION
  Runs named installation stages with timeouts, stage markers, and redacted logs.
  Never deletes pgdata, credentials, media, or backups.
  Exit codes: 0 success; 11-29 stage failures (mapped for NSIS); 30 cancel/preflight; 32 ownership refuse; 33 schema downgrade refuse.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = '',
  # Validated after the log file is opened. ValidateSet here made an empty
  # InstallAction exit 1 before any installer log or pg-install.log existed.
  [string]$InstallAction = '',
  [string]$InstallRole = '',
  [string]$LocalWorkstation = '0',
  [string]$InstallerVersion = '2.0.3',
  [string]$BackendUser = '',
  [string]$PgBinDir = '',
  [string]$MigrationsDir = '',
  [string]$ProgramDataDir = '',
  # Root of Fresh Isolated Environment instances (tests may redirect it).
  [string]$InstancesRootDir = '',
  # Optional first InstallerLogs candidate (NSIS passes the instances root for isolated installs
  # so nothing is written into the previous installation's directory).
  [string]$LogRootDir = '',
  # Local UI role preset for Main Server + Dispenser (requires -LocalWorkstation 1).
  [string]$DeviceRole = '',
  [switch]$AllowUnverifiedBackup,
  # v1 (1.0.x) data folder. v1 servers/clients kept everything here; v2 upgrades them in place.
  [string]$LegacyProgramDataDir = ''
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Installation identity
#   default   : C:\ProgramData\HitzQMS, HitzQMS-PostgreSQL, HitzQMS-Backend
#   isolated  : C:\ProgramData\HitzQMS-Instances\<id>, HitzQMS-PostgreSQL-<id>, HitzQMS-Backend-<id>
# isolated_server always creates a NEW identity and never reads, reuses, changes or deletes
# the previous installation's data, credentials, configuration or services. Every other
# server action works on the ACTIVE identity (active-instance.txt pointer, else default).
# ---------------------------------------------------------------------------
$script:DefaultProgramData = if ($ProgramDataDir) { $ProgramDataDir } else { 'C:\ProgramData\HitzQMS' }
$script:InstancesRoot = if ($InstancesRootDir) { $InstancesRootDir } else { 'C:\ProgramData\HitzQMS-Instances' }
$script:ActivePointerPath = Join-Path $script:InstancesRoot 'active-instance.txt'
$script:InstanceIdPattern = '^iso-[0-9]{8}-[0-9a-f]{6,12}$'
$script:InstanceId = ''
$script:IsNewIsolatedInstance = ($InstallAction -eq 'isolated_server')
$script:InstanceDirCreated = $false
$script:InstanceResolveError = ''

function New-QmsInstanceId {
  $bytes = New-Object byte[] 3
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  return ('iso-{0}-{1}' -f (Get-Date).ToString('yyyyMMdd'), $hex)
}

if ($script:IsNewIsolatedInstance) {
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    $candidateId = New-QmsInstanceId
    if (-not (Test-Path -LiteralPath (Join-Path $script:InstancesRoot $candidateId))) { $script:InstanceId = $candidateId; break }
  }
  if (-not $script:InstanceId) { $script:InstanceResolveError = 'Could not allocate a new unique instance id.' }
} elseif (Test-Path -LiteralPath $script:ActivePointerPath) {
  try {
    $pointerId = ([string](Get-Content -LiteralPath $script:ActivePointerPath -TotalCount 1 -ErrorAction Stop)).Trim()
    if ($pointerId -cmatch $script:InstanceIdPattern -and (Test-Path -LiteralPath (Join-Path $script:InstancesRoot $pointerId))) {
      $script:InstanceId = $pointerId
    } else {
      $script:InstanceResolveError = "Active instance pointer $($script:ActivePointerPath) is invalid or names a missing instance directory. Setup will not guess another installation."
    }
  } catch {
    $script:InstanceResolveError = "Active instance pointer $($script:ActivePointerPath) could not be read: $($_.Exception.Message)"
  }
}

if ($script:InstanceId) {
  $script:UniversalProgramData = Join-Path $script:InstancesRoot $script:InstanceId
  $script:UniversalPgService = 'HitzQMS-PostgreSQL-' + $script:InstanceId
  $script:UniversalBackendTask = 'HitzQMS-Backend-' + $script:InstanceId
  $script:HttpPortRange = @(5220, 5299)
  $script:DbPortRange = @(5450, 5499)
} elseif ($script:InstanceResolveError) {
  # Fail closed (same as the backend and NSIS): never fall back to another installation's folder.
  $script:UniversalProgramData = Join-Path $script:InstancesRoot '_invalid-active-instance'
  $script:UniversalPgService = 'HitzQMS-PostgreSQL-invalid'
  $script:UniversalBackendTask = 'HitzQMS-Backend-invalid'
  $script:HttpPortRange = @(5220, 5299)
  $script:DbPortRange = @(5450, 5499)
} else {
  $script:UniversalProgramData = $script:DefaultProgramData
  $script:UniversalPgService = 'HitzQMS-PostgreSQL'
  $script:UniversalBackendTask = 'HitzQMS-Backend'
  $script:HttpPortRange = @(5200, 5215)
  $script:DbPortRange = @(5435, 5445)
}
$script:UniversalUpdaterService = 'HitzQMS-Updater'
$script:LegacyPgService = 'HospitalQMS-PostgreSQL'
$script:LegacyBackendTask = 'HospitalQMS-Backend'
if ($env:QMS_TEST_MODE -eq '1') {
  # Sandboxed tests run on PCs that may have a real HitzQMS / v1 installation: never address the
  # real service, task or port range from a test run.
  if ($env:QMS_TEST_PG_SERVICE_NAME) { $script:UniversalPgService = $env:QMS_TEST_PG_SERVICE_NAME }
  if ($env:QMS_TEST_BACKEND_TASK_NAME) { $script:UniversalBackendTask = $env:QMS_TEST_BACKEND_TASK_NAME }
  if ($env:QMS_TEST_LEGACY_SERVICE_NAME) { $script:LegacyPgService = $env:QMS_TEST_LEGACY_SERVICE_NAME }
  if ($env:QMS_TEST_LEGACY_TASK_NAME) { $script:LegacyBackendTask = $env:QMS_TEST_LEGACY_TASK_NAME }
  if ($env:QMS_TEST_DB_PORT_RANGE -match '^(\d+)-(\d+)$') { $script:DbPortRange = @([int]$Matches[1], [int]$Matches[2]) }
}
$script:UniversalHttpPort = $script:HttpPortRange[0]
$script:UniversalDbPort = $script:DbPortRange[0]
function Redact-Secrets([string]$text) {
  if (-not $text) { return $text }
  $s = $text -replace '(?i)(password\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]'
  $s = $s -replace '(?i)(--pwfile=\S+)', '--pwfile=[REDACTED]'
  $s = $s -replace '(?i)(token\s*[:=]\s*)[^\s,;]+', '$1[REDACTED]'
  $s = $s -replace '(?i)(postgres(?:ql)?://[^:]+:)[^@]+(@)', '$1[REDACTED]$2'
  $s = $s -replace '(?i)("password"\s*:\s*")[^"]+(")', '$1[REDACTED]$2'
  return $s
}

function Resolve-LogRoot {
  $candidates = @()
  if ($LogRootDir) { $candidates += $LogRootDir }
  if ($script:IsNewIsolatedInstance) { $candidates += (Join-Path $script:InstancesRoot 'InstallerLogs') }
  $candidates += @(
    (Join-Path $script:UniversalProgramData 'InstallerLogs'),
    (Join-Path $env:ProgramData 'HitzQMS\InstallerLogs'),
    (Join-Path $env:TEMP 'HitzQMS-InstallerLogs')
  )
  foreach ($c in $candidates) {
    try {
      if (-not (Test-Path -LiteralPath $c)) {
        New-Item -ItemType Directory -Force -Path $c | Out-Null
      }
      $probe = Join-Path $c '.write-probe'
      Set-Content -LiteralPath $probe -Value 'ok' -Force
      Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
      return $c
    } catch {}
  }
  return $env:TEMP
}

$script:LogRoot = Resolve-LogRoot
$script:RunId = (Get-Date).ToString('yyyyMMdd-HHmmss')
$script:LogFile = Join-Path $script:LogRoot ("install-v2-{0}.log" -f $script:RunId)
$script:StageFile = Join-Path $script:LogRoot 'current-stage.txt'
$script:ReportFile = Join-Path $script:LogRoot ("install-report-{0}.json" -f $script:RunId)
$script:LegacyStageFile = Join-Path $script:UniversalProgramData 'last-install-stage.txt'
$script:StageResults = [System.Collections.Generic.List[object]]::new()

# What existed BEFORE this run - the failure dialog states facts from these, never a fixed text.
$script:LegacyProgramData = if ($LegacyProgramDataDir) { $LegacyProgramDataDir } else { 'C:\ProgramData\HospitalQMS' }
$script:PgDataDir = Join-Path $script:UniversalProgramData 'pgdata'
$script:HadClusterAtStart = Test-Path -LiteralPath (Join-Path $script:PgDataDir 'PG_VERSION')
$script:LegacyClusterAtStart = (-not $script:IsNewIsolatedInstance) -and (Test-Path -LiteralPath (Join-Path $script:LegacyProgramData 'pgdata\PG_VERSION'))
$script:VerifiedBackupPath = ''
$script:LegacyMigrated = $false
$script:LegacyMigrationReport = $null
# A v1 copy made by an earlier run whose installation did not finish; this run completes it.
$script:LegacyMigrationPending = $false
$script:OutcomeFile = Join-Path $script:LogRoot 'last-install-outcome.txt'

function Write-NoBomText([string]$Path, [string]$Content) {
  [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding $false))
}

# Plain statements of what happened to the data, checked on disk at the moment of writing.
# NSIS shows these lines in the final dialog instead of a fixed "were preserved" sentence.
function Get-DataOutcomeLines([bool]$Succeeded) {
  $lines = @()
  $hasNow = Test-Path -LiteralPath (Join-Path $script:PgDataDir 'PG_VERSION')
  if ($script:LegacyMigrated) {
    $lines += "Your HitzQMS v1 database was copied (verified) from $($script:LegacyProgramData) to $($script:UniversalProgramData). The v1 folder itself was not changed."
    if (-not $Succeeded) {
      $lines += "The v1 database service and v1 backend task were stopped and disabled for the upgrade, so the Main Server is not running now. The program files on this PC are already HitzQMS v2, so v1 cannot simply be started again. Fix the problem above and run Setup again (choose Upgrade): it continues with the verified copy."
    }
  } elseif ($script:LegacyClusterAtStart) {
    $lines += "Your HitzQMS v1 database in $($script:LegacyProgramData) was not changed."
  }
  if ($script:HadClusterAtStart) {
    if ($hasNow) { $lines += "The existing database in $($script:PgDataDir) was kept; it was not deleted or re-created." }
    else { $lines += "WARNING: $($script:PgDataDir) no longer contains a database (PG_VERSION missing). Do not run Setup again; restore from the backup below and contact support." }
  } elseif (-not $script:LegacyMigrated) {
    if ($hasNow) {
      $lines += $(if ($Succeeded) { "No database existed before; a new empty database was created in $($script:PgDataDir)." } else { "No database existed before this run. This run created a NEW, EMPTY database in $($script:PgDataDir); it holds no hospital data. Run Setup again and choose Repair to finish." })
    } else {
      $lines += "No database existed before this run and none was created."
    }
  }
  if ($script:VerifiedBackupPath) { $lines += "Verified backup taken before any change: $($script:VerifiedBackupPath)" }
  return ,$lines
}

function Write-DataOutcome([bool]$Succeeded) {
  try { Write-NoBomText -Path $script:OutcomeFile -Content ((Get-DataOutcomeLines $Succeeded) -join "`r`n") } catch {}
}

function Write-InstallLog([string]$Message, [string]$Level = 'INFO') {
  $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, (Redact-Secrets $Message)
  Write-Host $line
  try { Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8 } catch {}
}

function Set-CurrentStage([string]$Name) {
  try {
    [System.IO.File]::WriteAllText($script:StageFile, $Name, (New-Object System.Text.UTF8Encoding $false))  # no BOM: the installer dialog shows a BOM as junk characters
    # A new isolated instance folder is created only by Stage 2 (which requires that it does not
    # exist yet); the stage marker must not create it earlier.
    if (($script:IsNewIsolatedInstance -and -not $script:InstanceDirCreated) -or $script:InstanceResolveError) { Write-InstallLog "STAGE: $Name"; return }
    $parent = Split-Path -Parent $script:LegacyStageFile
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    if (Test-Path -LiteralPath (Split-Path -Parent $script:LegacyStageFile) -PathType Container -ErrorAction SilentlyContinue) {
      # No BOM: Set-Content -Encoding UTF8 wrote one, and NSIS displayed it as "(BOM junk characters)FAILED: ...".
      Write-NoBomText -Path $script:LegacyStageFile -Content $Name
    }
  } catch {}
  Write-InstallLog "STAGE: $Name"
}

function ConvertTo-WindowsProcessArgument {
  param([AllowNull()][string]$Value)

  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }

  # ProcessStartInfo.Arguments is one Windows command line. Quote every value
  # explicitly, including the backslashes required before quotes and at the
  # end of a quoted value for CommandLineToArgvW-compatible parsing.
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"{0}"' -f $escaped
}

function Stop-ProcessTree {
  param([Parameter(Mandatory = $true)][int]$RootPid)

  $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId = {0}" -f $RootPid) -ErrorAction SilentlyContinue)
  foreach ($child in $children) {
    Stop-ProcessTree -RootPid ([int]$child.ProcessId)
  }
  Stop-Process -Id $RootPid -Force -ErrorAction SilentlyContinue
}

function Invoke-ExternalTimed {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$ArgumentList = @(),
    [int]$TimeoutSec = 600,
    [string]$StageName = 'external'
  )

  $argLine = (($ArgumentList | ForEach-Object { ConvertTo-WindowsProcessArgument $_ }) -join ' ')
  Write-InstallLog "Starting timed process ($TimeoutSec s): $FilePath $argLine"

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $FilePath
  $startInfo.Arguments = $argLine
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    if (-not $process.Start()) {
      throw "Stage '$StageName' could not be started: $FilePath"
    }

    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSec * 1000)) {
      Stop-ProcessTree -RootPid $process.Id
      throw "Stage '$StageName' timed out after ${TimeoutSec}s. Child: $FilePath"
    }
    $process.WaitForExit()

    $code = $process.ExitCode
    $out = $stdoutTask.Result
    $err = $stderrTask.Result
    if ($out) { Write-InstallLog (Redact-Secrets $out.Trim()) }
    if ($err) { Write-InstallLog (Redact-Secrets $err.Trim()) 'WARN' }
    if ($code -ne 0) {
      Write-InstallLog "Stage '$StageName' exited with code $code" 'ERROR'
    }
    return $code
  }
  finally {
    $process.Dispose()
  }
}

function Complete-Stage([string]$Name, [bool]$Ok, [int]$ExitCode, [string]$Detail = '') {
  $script:StageResults.Add([pscustomobject]@{
    stage = $Name
    ok = $Ok
    exitCode = $ExitCode
    detail = $Detail
    at = (Get-Date).ToUniversalTime().ToString('o')
  }) | Out-Null
  if (-not $Ok) {
    Write-InstallLog "FAILED stage '$Name' exit=$ExitCode $Detail" 'ERROR'
  } else {
    Write-InstallLog "OK stage '$Name'"
  }
}

function Fail-Stage([string]$Name, [int]$Code, [string]$Detail) {
  Complete-Stage $Name $false $Code $Detail
  Set-CurrentStage "FAILED: $Name"
  # The precise reason (what failed + what to do) for the failure dialog; one line, no BOM.
  try {
    $why = (Redact-Secrets ([string]$Detail)) -replace '[\r\n]+', ' '
    if ($why.Length -gt 450) { $why = $why.Substring(0, 450) + ' ... (see log)' }
    Write-NoBomText -Path (Join-Path $script:LogRoot 'last-install-error.txt') -Content $why
  } catch {}
  Write-DataOutcome $false
  foreach ($l in (Get-DataOutcomeLines $false)) { Write-InstallLog "DATA: $l" }
  try {
    @{
      ok = $false
      product = 'HitzQMS'
      version = $InstallerVersion
      installAction = $InstallAction
      installRole = $InstallRole
      localWorkstation = $LocalWorkstation
      instanceId = $(if ($script:InstanceId) { $script:InstanceId } else { 'default' })
      programDataDir = $script:UniversalProgramData
      failedStage = $Name
      exitCode = $Code
      detail = $Detail
      logFile = $script:LogFile
      stages = $script:StageResults
      timestamp = (Get-Date).ToUniversalTime().ToString('o')
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $script:ReportFile -Encoding UTF8
  } catch {}
  exit $Code
}

# v1 builds (appId com.hospital.queuemanagement / .client) registered a DIFFERENT uninstall entry
# for the SAME folder (C:\Program Files\Hospital-QMS). Left behind, "uninstalling" that old entry
# later deletes HitzQMS v2's program files. The key is exported to a .reg file, then removed; its
# uninstaller is never run.
function Remove-QmsLegacyUninstallEntries {
  if ($env:QMS_TEST_MODE -eq '1') { Write-InstallLog 'TEST MODE: v1 uninstall entries not inspected.'; return }
  try { $target = ([System.IO.Path]::GetFullPath($InstallDir)).TrimEnd('\') } catch { return }
  foreach ($root in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')) {
    foreach ($k in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
      try {
        $p = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction Stop
        if (-not $p.DisplayName -or ([string]$p.DisplayName) -notmatch 'HitzQMS|Hospital ?Queue|HospitalQMS|Hospital-QMS') { continue }
        if (([string]$p.DisplayVersion) -notmatch '^1\.') { continue }
        $loc = ([string]$p.InstallLocation).Trim('"').TrimEnd('\')
        $un = [string]$p.UninstallString
        $sameDir = ($loc -and $loc -ieq $target) -or ($un -and $un.ToLowerInvariant().Contains($target.ToLowerInvariant()))
        if (-not $sameDir) { Write-InstallLog "Kept v1 uninstall entry '$($p.DisplayName) $($p.DisplayVersion)': it points at another folder ($loc)."; continue }
        $bk = Join-Path $script:LogRoot ('v1-uninstall-entry-{0}-{1}.reg' -f $k.PSChildName, $script:RunId)
        & reg.exe export "$($k.Name)" "$bk" /y 2>&1 | Out-Null
        Remove-Item -LiteralPath $k.PSPath -Recurse -Force -ErrorAction Stop
        Write-InstallLog "Removed v1 uninstall entry '$($p.DisplayName) $($p.DisplayVersion)' because it shares $target with this version (uninstalling it would delete HitzQMS v2). Registry backup: $bk"
      } catch { Write-InstallLog "Could not inspect uninstall entry $($k.PSChildName): $($_.Exception.Message)" 'WARN' }
    }
  }
}

# After a successful v2 installation that took over a v1 server: remove the (already stopped and
# disabled) v1 service, task and firewall rule so the PC never runs two copies. The v1 data
# folder stays as a labelled rollback copy.
function Remove-QmsLegacyServerRuntime {
  foreach ($svcName in @($script:LegacyPgService)) {
    if (Get-Service -Name $svcName -ErrorAction SilentlyContinue) {
      Stop-Service -Name $svcName -Force -ErrorAction SilentlyContinue
      & sc.exe delete $svcName 2>&1 | Out-Null
      Write-InstallLog "Removed v1 service $svcName (data stays in $($script:LegacyProgramData))."
    }
  }
  if (Get-ScheduledTask -TaskName $script:LegacyBackendTask -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $script:LegacyBackendTask -Confirm:$false -ErrorAction SilentlyContinue
    Write-InstallLog 'Removed v1 scheduled task HospitalQMS-Backend.'
  }
  try {
    $rules = @(Get-NetFirewallRule -DisplayName 'Hospital QMS Backend*' -ErrorAction SilentlyContinue)
    if ($rules.Count -gt 0) { $rules | Remove-NetFirewallRule -ErrorAction SilentlyContinue; Write-InstallLog "Removed $($rules.Count) v1 firewall rule(s) 'Hospital QMS Backend*'." }
  } catch {}
}

function Ensure-StandardUserAcl([string]$RuntimePath, [string]$ParentDir) {
  try {
    if (Test-Path $ParentDir) {
      & icacls.exe "$ParentDir" /grant "BUILTIN\Users:(OI)(CI)(RX)" "*S-1-5-32-545:(OI)(CI)(RX)" 2>&1 | Out-Null
    }
    if (Test-Path $RuntimePath) {
      & icacls.exe "$RuntimePath" /grant:r "SYSTEM:(F)" "Administrators:(F)" "BUILTIN\Users:(R)" "*S-1-5-32-545:(R)" 2>&1 | Out-Null
    }
    Write-InstallLog "Standard user Read-Only ACL ensured on $RuntimePath"
  } catch {
    Write-InstallLog "Warning ensuring standard user ACL: $_" 'WARN'
  }
}

# Resolve paths
if (-not $PgBinDir) {
  $PgBinDir = Join-Path $InstallDir 'resources\pgsql\bin'
}
if (-not $MigrationsDir) {
  $MigrationsDir = Join-Path $InstallDir 'resources\app\backend\db\migrations'
}

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$pgScript = $null
foreach ($c in @(
  (Join-Path $InstallDir 'resources\installer\postgresql\install-pg.ps1'),
  (Join-Path $InstallDir 'resources\app\installer\postgresql\install-pg.ps1'),
  (Join-Path $InstallDir 'installer\postgresql\install-pg.ps1')
)) { if (Test-Path -LiteralPath $c) { $pgScript = $c; break } }

$backupScript = $null
foreach ($c in @(
  (Join-Path $InstallDir 'resources\installer\postgresql\backup-before-upgrade.ps1'),
  (Join-Path $InstallDir 'resources\app\installer\postgresql\backup-before-upgrade.ps1'),
  (Join-Path $InstallDir 'installer\postgresql\backup-before-upgrade.ps1')
)) { if (Test-Path -LiteralPath $c) { $backupScript = $c; break } }

$legacyScript = $null
foreach ($c in @(
  (Join-Path $InstallDir 'resources\installer\postgresql\migrate-legacy-v1.ps1'),
  (Join-Path $InstallDir 'installer\postgresql\migrate-legacy-v1.ps1')
)) { if (Test-Path -LiteralPath $c) { $legacyScript = $c; break } }

$backendScript = $null
foreach ($c in @(
  (Join-Path $InstallDir 'resources\installer\backend\install-backend-service.ps1'),
  (Join-Path $InstallDir 'resources\app\installer\backend\install-backend-service.ps1')
)) { if (Test-Path -LiteralPath $c) { $backendScript = $c; break } }

$videoScript = $null
foreach ($c in @(
  (Join-Path $InstallDir 'resources\video-tools\provision-video-tools.ps1'),
  (Join-Path $InstallDir 'resources\app\installer\video-tools\provision-video-tools.ps1')
)) { if (Test-Path -LiteralPath $c) { $videoScript = $c; break } }

$updaterScript = $null
foreach ($c in @(
  (Join-Path $InstallDir 'resources\installer\updater\install-updater-service.ps1'),
  (Join-Path $InstallDir 'resources\app\installer\updater\install-updater-service.ps1'),
  (Join-Path $InstallDir 'installer\updater\install-updater-service.ps1')
)) { if (Test-Path -LiteralPath $c) { $updaterScript = $c; break } }

$enableLocalScript = Join-Path $PSScriptRoot 'enable-local-workstation.ps1'
if (-not (Test-Path -LiteralPath $enableLocalScript)) {
  $enableLocalScript = Join-Path $InstallDir 'resources\app\installer\nsis\enable-local-workstation.ps1'
}

Write-InstallLog "HitzQMS V2 orchestrator start action=$InstallAction role=$InstallRole localWorkstation=$LocalWorkstation version=$InstallerVersion"
Write-InstallLog "InstallDir=$InstallDir Log=$script:LogFile"
$allowedActions = @('fresh_server','isolated_server','upgrade_server','repair_server','workstation','repair_workstation')
if ($LocalWorkstation -ne '0' -and $LocalWorkstation -ne '1') { $LocalWorkstation = '0' }
$allowedDeviceRoles = @('', 'dispenser', 'counter', 'reception', 'waiting', 'department')
if ($allowedDeviceRoles -notcontains $DeviceRole) {
  Fail-Stage 'Stage 0: Orchestrator arguments' 30 "Invalid DeviceRole='$DeviceRole'."
}
if ($DeviceRole -and $LocalWorkstation -ne '1') {
  Fail-Stage 'Stage 0: Orchestrator arguments' 30 "DeviceRole='$DeviceRole' requires LocalWorkstation=1 (Main Server + local device)."
}
if ($InstallAction -eq 'isolated_server' -and $InstallRole -ne 'server') {
  Fail-Stage 'Stage 0: Orchestrator arguments' 30 'isolated_server requires InstallRole=server.'
}
if ($script:InstanceResolveError) {
  Fail-Stage 'Stage 0: Installation identity' 30 $script:InstanceResolveError
}
Write-InstallLog ("Installation identity: {0} dataDir={1} pgService={2} backendTask={3} httpRange={4}-{5} dbRange={6}-{7} newIsolated={8}" -f $(if ($script:InstanceId) { $script:InstanceId } else { 'default' }), $script:UniversalProgramData, $script:UniversalPgService, $script:UniversalBackendTask, $script:HttpPortRange[0], $script:HttpPortRange[1], $script:DbPortRange[0], $script:DbPortRange[1], $script:IsNewIsolatedInstance)
if (-not $InstallDir -or -not (Test-Path -LiteralPath $InstallDir)) {
  Fail-Stage 'Stage 0: Orchestrator arguments' 30 "InstallDir missing: $InstallDir"
}
if ($allowedActions -notcontains $InstallAction -or @('server','client') -notcontains $InstallRole) {
  Fail-Stage 'Stage 0: Orchestrator arguments' 30 "Invalid InstallAction='$InstallAction' InstallRole='$InstallRole'. An empty InstallAction used to exit 1 before this log existed."
}

# ---------------------------------------------------------------------------
# Stage 1 — Preflight
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 1: Pre-flight checks'
try {
  $os = [Environment]::OSVersion.Version
  if ($os.Major -lt 10) { throw 'Windows 10/11 x64 required' }
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'Windows x64 required' }
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin -and $InstallRole -eq 'server') {
    if ($env:QMS_ALLOW_NON_ADMIN -eq "1" -or $env:QMS_TEST_MODE -eq "1") {
      Write-InstallLog "Non-admin execution permitted via test/dev override." 'WARN'
    } else {
      throw 'Administrator elevation required for Main Server installation'
    }
  }
  if (-not (Test-Path -LiteralPath $InstallDir)) { throw "InstallDir missing: $InstallDir" }

  # Disk space: application runtime on the install drive; database, logs and the pre-upgrade
  # backup on the ProgramData drive. Requirements on the same drive are added together and the
  # exact shortfall is reported (exit 11 used to say only "need at least 2 GB").
  $requirements = [ordered]@{}
  function Add-DiskRequirement([string]$Path, [long]$Bytes, [string]$Why) {
    $q = (Split-Path -Qualifier ([System.IO.Path]::GetFullPath($Path))).TrimEnd(':').ToUpperInvariant()
    if (-not $requirements.Contains($q)) { $requirements[$q] = [ordered]@{ bytes = [long]0; parts = @() } }
    $requirements[$q].bytes += $Bytes
    $requirements[$q].parts += ('{0}: {1:N0} MB' -f $Why, [math]::Ceiling($Bytes / 1MB))
  }
  Add-DiskRequirement $InstallDir 2GB 'application runtime'
  if ($InstallRole -eq 'server') {
    $pgDataDir = Join-Path $script:UniversalProgramData 'pgdata'
    if (Test-Path -LiteralPath (Join-Path $pgDataDir 'PG_VERSION')) {
      $pgBytes = [long]0
      try {
        $pgBytes = [long](Get-ChildItem -LiteralPath $pgDataDir -Recurse -File -Force -ErrorAction Stop | Measure-Object -Property Length -Sum).Sum
      } catch {
        Write-InstallLog "Could not measure existing database size ($($_.Exception.Message)); assuming 2 GB for the backup estimate." 'WARN'
        $pgBytes = 2GB
      }
      # A plain-SQL pg_dump is normally smaller than the data directory; its size is a safe upper bound.
      Add-DiskRequirement $script:UniversalProgramData ($pgBytes + 512MB) ("pre-upgrade backup (existing database {0:N0} MB + 512 MB headroom)" -f [math]::Ceiling($pgBytes / 1MB))
    } elseif ($script:LegacyClusterAtStart) {
      # v1 upgrade: verified backup of the v1 database + a full copy of the v1 folder.
      $legacyBytes = [long]0
      try {
        $legacyBytes = [long](Get-ChildItem -LiteralPath $script:LegacyProgramData -Recurse -File -Force -ErrorAction Stop |
          Where-Object { $_.FullName -notmatch '\\(upgrade-backups|version-check-backups|InstallerLogs)\\' } | Measure-Object -Property Length -Sum).Sum
      } catch { $legacyBytes = 2GB }
      Add-DiskRequirement $script:UniversalProgramData (($legacyBytes * 2) + 512MB) ("v1 upgrade (copy + verified backup of {0:N0} MB + 512 MB headroom)" -f [math]::Ceiling($legacyBytes / 1MB))
    } else {
      Add-DiskRequirement $script:UniversalProgramData 1GB 'new database cluster'
    }
  }
  $shortfalls = @()
  foreach ($q in $requirements.Keys) {
    $drv = Get-PSDrive -Name $q -ErrorAction SilentlyContinue
    if (-not $drv) { $shortfalls += "drive ${q}: not found (needed for $($requirements[$q].parts -join ' + '))"; continue }
    if ($env:QMS_TEST_MODE -eq '1' -and $env:QMS_TEST_DISK_FREE_MB) {
      # Failure-injection tests: pretend the drive has this much free space.
      $drv = [pscustomobject]@{ Free = ([long]$env:QMS_TEST_DISK_FREE_MB) * 1MB }
    }
    $freeMb = [math]::Floor($drv.Free / 1MB)
    $needMb = [math]::Ceiling($requirements[$q].bytes / 1MB)
    Write-InstallLog ("Disk {0}: available {1:N0} MB, required {2:N0} MB ({3})" -f $q, $freeMb, $needMb, ($requirements[$q].parts -join ' + '))
    if ($drv.Free -lt $requirements[$q].bytes) {
      $shortfalls += ("Insufficient disk space on {0}: available {1:N0} MB, required {2:N0} MB ({3}); free at least {4:N0} MB more" -f $q, $freeMb, $needMb, ($requirements[$q].parts -join ' + '), ($needMb - $freeMb))
    }
  }
  if ($shortfalls.Count -gt 0 -and $env:QMS_TEST_MODE -eq '1' -and $env:QMS_TEST_SKIP_DISK_CHECK -eq '1') {
    Write-InstallLog ("TEST MODE: disk space check not enforced in sandbox: {0}" -f ($shortfalls -join '; ')) 'WARN'
    $shortfalls = @()
  }
  if ($shortfalls.Count -gt 0) {
    # Point at the usual space consumers on these PCs. Folders deleted in Explorer go to the Recycle
    # Bin and keep using the same disk until it is emptied (2026-12-17: ~7 GB sat there).
    $hints = @()
    try {
      $rbBytes = [long]0
      foreach ($rb in @(Get-ChildItem -LiteralPath 'C:\$Recycle.Bin' -Directory -Force -ErrorAction SilentlyContinue)) {
        $rbBytes += [long](Get-ChildItem -LiteralPath $rb.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
      }
      if ($rbBytes -gt 100MB) { $hints += ("the Recycle Bin holds {0:N0} MB (check it for HitzQMS data folders before emptying it)" -f ($rbBytes / 1MB)) }
    } catch {}
    try {
      $ub = Join-Path $script:UniversalProgramData 'upgrade-backups'
      $ubBytes = [long](Get-ChildItem -LiteralPath $ub -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
      if ($ubBytes -gt 100MB) { $hints += ("{0} holds {1:N0} MB of earlier pre-upgrade backups" -f $ub, ($ubBytes / 1MB)) }
    } catch {}
    $msg = ($shortfalls -join '; ') + '. Nothing was changed.'
    if ($hints.Count -gt 0) { $msg += ' Where the space went: ' + ($hints -join '; ') + '.' }
    throw $msg
  }
  Complete-Stage 'Stage 1: Pre-flight checks' $true 0
} catch {
  Fail-Stage 'Stage 1: Pre-flight checks' 11 $_.Exception.Message
}

# Workstation-only path: no PostgreSQL / backend
if ($InstallRole -eq 'client') {
  Set-CurrentStage 'Stage 2: Workstation mode configuration'
  try {
    if (Test-Path (Join-Path $script:UniversalProgramData 'pgdata\PG_VERSION')) {
      throw 'Main Server pgdata present; refusing workstation-only install on this PC'
    }
    $pd = $script:UniversalProgramData
    if (-not (Test-Path $pd)) { New-Item -ItemType Directory -Force -Path $pd | Out-Null }
    Set-Content -LiteralPath (Join-Path $pd 'installation-mode.txt') -Value 'client' -Encoding ASCII -Force
    $rt = Join-Path $pd 'qms-runtime.json'
    # v1 client (1.0.x "HitzQMS-IBCC-Peshawar-Client") kept its server address and device role in
    # C:\ProgramData\HospitalQMS\qms-runtime.json. Carry it over so the upgraded client keeps
    # talking to the same Main Server instead of starting unconfigured.
    $legacyRt = Join-Path $script:LegacyProgramData 'qms-runtime.json'
    $existingV2 = $null
    if (Test-Path -LiteralPath $rt) { try { $existingV2 = Get-Content -LiteralPath $rt -Raw | ConvertFrom-Json } catch {} }
    $v2HasServer = $existingV2 -and ($existingV2.serverUrl -or $existingV2.serverHost -or $existingV2.lanUrl)
    if ((Test-Path -LiteralPath $legacyRt) -and -not $v2HasServer -and -not (Test-Path -LiteralPath (Join-Path $script:LegacyProgramData 'pgdata\PG_VERSION'))) {
      $merged = [ordered]@{}
      try { (Get-Content -LiteralPath $legacyRt -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $merged[$_.Name] = $_.Value } } catch {}
      if ($existingV2) { $existingV2.PSObject.Properties | ForEach-Object { if (-not $merged.Contains($_.Name)) { $merged[$_.Name] = $_.Value } } }
      $merged['role'] = 'client'
      $merged['installationMode'] = 'client'
      $merged['migratedFromLegacy'] = [ordered]@{ product = 'HitzQMS v1 client'; sourceFile = $legacyRt; migratedAt = (Get-Date).ToString('o') }
      # v1 Main Servers listened on 5000 (5000-5015); v2 Main Servers listen on 5200-5215 and the v2
      # launcher refuses 5000/5100. Point the client at the v2 port of the same server.
      $legacyHttp = 0; [void][int]::TryParse([string]$merged['serverPort'], [ref]$legacyHttp)
      if (($legacyHttp -ge 5000 -and $legacyHttp -le 5015) -or $legacyHttp -eq 5100) {
        $v2Http = if ($legacyHttp -eq 5100) { 5200 } else { 5200 + ($legacyHttp - 5000) }
        $merged['serverPort'] = $v2Http
        foreach ($k in @('serverUrl', 'lanUrl')) {
          if ($merged.Contains($k) -and $merged[$k]) { $merged[$k] = ([string]$merged[$k]) -replace (':{0}(?=/|$)' -f $legacyHttp), (':{0}' -f $v2Http) }
        }
        $merged['migratedFromLegacy']['legacyServerPort'] = $legacyHttp
        Write-InstallLog "v1 client used Main Server port $legacyHttp; v2 Main Servers use $v2Http. Client settings updated."
      }
      Write-NoBomText -Path $rt -Content ($merged | ConvertTo-Json -Depth 6)
      Write-InstallLog ("Upgraded v1 client settings from {0} (server: {1}). The v1 file was not changed." -f $legacyRt, $(if ($merged.serverUrl) { $merged.serverUrl } elseif ($merged.lanUrl) { $merged.lanUrl } else { "$($merged.serverHost):$($merged.serverPort)" }))
    } elseif (-not (Test-Path $rt)) {
      Write-NoBomText -Path $rt -Content '{"role":"client","installationMode":"client","setupCompleted":false,"updatedAt":"installer-v2"}'
    }
    Ensure-StandardUserAcl -RuntimePath $rt -ParentDir $pd
    # A v1 client never ran PostgreSQL/Express. If an old v1 backend task exists on this client
    # (combined installs), it must not start v2 files from the shared install folder.
    if (Get-ScheduledTask -TaskName $script:LegacyBackendTask -ErrorAction SilentlyContinue) {
      Disable-ScheduledTask -TaskName $script:LegacyBackendTask -ErrorAction SilentlyContinue | Out-Null
      Write-InstallLog 'Disabled leftover v1 task HospitalQMS-Backend (workstation role runs no backend).' 'WARN'
    }
    Remove-QmsLegacyUninstallEntries
    Complete-Stage 'Stage 2: Workstation mode configuration' $true 0
    Write-DataOutcome $true
    Set-CurrentStage 'COMPLETED'
    @{
      ok = $true; product = 'HitzQMS'; version = $InstallerVersion
      installAction = $InstallAction; installRole = 'client'
      logFile = $script:LogFile; stages = $script:StageResults
      timestamp = (Get-Date).ToUniversalTime().ToString('o')
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $script:ReportFile -Encoding UTF8
    Write-InstallLog 'Workstation configuration complete (no local PostgreSQL/backend).'
    exit 0
  } catch {
    Fail-Stage 'Stage 2: Workstation mode configuration' 12 $_.Exception.Message
  }
}

# ---------------------------------------------------------------------------
# Server path safety
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 2: Existing installation detection'
$hasPg = Test-Path (Join-Path $script:UniversalProgramData 'pgdata\PG_VERSION')
if ($InstallAction -eq 'fresh_server' -and $hasPg) {
  Fail-Stage 'Stage 2: Existing installation detection' 12 'Refusing Fresh Main Server: a database already exists in this folder. Run Setup again and choose Upgrade (or Repair). Nothing was changed.'
}

# --- An earlier run copied a v1 database here but the installation did not finish. If v1 has been
# started since (PostgreSQL rewrites global\pg_control at every start and checkpoint), this copy is
# older than the v1 data, and upgrading it would leave behind whatever v1 recorded meanwhile.
if ($hasPg -and -not $script:IsNewIsolatedInstance) {
  $mfl = $null
  try { $mfl = (Get-Content -LiteralPath (Join-Path $script:UniversalProgramData 'qms-runtime.json') -Raw -ErrorAction Stop | ConvertFrom-Json).migratedFromLegacy } catch {}
  if ($mfl -and -not $mfl.completedAt -and $mfl.legacyPgControlSha256 -and $mfl.sourceDir) {
    $v1Ctl = Join-Path ([string]$mfl.sourceDir) 'pgdata\global\pg_control'
    $v1Now = $null
    if (Test-Path -LiteralPath $v1Ctl) { try { $v1Now = (Get-FileHash -LiteralPath $v1Ctl -Algorithm SHA256).Hash.ToLowerInvariant() } catch {} }
    if ($v1Now -and $v1Now -ne ([string]$mfl.legacyPgControlSha256).ToLowerInvariant()) {
      $when = try { ([datetime]$mfl.migratedAt).ToString('yyyy-MM-dd HH:mm') } catch { [string]$mfl.migratedAt }
      Fail-Stage 'Stage 2: Existing installation detection' 12 ("LEGACY_DATA_NEWER_THAN_COPY: HitzQMS v1 was started again after Setup copied its database on {0}, so the copy may lack newer tickets. Nothing was changed. To upgrade the current v1 data: stop {1}, rename {2}\pgdata to pgdata.old-v1-copy, run Setup again, choose Upgrade. If v2 was used since {0}, contact support first." -f $when, $script:LegacyPgService, $script:UniversalProgramData)
    }
    $script:LegacyMigrationPending = $true
    Write-InstallLog "Continuing the unfinished v1 upgrade of $($mfl.migratedAt): the v1 database has not been started since it was copied."
  }
}

# --- v1 (1.0.x) Main Server on this PC: upgrade it in place instead of creating a second database.
if (-not $hasPg -and $script:LegacyClusterAtStart) {
  Write-InstallLog "Detected a HitzQMS v1 Main Server database in $($script:LegacyProgramData)\pgdata (v2 folder $($script:UniversalProgramData) has none)."
  if ($InstallAction -eq 'fresh_server') {
    Fail-Stage 'Stage 2: Existing installation detection' 12 "This PC has a HitzQMS v1 database in $($script:LegacyProgramData). Fresh Main Server would create a second, empty database beside it. Run Setup again and choose Upgrade: the v1 database is backed up, verified and carried over. Nothing was changed."
  }
  if (-not $legacyScript) {
    Fail-Stage 'Stage 2: Existing installation detection' 12 "A v1 database was found in $($script:LegacyProgramData) but migrate-legacy-v1.ps1 is missing from this package. Nothing was changed; use a complete installer."
  }
  $legacyBackupRoot = Join-Path $script:UniversalProgramData ("upgrade-backups\v1-migration-{0}" -f $script:RunId)
  $legacyReport = Join-Path $script:LogRoot ("v1-migration-{0}.json" -f $script:RunId)
  $code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 3600 -StageName 'v1-migration' -ArgumentList @(
    '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$legacyScript,
    '-LegacyDir',$script:LegacyProgramData,
    '-TargetDir',$script:UniversalProgramData,
    '-PgBinDir',$PgBinDir,
    '-BackupRoot',$legacyBackupRoot,
    '-InstallerVersion',$InstallerVersion,
    '-LegacyServiceName',$script:LegacyPgService,
    '-LegacyTaskName',$script:LegacyBackendTask,
    '-ReportPath',$legacyReport
  )
  if ($code -ne 0) {
    Fail-Stage 'Stage 2: Upgrade from HitzQMS v1' $code "v1 upgrade did not complete (exit $code). The v1 data in $($script:LegacyProgramData) was not modified. Details: $legacyReport and $legacyBackupRoot\legacy-migration.log"
  }
  try { $script:LegacyMigrationReport = Get-Content -LiteralPath $legacyReport -Raw | ConvertFrom-Json } catch {}
  $script:LegacyMigrated = $true
  $script:VerifiedBackupPath = Join-Path $legacyBackupRoot 'v1-backup'
  $hasPg = Test-Path (Join-Path $script:UniversalProgramData 'pgdata\PG_VERSION')
  Write-InstallLog "v1 database carried over to $($script:UniversalProgramData); verified v1 backup: $($script:VerifiedBackupPath)."
}

# --- No database here, but this folder clearly had one: stop instead of creating a new empty one.
if (-not $hasPg -and -not $script:IsNewIsolatedInstance -and (Test-Path -LiteralPath $script:UniversalProgramData)) {
  $evidence = @()
  $ubDir = Join-Path $script:UniversalProgramData 'upgrade-backups'
  $markers = @(Get-ChildItem -LiteralPath $ubDir -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'pgdata-marker\PG_VERSION') })
  if ($markers.Count -gt 0) { $evidence += "pre-upgrade backups of an earlier database ($((@($markers | ForEach-Object { $_.Name })) -join ', '))" }
  $dumps = @(Get-ChildItem -LiteralPath $ubDir -Recurse -File -Filter '*.sql' -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 0 })
  if ($dumps.Count -gt 0) { $evidence += "database dumps ($((@($dumps | ForEach-Object { $_.FullName })) -join ', '))" }
  try {
    $cj = Get-Content -LiteralPath (Join-Path $script:UniversalProgramData 'credentials.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($cj.status -eq 'active' -or $cj.clusterSystemIdentifier) { $evidence += 'credentials.json belongs to an initialised database' }
  } catch {}
  try {
    $rj = Get-Content -LiteralPath (Join-Path $script:UniversalProgramData 'qms-runtime.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    $rn = 0; if ($null -ne $rj.highestAppliedMigrationNumber) { [void][int]::TryParse([string]$rj.highestAppliedMigrationNumber, [ref]$rn) }
    if ($rn -gt 0) { $evidence += "qms-runtime.json records migrations up to #$rn" }
    if ($rj.setupCompleted -eq $true) { $evidence += 'qms-runtime.json records a completed first-time setup' }
  } catch {}
  $vaultSecrets = @(Get-ChildItem -LiteralPath (Join-Path $script:UniversalProgramData 'vault') -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*.dpapi' -or $_.Name -eq 'cluster-binding.json' })
  if ($vaultSecrets.Count -gt 0) { $evidence += "the vault holds secrets of an earlier database ($((@($vaultSecrets | ForEach-Object { $_.Name })) -join ', '))" }
  if ($evidence.Count -gt 0) {
    Fail-Stage 'Stage 2: Existing installation detection' 34 ("EXISTING_DATABASE_MISSING: {0} has no database (no PG_VERSION), but this installation had one: {1}. Setup stopped and did NOT create a new empty database in its place. To recover: put the database folder back (Recycle Bin, a copy, or restore-verified-backup.ps1 with a backup above) and run Setup again. Only if the old data is definitely not needed: move {2} elsewhere, then run Setup again." -f $script:PgDataDir, ($evidence -join '; '), $script:UniversalProgramData)
  }
}

# Fresh Isolated Environment: brand-new directory, service names and ports. The previous
# installation is only looked at to keep away from its ports and service names.
$script:PreferredDbPort = 0
$script:PreferredHttpPort = 0
if ($script:IsNewIsolatedInstance) {
  try {
    if (Test-Path -LiteralPath $script:UniversalProgramData) {
      throw "Instance directory $($script:UniversalProgramData) already exists; a fresh isolated instance is never created over existing files."
    }
    foreach ($svcName in @($script:UniversalPgService)) {
      if (Get-Service -Name $svcName -ErrorAction SilentlyContinue) { throw "Windows service '$svcName' already exists." }
    }
    if (Get-ScheduledTask -TaskName $script:UniversalBackendTask -ErrorAction SilentlyContinue) {
      throw "Scheduled task '$($script:UniversalBackendTask)' already exists."
    }

    # Ports recorded by ANY HitzQMS installation on this PC are never handed to the new one,
    # even when that installation is currently stopped.
    $reserved = New-Object System.Collections.Generic.HashSet[int]
    $configDirs = @($script:DefaultProgramData)
    if (Test-Path -LiteralPath $script:InstancesRoot) {
      $configDirs += @(Get-ChildItem -LiteralPath $script:InstancesRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    }
    foreach ($dir in $configDirs) {
      foreach ($pair in @(@('credentials.json', @('port')), @('qms-runtime.json', @('serverPort', 'databasePort')))) {
        $file = Join-Path $dir $pair[0]
        if (-not (Test-Path -LiteralPath $file)) { continue }
        try {
          $obj = Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json
          foreach ($key in $pair[1]) {
            $n = 0
            if ($obj.PSObject.Properties[$key] -and [int]::TryParse([string]$obj.$key, [ref]$n) -and $n -gt 0) { [void]$reserved.Add($n) }
          }
        } catch {}
      }
    }

    function Test-QmsTcpPortFree([int]$Port) {
      $listener = $null
      try {
        if (Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue) { return $false }
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, $Port)
        $listener.Start()
        return $true
      } catch { return $false } finally { if ($listener) { try { $listener.Stop() } catch {} } }
    }
    function Select-QmsFreePort([int]$From, [int]$To, [string]$What) {
      for ($p = $From; $p -le $To; $p++) {
        if ($reserved.Contains($p)) { continue }
        if (Test-QmsTcpPortFree $p) { return $p }
      }
      throw "No free $What port in $From-$To (ports recorded by other HitzQMS installations are skipped)."
    }
    $script:PreferredDbPort = Select-QmsFreePort $script:DbPortRange[0] $script:DbPortRange[1] 'database'
    $script:PreferredHttpPort = Select-QmsFreePort $script:HttpPortRange[0] $script:HttpPortRange[1] 'HTTP'
    $script:UniversalDbPort = $script:PreferredDbPort
    $script:UniversalHttpPort = $script:PreferredHttpPort

    if (-not (Test-Path -LiteralPath $script:InstancesRoot)) { New-Item -ItemType Directory -Force -Path $script:InstancesRoot | Out-Null }
    if ($env:QMS_TEST_MODE -ne '1') {
      # Only administrators may create instances or change the active-instance pointer: the
      # backend runs as SYSTEM and follows that pointer. Only the root folder itself is changed;
      # other instances' folders keep their own permissions.
      & icacls.exe "$($script:InstancesRoot)" /setowner "*S-1-5-32-544" /C /Q 2>&1 | Out-Null
      & icacls.exe "$($script:InstancesRoot)" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)(F)" "*S-1-5-32-544:(OI)(CI)(F)" "*S-1-5-32-545:(OI)(CI)(RX)" /C /Q 2>&1 | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Could not restrict permissions on $($script:InstancesRoot) (icacls exit $LASTEXITCODE)." }
    }
    New-Item -ItemType Directory -Force -Path $script:UniversalProgramData | Out-Null
    $script:InstanceDirCreated = $true
    $identity = [ordered]@{
      product = 'HitzQMS'
      instanceId = $script:InstanceId
      kind = 'fresh-isolated-environment'
      createdAt = (Get-Date).ToUniversalTime().ToString('o')
      installerVersion = $InstallerVersion
      programDataDir = $script:UniversalProgramData
      pgService = $script:UniversalPgService
      backendTask = $script:UniversalBackendTask
      databasePort = $script:PreferredDbPort
      httpPort = $script:PreferredHttpPort
      localDeviceRole = $DeviceRole
      previousInstallationsPreserved = $true
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText((Join-Path $script:UniversalProgramData 'instance.json'), ($identity | ConvertTo-Json -Depth 4), $utf8NoBom)
    # Seed the runtime file so every later stage writes THIS instance's ports and identity.
    $seedRuntime = [ordered]@{
      role = 'server'
      installationMode = 'server'
      installationId = $script:InstanceId
      serverPort = $script:PreferredHttpPort
      databasePort = $script:PreferredDbPort
      serverHost = '127.0.0.1'
      serverUrl = "http://127.0.0.1:$($script:PreferredHttpPort)"
      setupCompleted = $false
      installedAt = (Get-Date).ToString('o')
    }
    [System.IO.File]::WriteAllText((Join-Path $script:UniversalProgramData 'qms-runtime.json'), ($seedRuntime | ConvertTo-Json -Depth 4), $utf8NoBom)
    Write-InstallLog ("Fresh isolated instance {0}: dir={1} dbPort={2} httpPort={3} reservedPorts=[{4}]. Previous installations were not read for credentials and were not modified." -f $script:InstanceId, $script:UniversalProgramData, $script:PreferredDbPort, $script:PreferredHttpPort, (($reserved | Sort-Object) -join ','))
  } catch {
    Fail-Stage 'Stage 2: Existing installation detection' 12 ("Fresh Isolated Environment preparation failed: {0} Nothing belonging to another installation was changed." -f $_.Exception.Message)
  }
}

# Schema-aware downgrade protection (Stage 2b): refuse installing an older build whose
# MigrationsDir does not support the database's highest applied migration.
if ($hasPg -and $MigrationsDir -and (Test-Path -LiteralPath $MigrationsDir)) {
  $supportedMigs = @(Get-ChildItem -Path $MigrationsDir -Filter '*.sql' -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -notmatch '^rollback_' -and $_.Name -notmatch '_rollback' -and $_.Name -notmatch 'preflight'
  })
  $maxSupportedNum = 0
  $maxSupportedFile = ''
  $supportedSet = @{}
  foreach ($mf in $supportedMigs) {
    $supportedSet[$mf.Name] = $true
    if ($mf.Name -match '^(\d+)_') {
      $n = [int]$Matches[1]
      if ($n -gt $maxSupportedNum -or ($n -eq $maxSupportedNum -and $mf.Name -gt $maxSupportedFile)) {
        $maxSupportedNum = $n
        $maxSupportedFile = $mf.Name
      }
    }
  }

  $dbHighestNum = 0
  $dbHighestFile = ''
  $dbUnknown = @()
  $dbSource = ''

  $psqlCandidate = if ($PgBinDir) { Join-Path $PgBinDir 'psql.exe' } else { '' }
  $credsFile = Join-Path $script:UniversalProgramData 'credentials.json'
  if ($psqlCandidate -and (Test-Path -LiteralPath $psqlCandidate) -and (Test-Path -LiteralPath $credsFile)) {
    $prevPass = $env:PGPASSWORD
    $prevTimeout = $env:PGCONNECT_TIMEOUT
    try {
      $creds = Get-Content -LiteralPath $credsFile -Raw -Encoding UTF8 | ConvertFrom-Json
      $dbHost = if ($creds.host) { [string]$creds.host } else { '127.0.0.1' }
      $dbPort = if ($creds.port) { [int]$creds.port } else { $script:UniversalDbPort }
      $dbName = if ($creds.database) { [string]$creds.database } else { 'hospital_qms' }
      $dbUser = if ($creds.user) { [string]$creds.user } else { 'qms_app' }
      $env:PGPASSWORD = if ($creds.password) { [string]$creds.password } else { '' }
      $env:PGCONNECT_TIMEOUT = '3'
      $appliedLines = & $psqlCandidate -q -t -A -h $dbHost -p $dbPort -U $dbUser -d $dbName -c "SELECT filename FROM public.schema_migrations ORDER BY filename;" 2>$null
      if ($LASTEXITCODE -eq 0 -and $appliedLines) {
        $dbSource = 'postgresql:schema_migrations'
        foreach ($line in $appliedLines) {
          $fn = ([string]$line).Trim()
          if (-not $fn) { continue }
          $n = 0
          if ($fn -match '^(\d+)_') { $n = [int]$Matches[1] }
          if ($n -gt $dbHighestNum -or ($n -eq $dbHighestNum -and $fn -gt $dbHighestFile)) {
            $dbHighestNum = $n
            $dbHighestFile = $fn
          }
          if (-not $supportedSet.ContainsKey($fn) -or ($maxSupportedNum -gt 0 -and $n -gt $maxSupportedNum)) {
            $dbUnknown += $fn
          }
        }
      }
    } catch {}
    finally {
      if ($null -eq $prevPass) { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue } else { $env:PGPASSWORD = $prevPass }
      if ($null -eq $prevTimeout) { Remove-Item Env:PGCONNECT_TIMEOUT -ErrorAction SilentlyContinue } else { $env:PGCONNECT_TIMEOUT = $prevTimeout }
    }
  }

  $rtFile = Join-Path $script:UniversalProgramData 'qms-runtime.json'
  if (Test-Path -LiteralPath $rtFile) {
    try {
      $rtObj = Get-Content -LiteralPath $rtFile -Raw -Encoding UTF8 | ConvertFrom-Json
      $rtNum = 0
      if ($null -ne $rtObj.highestAppliedMigrationNumber) { [void][int]::TryParse([string]$rtObj.highestAppliedMigrationNumber, [ref]$rtNum) }
      $rtMig = if ($rtObj.highestAppliedMigration) { ([string]$rtObj.highestAppliedMigration).Trim() } else { '' }
      if ($rtNum -gt $dbHighestNum) {
        $dbHighestNum = $rtNum
        $dbHighestFile = if ($rtMig) { $rtMig } else { ("{0:D3}_unknown.sql" -f $rtNum) }
        $dbSource = 'runtime-json+pgdata'
      }
    } catch {}
  }

  if ($maxSupportedNum -gt 0 -and ($dbHighestNum -gt $maxSupportedNum -or $dbUnknown.Count -gt 0)) {
    $offending = if ($dbUnknown.Count -gt 0) { ($dbUnknown -join ', ') } else { $dbHighestFile }
    Fail-Stage 'Stage 2: Existing installation detection' 33 "SCHEMA_DOWNGRADE_BLOCKED: Existing database has newer/unsupported migration(s) ($offending; highest=#$dbHighestNum) beyond this installer's highest supported migration (#$maxSupportedNum $maxSupportedFile) [$dbSource]. Existing data, credentials, and DPAPI vault were NOT modified."
  }
}
Complete-Stage 'Stage 2: Existing installation detection' $true 0 "hasPgData=$hasPg"

# Mode marker
$pd = $script:UniversalProgramData
if (-not (Test-Path $pd)) { New-Item -ItemType Directory -Force -Path $pd | Out-Null }
Set-Content -LiteralPath (Join-Path $pd 'installation-mode.txt') -Value 'server' -Encoding ASCII -Force
if ($BackendUser) {
  Set-Content -LiteralPath (Join-Path $pd 'setup-operator.txt') -Value $BackendUser -Encoding UTF8 -Force
}

# ---------------------------------------------------------------------------
# Stage 3 — Backup (verified complete backup REQUIRED before upgrade unless explicitly authorized)
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 3: Backup and configuration preservation'
$allowUnverifiedBackupEffective = $AllowUnverifiedBackup -or ($env:QMS_ALLOW_UNVERIFIED_BACKUP -eq '1')
if ($script:LegacyMigrated) {
  Complete-Stage 'Stage 3: Backup and configuration preservation' $true 0 "verified v1 backup taken during the v1 upgrade: $($script:VerifiedBackupPath)"
} elseif ($hasPg) {
  if (-not $backupScript) {
    if ($allowUnverifiedBackupEffective) {
      Write-InstallLog 'backup-before-upgrade.ps1 missing, but explicit -AllowUnverifiedBackup override authorized.' 'WARN'
      Complete-Stage 'Stage 3: Backup and configuration preservation' $true 0 'override (script missing)'
    } else {
      Fail-Stage 'Stage 3: Backup and configuration preservation' 13 'Pre-upgrade backup blocked: backup-before-upgrade.ps1 is missing. Upgrade refused to protect existing database.'
    }
  } else {
    $backupRoot = Join-Path $script:UniversalProgramData ("upgrade-backups\pre-upgrade-{0}" -f $script:RunId)
    $backupArgs = @(
      '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$backupScript,
      '-ProgramDataDir',$script:UniversalProgramData,
      '-BackupRoot',$backupRoot,
      '-PgBinDir',$PgBinDir,
      '-InstallerVersion',$InstallerVersion
    )
    if ($allowUnverifiedBackupEffective) {
      $backupArgs += '-AllowUnverifiedBackup'
    }
    $code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 1800 -StageName 'backup' -ArgumentList $backupArgs

    # Independently verify manifest.json + dump SHA-256 on disk
    $backupVerified = $false
    $verifyDetail = "backup script exit=$code"
    $manifestPath = Join-Path $backupRoot 'manifest.json'
    if ($code -eq 0 -and (Test-Path -LiteralPath $manifestPath)) {
      try {
        $bm = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $exclCount = if ($bm.excludedTables) { @($bm.excludedTables).Count } else { 0 }
        $isComplete = ($bm.verified -eq $true) -and ($bm.pgDumpSucceeded -eq $true) -and ($bm.backupCompleteness -eq 'complete') -and ($exclCount -eq 0)
        $isFileCopy = ($bm.verified -eq $true) -and ($bm.backupCompleteness -eq 'complete-file-level') -and $bm.fileLevelCopy
        if ($isFileCopy) {
          # pg_dump was impossible; the backup is a verified copy of the stopped cluster.
          $listPath = Join-Path $backupRoot ([string]$bm.fileLevelCopy.listFile)
          $copyDir = Join-Path $backupRoot ([string]$bm.fileLevelCopy.directory)
          $copyCount = @(Get-ChildItem -LiteralPath $copyDir -Recurse -File -Force -ErrorAction SilentlyContinue).Count
          if ((Test-Path -LiteralPath $listPath) -and ((Get-FileHash -LiteralPath $listPath -Algorithm SHA256).Hash.ToLowerInvariant() -eq ([string]$bm.fileLevelCopy.listSha256)) -and ($copyCount -eq [int]$bm.fileLevelCopy.fileCount)) {
            $backupVerified = $true
            $verifyDetail = "verified file-level copy of the stopped cluster at $copyDir ($copyCount files)"
          } else {
            $verifyDetail = "file-level copy at $copyDir does not match its manifest (files $copyCount of $($bm.fileLevelCopy.fileCount))"
          }
        } elseif ($isComplete -and $bm.dumpFile -and $bm.dumpSha256) {
          $dumpPath = Join-Path $backupRoot ([string]$bm.dumpFile)
          if ((Test-Path -LiteralPath $dumpPath) -and ((Get-Item -LiteralPath $dumpPath).Length -gt 0)) {
            $actualHash = (Get-FileHash -LiteralPath $dumpPath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualHash -eq ([string]$bm.dumpSha256).Trim().ToLowerInvariant()) {
              $backupVerified = $true
              $verifyDetail = "verified complete backup at $backupRoot (sha256=$actualHash)"
            } else {
              $verifyDetail = "dump SHA-256 mismatch in $manifestPath"
            }
          } else {
            $verifyDetail = "dump file missing or empty: $dumpPath"
          }
        } else {
          $verifyDetail = "backup incomplete/unverified (verified=$($bm.verified), completeness=$($bm.backupCompleteness), excluded=$exclCount, reason=$($bm.failureReason))"
        }
      } catch {
        $verifyDetail = "failed to parse backup manifest: $($_.Exception.Message)"
      }
    }

    if ($backupVerified) {
      $script:VerifiedBackupPath = $backupRoot
      Complete-Stage 'Stage 3: Backup and configuration preservation' $true 0 $verifyDetail
    } elseif ($allowUnverifiedBackupEffective) {
      Write-InstallLog "WARN: Pre-upgrade backup was NOT verified ($verifyDetail), continuing ONLY because explicit -AllowUnverifiedBackup / QMS_ALLOW_UNVERIFIED_BACKUP=1 override was authorized. Source data not deleted." 'WARN'
      Complete-Stage 'Stage 3: Backup and configuration preservation' $true $code "explicit-override: $verifyDetail"
    } else {
      # A failed attempt must not look like a restore point (12/16-12/17: four pre-upgrade-* folders
      # without any dump sat next to the data). Keep it for its backup.log, clearly labelled.
      try {
        if (Test-Path -LiteralPath $backupRoot) {
          Write-NoBomText -Path (Join-Path $backupRoot 'NOT_A_VERIFIED_BACKUP.txt') -Content ("This folder is a FAILED pre-upgrade backup attempt ({0}, {1}). It does NOT contain a usable copy of the database and cannot be restored. It is kept only for backup.log." -f (Get-Date).ToString('yyyy-MM-dd HH:mm'), $verifyDetail)
          Rename-Item -LiteralPath $backupRoot -NewName ((Split-Path -Leaf $backupRoot) + '-FAILED') -ErrorAction Stop
          $backupRoot = "$backupRoot-FAILED"
        }
      } catch { Write-InstallLog "Could not label the failed backup folder $($backupRoot): $($_.Exception.Message)" 'WARN' }
      Fail-Stage 'Stage 3: Backup and configuration preservation' 13 "PRE_UPGRADE_BACKUP_FAILED: $verifyDetail. The upgrade stopped before changing the database or the application. The reason is in $backupRoot\backup.log (most often: the HitzQMS-PostgreSQL service does not start - see pgdata\log). Fix that, then run Setup again."
    }
  }
} else {
  Complete-Stage 'Stage 3: Backup and configuration preservation' $true 0 'skipped (fresh server; no existing pgdata)'
}

# ---------------------------------------------------------------------------
# Stage 4-8 — PostgreSQL (install-pg.ps1 owns internal stages)
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 4-8: PostgreSQL provisioning and database readiness'
if (-not $pgScript) {
  Fail-Stage 'Stage 4-8: PostgreSQL provisioning and database readiness' 15 'install-pg.ps1 not found in package'
}
$pgTestArgs = @()
if ($env:QMS_TEST_MODE -eq '1') {
  # Sandboxed tests are not elevated: install-pg.ps1 then runs the cluster with pg_ctl instead of a service.
  $pgTestArgs = @('-AllowNonAdmin')
}
$code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 1200 -StageName 'postgresql' -ArgumentList (@(
  '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$pgScript) + $pgTestArgs + @(
  '-PgBinDir',$PgBinDir,'-MigrationsDir',$MigrationsDir,
  '-InstallerVersion',$InstallerVersion,'-BackendUser',$BackendUser,
  '-DataDir',(Join-Path $script:UniversalProgramData 'pgdata'),
  '-Port',$script:UniversalDbPort,
  '-PortRangeStart',$script:DbPortRange[0],
  '-PortRangeEnd',$script:DbPortRange[1],
  '-ServiceName',$script:UniversalPgService,
  '-BackendTaskName',$script:UniversalBackendTask,
  '-CredentialsPath',(Join-Path $script:UniversalProgramData 'credentials.json'),
  '-RuntimeConfigPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
  '-LogPath',(Join-Path $script:UniversalProgramData 'pg-install.log'),
  '-InstanceId',$script:InstanceId
))
if ($code -ne 0) {
  $failed = 'PostgreSQL provisioning'
  if (Test-Path $script:LegacyStageFile) {
    try { $failed = (Get-Content -LiteralPath $script:LegacyStageFile -Raw).Trim() } catch {}
  }
  Fail-Stage $failed $code "install-pg.ps1 exit=$code"
}
# Service must exist and be Automatic
$svc = Get-Service -Name $script:UniversalPgService -ErrorAction SilentlyContinue
if (-not $svc -and $env:QMS_TEST_MODE -eq '1' -and (Test-Path -LiteralPath (Join-Path $script:UniversalProgramData 'pgdata\PG_VERSION'))) {
  # Sandboxed installer tests run without elevation and cannot register Windows services.
  Write-InstallLog "TEST MODE: $($script:UniversalPgService) service not registered (sandbox); continuing." 'WARN'
  $svc = $true
}
if (-not $svc) {
  Fail-Stage 'Stage 7: Windows Service Registration' 17 "$($script:UniversalPgService) service missing after install-pg.ps1 success"
}
Complete-Stage 'Stage 4-8: PostgreSQL provisioning and database readiness' $true 0

# ---------------------------------------------------------------------------
# Stage 8b - v1 upgrade: the carried-over database must still hold every ticket, user and
# pending sync record the v1 backup counted (migrations 037-055 only add).
# ---------------------------------------------------------------------------
if ($script:LegacyMigrated -and $script:LegacyMigrationReport -and $script:LegacyMigrationReport.beforeRowCounts) {
  Set-CurrentStage 'Stage 8b: Verify v1 data after upgrade'
  # The v1 backup counted every table ("public.<name>"). Count the same tables in the upgraded
  # database. Migrations 037-055 only add, so a business table must never have fewer rows.
  $beforeMap = [ordered]@{}
  foreach ($prop in $script:LegacyMigrationReport.beforeRowCounts.PSObject.Properties) {
    $tn = ($prop.Name -replace '^public\.', '')
    if ($tn -match '^[a-z_][a-z0-9_]*$' -and $tn -ne 'schema_migrations') { $beforeMap[$tn] = [long]$prop.Value }
  }
  $keyTables = @('tickets', 'sync_outbox', 'users', 'departments', 'counters', 'system_settings', 'media_files', 'displays',
    'ticket_history', 'patients', 'hospitals', 'dispensers', 'registered_workstations', 'advertisements', 'roles')
  if ($beforeMap.Count -eq 0) {
    Fail-Stage 'Stage 8b: Verify v1 data after upgrade' 37 "The v1 backup recorded no table row counts, so the upgraded data cannot be compared. Setup stopped before starting the application. The v1 folder $($script:LegacyProgramData) and the verified backup $($script:VerifiedBackupPath) are untouched."
  }
  $after = @{}
  $psqlExe = Join-Path $PgBinDir 'psql.exe'
  try {
    $cj = Get-Content -LiteralPath (Join-Path $script:UniversalProgramData 'credentials.json') -Raw | ConvertFrom-Json
    # Same superuser resolution as backup-before-upgrade.ps1: pg-credentials.json, else the app
    # password (v1 and v2 install-pg.ps1 set the postgres password to the app password).
    $suPass = [string]$cj.password
    try {
      $pgc = Get-Content -LiteralPath (Join-Path $script:UniversalProgramData 'pg-credentials.json') -Raw -ErrorAction Stop | ConvertFrom-Json
      if ($pgc.superuserPassword) { $suPass = [string]$pgc.superuserPassword } elseif ($pgc.postgresPassword) { $suPass = [string]$pgc.postgresPassword }
    } catch {}
    $env:PGPASSWORD = $suPass
    $sql = (@($beforeMap.Keys) | ForEach-Object { "SELECT '$_', count(*) FROM public.""$_""" }) -join ' UNION ALL '
    $rows = & $psqlExe -h 127.0.0.1 -p ([int]$cj.port) -U postgres -d ([string]$cj.database) -t -A -F '|' -c $sql 2>&1
    if ($LASTEXITCODE -ne 0) { throw "psql exit ${LASTEXITCODE}: $rows" }
    foreach ($r in @($rows)) { $parts = ([string]$r).Split('|'); if ($parts.Count -eq 2) { $after[$parts[0]] = [long]$parts[1] } }
  } catch {
    Fail-Stage 'Stage 8b: Verify v1 data after upgrade' 37 "Could not count rows in the upgraded database: $($_.Exception.Message). The v1 folder $($script:LegacyProgramData) and the verified backup $($script:VerifiedBackupPath) are untouched."
  } finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
  $lost = @()
  $changedOther = @()
  $countLines = @()
  foreach ($tn in @($beforeMap.Keys)) {
    $b = $beforeMap[$tn]; $a = if ($after.ContainsKey($tn)) { $after[$tn] } else { -1 }
    if ($keyTables -contains $tn) { $countLines += "$tn before=$b after=$a" }
    if ($a -lt $b) {
      if ($keyTables -contains $tn) { $lost += "$tn ($b -> $a)" } else { $changedOther += "$tn ($b -> $a)" }
    }
  }
  Write-InstallLog ("v1 row counts: {0}" -f ($countLines -join '; '))
  if ($changedOther.Count -gt 0) {
    Write-InstallLog ("v1 upgrade: fewer rows in non-business tables after migrations 037-055 (expected only for session/temporary data): {0}" -f ($changedOther -join ', ')) 'WARN'
  }
  if ($lost.Count -gt 0) {
    Fail-Stage 'Stage 8b: Verify v1 data after upgrade' 37 "ROWS_MISSING_AFTER_UPGRADE: $($lost -join ', '). Setup stopped before starting the application. The v1 folder $($script:LegacyProgramData) and the verified backup $($script:VerifiedBackupPath) are untouched; contact support."
  }
  Complete-Stage 'Stage 8b: Verify v1 data after upgrade' $true 0 ("{0} tables compared; {1}" -f $beforeMap.Count, ($countLines -join '; '))
}

# ---------------------------------------------------------------------------
# Stage 9 — Backend + firewall + health wait
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 9: Backend, Socket.IO, firewall, health verification'
if (-not $backendScript) {
  Fail-Stage 'Stage 9: Backend, Socket.IO, firewall, health verification' 21 'install-backend-service.ps1 not found'
}
$code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 420 -StageName 'backend' -ArgumentList @(
  '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$backendScript,
  '-InstallDir',$InstallDir,
  '-TaskName',$script:UniversalBackendTask,
  '-ServiceName',$script:UniversalPgService,
  '-HttpPort',$script:UniversalHttpPort,
  '-HttpPortRangeStart',$script:HttpPortRange[0],
  '-HttpPortRangeEnd',$script:HttpPortRange[1],
  '-InstanceId',$script:InstanceId,
  '-RuntimeConfigPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
  '-LogPath',(Join-Path $script:UniversalProgramData 'backend-install.log'),
  '-BackendLogPath',(Join-Path $script:UniversalProgramData 'backend-service.log')
)
if ($code -ne 0) {
  Fail-Stage 'Stage 9: Backend, Socket.IO, firewall, health verification' 21 "The HitzQMS backend did not start (install-backend-service.ps1 exit=$code). Its own output (last 100 lines) is in this log under DIAG; full files: $(Join-Path $script:UniversalProgramData 'backend-service.log'), $(Join-Path $script:UniversalProgramData 'backend-launcher.log'), $(Join-Path $script:UniversalProgramData 'backend-install.log'). The database is installed and running; after fixing the cause run Setup again and choose Repair."
}
Complete-Stage 'Stage 9: Backend, Socket.IO, firewall, health verification' $true 0

# ---------------------------------------------------------------------------
# Stage 10 — Video tools (Main Server only; non-fatal warning path kept soft)
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 10: FFmpeg / FFprobe provisioning'
if ($videoScript) {
  $code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 180 -StageName 'video-tools' -ArgumentList @(
    '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$videoScript,
    '-InstallDir',$InstallDir,'-InstallerVersion',$InstallerVersion,
    '-RuntimeJsonPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
    '-LogDir',$script:UniversalProgramData
  )
  if ($code -ne 0) {
    Write-InstallLog "Video tools provisioning failed exit=$code (DB preserved; repair later)" 'WARN'
    Complete-Stage 'Stage 10: FFmpeg / FFprobe provisioning' $false $code 'non-fatal'
  } else {
    Complete-Stage 'Stage 10: FFmpeg / FFprobe provisioning' $true 0
  }
} else {
  Complete-Stage 'Stage 10: FFmpeg / FFprobe provisioning' $false 0 'script missing (non-fatal)'
}

# ---------------------------------------------------------------------------
# Stage 11 — Combined local workstation
# ---------------------------------------------------------------------------
if ($LocalWorkstation -eq '1') {
  Set-CurrentStage 'Stage 11: Combined Main Server + Local Workstation'
  if (-not (Test-Path -LiteralPath $enableLocalScript)) {
    Fail-Stage 'Stage 11: Combined Main Server + Local Workstation' 22 'enable-local-workstation.ps1 missing'
  }
  $combinedArgs = @(
    '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$enableLocalScript,
    '-RuntimeJsonPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
    '-ProgramDataDir',$script:UniversalProgramData,
    '-InstallerVersion',$InstallerVersion
  )
  if ($DeviceRole) { $combinedArgs += @('-DeviceRole', $DeviceRole) }
  $code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 120 -StageName 'combined' -ArgumentList $combinedArgs
  if ($code -eq 32) {
    Fail-Stage 'Stage 11: Combined Main Server + Local Workstation' 32 'qms-runtime.json ownership check failed; data not modified'
  }
  if ($code -ne 0 -and $DeviceRole) {
    # Main Server + Dispenser was requested explicitly: a missing local role is a failed install.
    Fail-Stage 'Stage 11: Combined Main Server + Local Workstation' 22 "Local $DeviceRole preset could not be written (exit=$code)"
  }
  if ($code -ne 0) {
    Write-InstallLog "Combined mode enable exit=$code (server installed; local workstation flag incomplete)" 'WARN'
    Complete-Stage 'Stage 11: Combined Main Server + Local Workstation' $false $code
  } else {
    Complete-Stage 'Stage 11: Combined Main Server + Local Workstation' $true 0
  }
}

# ---------------------------------------------------------------------------
# Stage 12 — Independent Remote Updater Service (HitzQMS-Updater, NT AUTHORITY\SYSTEM)
# Operates independently of QMS_DISABLE_CLOUD_SYNC=1 and preserves existing updater vault/logs.
# ---------------------------------------------------------------------------
Set-CurrentStage 'Stage 12: Independent Remote Updater Service (HitzQMS-Updater)'
if ($updaterScript) {
  $code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 180 -StageName 'updater-service' -ArgumentList @(
    '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$updaterScript,
    '-InstallDir',$InstallDir,
    '-ServiceName',$script:UniversalUpdaterService,
    '-ProgramDataDir',$script:UniversalProgramData,
    '-PgServiceName',$script:UniversalPgService
  )
  if ($code -ne 0) {
    Write-InstallLog "Updater service registration returned exit=$code (DB and backend preserved; repair later)" 'WARN'
    Complete-Stage 'Stage 12: Independent Remote Updater Service (HitzQMS-Updater)' $false $code 'non-fatal'
  } else {
    Complete-Stage 'Stage 12: Independent Remote Updater Service (HitzQMS-Updater)' $true 0
  }
} else {
  Complete-Stage 'Stage 12: Independent Remote Updater Service (HitzQMS-Updater)' $true 0 'skipped (updater bundle not present)'
}

# ---------------------------------------------------------------------------
# Stage 13 - Activate the new isolated identity (only after every stage above passed)
# ---------------------------------------------------------------------------
if ($script:IsNewIsolatedInstance) {
  Set-CurrentStage 'Stage 13: Activate Fresh Isolated Environment'
  try {
    if (-not (Test-Path -LiteralPath $script:InstancesRoot)) { New-Item -ItemType Directory -Force -Path $script:InstancesRoot | Out-Null }
    $tmpPointer = Join-Path $script:InstancesRoot ('active-instance.{0}.tmp' -f $script:RunId)
    [System.IO.File]::WriteAllText($tmpPointer, $script:InstanceId + "`r`n", (New-Object System.Text.UTF8Encoding $false))
    Move-Item -LiteralPath $tmpPointer -Destination $script:ActivePointerPath -Force
    $readBack = ([string](Get-Content -LiteralPath $script:ActivePointerPath -TotalCount 1)).Trim()
    if ($readBack -cne $script:InstanceId) { throw "pointer read-back mismatch ('$readBack')" }
    & icacls.exe "$($script:InstancesRoot)" /grant "*S-1-5-32-545:(OI)(CI)(RX)" 2>&1 | Out-Null
    Complete-Stage 'Stage 13: Activate Fresh Isolated Environment' $true 0 "active instance = $($script:InstanceId)"
  } catch {
    Fail-Stage 'Stage 13: Activate Fresh Isolated Environment' 23 ("Could not record the active instance: {0}" -f $_.Exception.Message)
  }
}

# ---------------------------------------------------------------------------
# Final report
# ---------------------------------------------------------------------------
if (($script:LegacyMigrated -or $script:LegacyMigrationPending) -and $env:QMS_TEST_MODE -ne '1') {
  # Only now, with v2 verified healthy, does the disabled v1 runtime go away (no two copies).
  Remove-QmsLegacyServerRuntime
}
if ($script:LegacyMigrated -or $script:LegacyMigrationPending) {
  # The v1 upgrade is finished: later runs no longer compare against the v1 folder.
  try {
    $rtc = Join-Path $script:UniversalProgramData 'qms-runtime.json'
    $rjc = [ordered]@{}
    (Get-Content -LiteralPath $rtc -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $rjc[$_.Name] = $_.Value }
    if ($rjc['migratedFromLegacy']) {
      $m = [ordered]@{}; $rjc['migratedFromLegacy'].PSObject.Properties | ForEach-Object { $m[$_.Name] = $_.Value }
      $m['completedAt'] = (Get-Date).ToString('o'); $m['completedBy'] = $InstallerVersion
      $rjc['migratedFromLegacy'] = $m
      Write-NoBomText -Path $rtc -Content ($rjc | ConvertTo-Json -Depth 8)
    }
  } catch { Write-InstallLog "Could not mark the v1 upgrade as completed in qms-runtime.json: $($_.Exception.Message)" 'WARN' }
}
if (-not $script:IsNewIsolatedInstance) { Remove-QmsLegacyUninstallEntries }
Set-CurrentStage 'COMPLETED'
Write-DataOutcome $true
Ensure-StandardUserAcl -RuntimePath (Join-Path $script:UniversalProgramData 'qms-runtime.json') -ParentDir $script:UniversalProgramData
$finalHttpPort = $script:UniversalHttpPort
$finalDbPort = $script:UniversalDbPort
$finalLanUrl = ''
$finalDeviceRole = ''
try {
  $rtFinal = Get-Content -LiteralPath (Join-Path $script:UniversalProgramData 'qms-runtime.json') -Raw -ErrorAction Stop | ConvertFrom-Json
  if ($rtFinal.serverPort) { $finalHttpPort = [int]$rtFinal.serverPort }
  if ($rtFinal.databasePort) { $finalDbPort = [int]$rtFinal.databasePort }
  if ($rtFinal.lanUrl) { $finalLanUrl = [string]$rtFinal.lanUrl }
  if ($rtFinal.deviceRole) { $finalDeviceRole = [string]$rtFinal.deviceRole }
} catch {}
$summaryLines = @(
  ("Installation: {0}" -f $(if ($script:InstanceId) { "Fresh Isolated Environment $($script:InstanceId)" } else { 'default' })),
  ("Data folder: {0}" -f $script:UniversalProgramData),
  ("Services: {0} (database port {1}), {2} (HTTP port {3})" -f $script:UniversalPgService, $finalDbPort, $script:UniversalBackendTask, $finalHttpPort),
  ("Counters and waiting displays connect to: {0}" -f $(if ($finalLanUrl) { $finalLanUrl } else { "http://<this PC LAN IP>:$finalHttpPort" })),
  ("This PC: {0}" -f $(if ($finalDeviceRole) { "Main Server + $finalDeviceRole (http://127.0.0.1:$finalHttpPort)" } else { "Main Server (http://127.0.0.1:$finalHttpPort)" }))
)
try {
  Set-Content -LiteralPath (Join-Path $script:LogRoot 'last-install-summary.txt') -Value $summaryLines -Encoding ASCII -Force
} catch {}
foreach ($l in $summaryLines) { Write-InstallLog $l }
$fatalVideoMissing = $false
$report = @{
  ok = $true
  product = 'HitzQMS'
  version = $InstallerVersion
  displayVersion = 'Version 2'
  installAction = $InstallAction
  installRole = $InstallRole
  localWorkstation = $LocalWorkstation
  deviceRole = $finalDeviceRole
  instanceId = $(if ($script:InstanceId) { $script:InstanceId } else { 'default' })
  programDataDir = $script:UniversalProgramData
  pgService = $script:UniversalPgService
  backendTask = $script:UniversalBackendTask
  httpPort = $finalHttpPort
  databasePort = $finalDbPort
  lanUrl = $finalLanUrl
  logFile = $script:LogFile
  stages = $script:StageResults
  timestamp = (Get-Date).ToUniversalTime().ToString('o')
}
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $script:ReportFile -Encoding UTF8
Write-InstallLog "Installation orchestration completed. Report=$script:ReportFile"
exit 0
