#Requires -Version 5.1
<#
.SYNOPSIS
  Provision FFmpeg/FFprobe for HitzQMS Main Server installations.

.DESCRIPTION
  Copies verified video-tool binaries from the installer package into the stable
  runtime directory C:\QMS-VideoTools, validates -version exit codes, and records
  diagnostics in C:\ProgramData\HospitalQMS-IBCC-Lahore\qms-runtime.json.

  Does NOT delete user media, databases, credentials, or backups.
  Safe for fresh, upgrade, and repair Main Server installs.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$InstallDir,

  [string]$TargetDir = 'C:\QMS-VideoTools',

  [string]$InstallerVersion = '',

  # Lahore owns this packaged script and its standalone default.
  [string]$RuntimeJsonPath = 'C:\ProgramData\HospitalQMS-IBCC-Lahore\qms-runtime.json',

  [string]$LogDir = 'C:\ProgramData\HospitalQMS-IBCC-Lahore',

  [switch]$SkipRuntimeUpdate
)

$ErrorActionPreference = 'Stop'
$logDir = $LogDir
$logFile = Join-Path $logDir 'video-tools-provision.log'

function Write-Log([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  try {
    if (-not (Test-Path -LiteralPath $logDir)) {
      New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    }
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {}
}

function Resolve-SourceDir([string]$Root) {
  $candidates = @(
    (Join-Path $Root 'resources\video-tools'),
    (Join-Path $Root 'resources\app\installer\video-tools'),
    (Join-Path $Root 'installer\video-tools')
  )
  foreach ($c in $candidates) {
    if ((Test-Path -LiteralPath (Join-Path $c 'ffmpeg.exe')) -and
        (Test-Path -LiteralPath (Join-Path $c 'ffprobe.exe'))) {
      return $c
    }
  }
  return $null
}

function Test-ToolVersion([string]$ExePath) {
  if (-not (Test-Path -LiteralPath $ExePath)) {
    return @{ ok = $false; version = $null; error = 'missing_file' }
  }
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = '-version'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.WorkingDirectory = [System.IO.Path]::GetDirectoryName($ExePath)
    $p = [System.Diagnostics.Process]::Start($psi)
    $stdout = $p.StandardOutput.ReadToEnd()
    $null = $p.StandardError.ReadToEnd()
    if (-not $p.WaitForExit(15000)) {
      try { $p.Kill() } catch {}
      return @{ ok = $false; version = $null; error = 'timeout' }
    }
    $first = (($stdout -split "`r?`n") | Select-Object -First 1)
    if ($p.ExitCode -ne 0) {
      return @{ ok = $false; version = $first; error = "exit_$($p.ExitCode)" }
    }
    return @{ ok = $true; version = $first; error = $null }
  } catch {
    return @{ ok = $false; version = $null; error = $_.Exception.Message }
  }
}

function Update-RuntimeDiagnostics(
  [hashtable]$Ffmpeg,
  [hashtable]$Ffprobe,
  [string]$FfmpegPath,
  [string]$FfprobePath,
  [string]$SourceDir
) {
  if ($SkipRuntimeUpdate -or [string]::IsNullOrWhiteSpace($RuntimeJsonPath)) {
    Write-Log 'Skipping qms-runtime.json videoTools update (SkipRuntimeUpdate or empty RuntimeJsonPath).'
    return
  }
  $runtimePath = $RuntimeJsonPath
  $obj = @{}
  if (Test-Path -LiteralPath $runtimePath) {
    try {
      $raw = Get-Content -LiteralPath $runtimePath -Raw -Encoding UTF8
      if ($raw -and $raw.Trim().Length -gt 0) {
        $obj = $raw | ConvertFrom-Json -ErrorAction Stop | ConvertTo-Json -Depth 20 | ConvertFrom-Json
        # ConvertFrom-Json returns PSCustomObject; normalize to hashtable-like updates via Add-Member
        $map = @{}
        $obj.PSObject.Properties | ForEach-Object { $map[$_.Name] = $_.Value }
        $obj = $map
      }
    } catch {
      Write-Log "WARN: could not parse existing qms-runtime.json; will merge carefully. $_"
      $obj = @{}
    }
  }

  $obj['videoTools'] = @{
    provisionedAt = (Get-Date).ToUniversalTime().ToString('o')
    installerVersion = $InstallerVersion
    sourceDir = $SourceDir
    targetDir = $TargetDir
    ffmpegPath = $FfmpegPath
    ffprobePath = $FfprobePath
    ffmpegReady = [bool]$Ffmpeg.ok
    ffprobeReady = [bool]$Ffprobe.ok
    ffmpegVersion = $Ffmpeg.version
    ffprobeVersion = $Ffprobe.version
    ffmpegError = $Ffmpeg.error
    ffprobeError = $Ffprobe.error
    ready = ([bool]$Ffmpeg.ok -and [bool]$Ffprobe.ok)
  }

  if (-not (Test-Path -LiteralPath $logDir)) {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  }
  ($obj | ConvertTo-Json -Depth 20) | Set-Content -LiteralPath $runtimePath -Encoding UTF8
}

try {
  Write-Log "=== HitzQMS video-tools provision start (InstallDir=$InstallDir) ==="
  $sourceDir = Resolve-SourceDir -Root $InstallDir
  if (-not $sourceDir) {
    Write-Log 'ERROR: Packaged video-tools not found under InstallDir.'
    exit 31
  }
  Write-Log "Source: $sourceDir"
  Write-Log "Target: $TargetDir"

  if (-not (Test-Path -LiteralPath $TargetDir)) {
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  }

  $required = @(
    'ffmpeg.exe', 'ffprobe.exe',
    'avcodec-63.dll', 'avdevice-63.dll', 'avfilter-12.dll', 'avformat-63.dll', 'avutil-61.dll',
    'swresample-7.dll', 'swscale-10.dll',
    'LICENSE.txt', 'NOTICE.md', 'SOURCE_OFFER.txt'
  )

  foreach ($name in $required) {
    $from = Join-Path $sourceDir $name
    if (-not (Test-Path -LiteralPath $from)) {
      # Notices are required for compliance; DLLs/exes are hard requirements
      if ($name -match '\.(exe|dll)$') {
        Write-Log "ERROR: Missing required payload file: $name"
        exit 32
      }
      Write-Log "WARN: Optional compliance file missing in package: $name"
      continue
    }
    $to = Join-Path $TargetDir $name
    Copy-Item -LiteralPath $from -Destination $to -Force
    Write-Log "Copied $name"
  }

  $ffmpegPath = Join-Path $TargetDir 'ffmpeg.exe'
  $ffprobePath = Join-Path $TargetDir 'ffprobe.exe'

  $ff = Test-ToolVersion -ExePath $ffmpegPath
  $fp = Test-ToolVersion -ExePath $ffprobePath
  Write-Log ("ffmpeg: ok={0} version={1} error={2}" -f $ff.ok, $ff.version, $ff.error)
  Write-Log ("ffprobe: ok={0} version={1} error={2}" -f $fp.ok, $fp.version, $fp.error)

  Update-RuntimeDiagnostics -Ffmpeg $ff -Ffprobe $fp -FfmpegPath $ffmpegPath -FfprobePath $ffprobePath -SourceDir $sourceDir

  if (-not $ff.ok -or -not $fp.ok) {
    Write-Log 'ERROR: Video tool validation failed after copy.'
    exit 33
  }

  Write-Log '=== Video tools provisioned and validated successfully ==='
  exit 0
} catch {
  Write-Log ("FATAL: " + $_.Exception.Message)
  exit 34
}
