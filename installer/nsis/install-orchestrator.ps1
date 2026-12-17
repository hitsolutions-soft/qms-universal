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
  [string]$InstallerVersion = '2.0.1',
  [string]$BackendUser = '',
  [string]$PgBinDir = '',
  [string]$MigrationsDir = '',
  [string]$ProgramDataDir = '',
  [switch]$AllowUnverifiedBackup
)

$ErrorActionPreference = 'Stop'

# HitzQMS Universal product directories and service names
$script:UniversalProgramData = if ($ProgramDataDir) { $ProgramDataDir } else { 'C:\ProgramData\HitzQMS' }
$script:UniversalPgService = 'HitzQMS-PostgreSQL'
$script:UniversalBackendTask = 'HitzQMS-Backend'
$script:UniversalUpdaterService = 'HitzQMS-Updater'
$script:UniversalHttpPort = 5200
$script:UniversalDbPort = 5435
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
  $candidates = @(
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

function Write-InstallLog([string]$Message, [string]$Level = 'INFO') {
  $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, (Redact-Secrets $Message)
  Write-Host $line
  try { Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8 } catch {}
}

function Set-CurrentStage([string]$Name) {
  try {
    Set-Content -LiteralPath $script:StageFile -Value $Name -Encoding UTF8 -Force
    $parent = Split-Path -Parent $script:LegacyStageFile
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    if (Test-Path -LiteralPath (Split-Path -Parent $script:LegacyStageFile) -PathType Container -ErrorAction SilentlyContinue) {
      Set-Content -LiteralPath $script:LegacyStageFile -Value $Name -Encoding UTF8 -Force -ErrorAction SilentlyContinue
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
  try {
    @{
      ok = $false
      product = 'HitzQMS'
      version = $InstallerVersion
      installAction = $InstallAction
      installRole = $InstallRole
      localWorkstation = $LocalWorkstation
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
$allowedActions = @('fresh_server','upgrade_server','repair_server','workstation','repair_workstation')
if ($LocalWorkstation -ne '0' -and $LocalWorkstation -ne '1') { $LocalWorkstation = '0' }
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
    } else {
      Add-DiskRequirement $script:UniversalProgramData 1GB 'new database cluster'
    }
  }
  $shortfalls = @()
  foreach ($q in $requirements.Keys) {
    $drv = Get-PSDrive -Name $q -ErrorAction SilentlyContinue
    if (-not $drv) { $shortfalls += "drive ${q}: not found (needed for $($requirements[$q].parts -join ' + '))"; continue }
    $freeMb = [math]::Floor($drv.Free / 1MB)
    $needMb = [math]::Ceiling($requirements[$q].bytes / 1MB)
    Write-InstallLog ("Disk {0}: available {1:N0} MB, required {2:N0} MB ({3})" -f $q, $freeMb, $needMb, ($requirements[$q].parts -join ' + '))
    if ($drv.Free -lt $requirements[$q].bytes) {
      $shortfalls += ("Insufficient disk space on {0}: available {1:N0} MB, required {2:N0} MB ({3}); free at least {4:N0} MB more" -f $q, $freeMb, $needMb, ($requirements[$q].parts -join ' + '), ($needMb - $freeMb))
    }
  }
  if ($shortfalls.Count -gt 0) { throw ($shortfalls -join '; ') }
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
    if (-not (Test-Path $rt)) {
      '{"role":"client","installationMode":"client","setupCompleted":false,"updatedAt":"installer-v2"}' |
        Set-Content -LiteralPath $rt -Encoding UTF8 -Force
    }
    Ensure-StandardUserAcl -RuntimePath $rt -ParentDir $pd
    Complete-Stage 'Stage 2: Workstation mode configuration' $true 0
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
  Fail-Stage 'Stage 2: Existing installation detection' 12 'Refusing Fresh Main Server: pgdata already exists. Choose Upgrade. Data preserved.'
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
if ($hasPg) {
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
        if ($isComplete -and $bm.dumpFile -and $bm.dumpSha256) {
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
      Complete-Stage 'Stage 3: Backup and configuration preservation' $true 0 $verifyDetail
    } elseif ($allowUnverifiedBackupEffective) {
      Write-InstallLog "WARN: Pre-upgrade backup was NOT verified ($verifyDetail), continuing ONLY because explicit -AllowUnverifiedBackup / QMS_ALLOW_UNVERIFIED_BACKUP=1 override was authorized. Source data not deleted." 'WARN'
      Complete-Stage 'Stage 3: Backup and configuration preservation' $true $code "explicit-override: $verifyDetail"
    } else {
      Fail-Stage 'Stage 3: Backup and configuration preservation' 13 "PRE_UPGRADE_BACKUP_FAILED: $verifyDetail. Upgrade blocked before modifying PostgreSQL or application state. Fix the backup issue or explicitly authorize with -AllowUnverifiedBackup."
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
$code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 1200 -StageName 'postgresql' -ArgumentList @(
  '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$pgScript,
  '-PgBinDir',$PgBinDir,'-MigrationsDir',$MigrationsDir,
  '-InstallerVersion',$InstallerVersion,'-BackendUser',$BackendUser,
  '-DataDir',(Join-Path $script:UniversalProgramData 'pgdata'),
  '-Port',$script:UniversalDbPort,
  '-ServiceName',$script:UniversalPgService,
  '-BackendTaskName',$script:UniversalBackendTask,
  '-CredentialsPath',(Join-Path $script:UniversalProgramData 'credentials.json'),
  '-RuntimeConfigPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
  '-LogPath',(Join-Path $script:UniversalProgramData 'pg-install.log')
)
if ($code -ne 0) {
  $failed = 'PostgreSQL provisioning'
  if (Test-Path $script:LegacyStageFile) {
    try { $failed = (Get-Content -LiteralPath $script:LegacyStageFile -Raw).Trim() } catch {}
  }
  Fail-Stage $failed $code "install-pg.ps1 exit=$code"
}
# Service must exist and be Automatic
$svc = Get-Service -Name $script:UniversalPgService -ErrorAction SilentlyContinue
if (-not $svc) {
  Fail-Stage 'Stage 7: Windows Service Registration' 17 'HitzQMS-PostgreSQL service missing after install-pg.ps1 success'
}
Complete-Stage 'Stage 4-8: PostgreSQL provisioning and database readiness' $true 0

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
  '-RuntimeConfigPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
  '-LogPath',(Join-Path $script:UniversalProgramData 'backend-service.log')
)
if ($code -ne 0) {
  Fail-Stage 'Stage 9: Backend, Socket.IO, firewall, health verification' 21 "install-backend-service.ps1 exit=$code"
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
  $code = Invoke-ExternalTimed -FilePath $psExe -TimeoutSec 120 -StageName 'combined' -ArgumentList @(
    '-ExecutionPolicy','Bypass','-NoProfile','-NonInteractive','-File',$enableLocalScript,
    '-RuntimeJsonPath',(Join-Path $script:UniversalProgramData 'qms-runtime.json'),
    '-ProgramDataDir',$script:UniversalProgramData,
    '-InstallerVersion',$InstallerVersion
  )
  if ($code -eq 32) {
    Fail-Stage 'Stage 11: Combined Main Server + Local Workstation' 32 'qms-runtime.json ownership check failed; data not modified'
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
    '-ProgramDataDir',$script:UniversalProgramData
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
# Final report
# ---------------------------------------------------------------------------
Set-CurrentStage 'COMPLETED'
Ensure-StandardUserAcl -RuntimePath (Join-Path $script:UniversalProgramData 'qms-runtime.json') -ParentDir $script:UniversalProgramData
$fatalVideoMissing = $false
$report = @{
  ok = $true
  product = 'HitzQMS'
  version = $InstallerVersion
  displayVersion = 'Version 2'
  installAction = $InstallAction
  installRole = $InstallRole
  localWorkstation = $LocalWorkstation
  logFile = $script:LogFile
  stages = $script:StageResults
  timestamp = (Get-Date).ToUniversalTime().ToString('o')
}
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $script:ReportFile -Encoding UTF8
Write-InstallLog "Installation orchestration completed. Report=$script:ReportFile"
exit 0
