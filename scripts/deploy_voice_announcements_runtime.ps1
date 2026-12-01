# Hot-patch waiting-area voice announcements into installed Hospital-QMS.
# Does NOT rebuild the installer. Preserves ProgramData credentials and databases.
# Compatible with Windows PowerShell 5.1.
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_voice_announcements_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_voice_announcements_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
$exitCode = 1

function Write-DeployLog {
  param([string[]]$Lines)
  Set-Content -Path $logFile -Value ($Lines -join "`r`n") -Encoding UTF8
}

function Wait-HealthReady {
  param([int]$Attempts = 50)
  for ($i = 0; $i -lt $Attempts; $i++) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:5000/api/health" -UseBasicParsing -TimeoutSec 3
      if ($r.StatusCode -lt 500) { return $true }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  return $false
}

function Stop-HospitalRuntime {
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    Get-Process Hospital-QMS -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-Process electron -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -and ($_.Path -like '*Hospital-QMS*' -or $_.Path -like '*\Hospital-QMS\*')
    } | Stop-Process -Force -ErrorAction SilentlyContinue
    try {
      Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue |
        ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
    } catch { }
    Start-Sleep -Seconds 2
    $still = Get-Process Hospital-QMS -ErrorAction SilentlyContinue
    $portBusy = $null
    try {
      $portBusy = Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue
    } catch { }
    if (-not $still -and -not $portBusy) { return }
  }
}

function Backup-And-CopyFile {
  param([string]$RelPath)
  $src = Join-Path $srcRoot $RelPath
  $dst = Join-Path $dstRoot $RelPath
  if (-not (Test-Path $src)) {
    throw "Missing source file: $src"
  }
  $backupPath = Join-Path $backupRoot $RelPath
  $backupDir = Split-Path $backupPath -Parent
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
  $dstDir = Split-Path $dst -Parent
  if (-not (Test-Path $dstDir)) {
    New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
  }
  if (Test-Path $dst) {
    Copy-Item -Path $dst -Destination $backupPath -Force
  }
  Copy-Item -Path $src -Destination $dst -Force
}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) {
    throw "Administrator privileges required. Re-run APPLY_VOICE_ANNOUNCEMENTS_TO_RUNTIME.bat elevated."
  }

  if (-not (Test-Path $dstRoot)) {
    throw "Installed runtime not found: $dstRoot"
  }

  $frontendSrc = Join-Path $srcRoot "frontend\build"
  $frontendDst = Join-Path $dstRoot "frontend\build"
  if (-not (Test-Path $frontendSrc)) {
    throw "Frontend build missing at $frontendSrc - run npm run build in frontend first"
  }

  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
  Stop-HospitalRuntime

  if (Test-Path $frontendDst) {
    $feBackup = Join-Path $backupRoot "frontend\build"
    New-Item -ItemType Directory -Path $feBackup -Force | Out-Null
    Copy-Item -Path (Join-Path $frontendDst "*") -Destination $feBackup -Recurse -Force
  } else {
    New-Item -ItemType Directory -Path $frontendDst -Force | Out-Null
  }

  $robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
  if (Test-Path $robocopy) {
    & $robocopy $frontendSrc $frontendDst /E /IS /IT /NFL /NDL /NJH /NJS /nc /ns /np | Out-Null
    $rc = $LASTEXITCODE
    if ($rc -ge 8) { throw "robocopy frontend failed with exit code $rc" }
  } else {
    Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force
  }

  $backendFiles = @(
    "backend\server.js",
    "backend\routes\counters.js",
    "backend\routes\tickets.js",
    "backend\routes\settings.js",
    "backend\services\voiceAnnouncementSystem.js",
    "backend\services\urduAudioGenerator.js",
    "backend\services\ultraFastQueueSystem.js",
    "backend\utils\voiceLanguage.js",
    "backend\config\audioEligibilityManifest.json"
  )
  foreach ($rel in $backendFiles) {
    Backup-And-CopyFile -RelPath $rel
  }

  # Copy approved Urdu segment library (never wipe existing full announcements)
  $segSrc = Join-Path $srcRoot "backend\audio\ur\segments"
  $segDst = Join-Path $dstRoot "backend\audio\ur\segments"
  if (Test-Path $segSrc) {
    $segBackup = Join-Path $backupRoot "backend\audio\ur\segments"
    if (Test-Path $segDst) {
      New-Item -ItemType Directory -Path $segBackup -Force | Out-Null
      Copy-Item -Path (Join-Path $segDst "*") -Destination $segBackup -Recurse -Force -ErrorAction SilentlyContinue
    } else {
      New-Item -ItemType Directory -Path $segDst -Force | Out-Null
    }
    if (Test-Path $robocopy) {
      & $robocopy $segSrc $segDst /E /IS /IT /NFL /NDL /NJH /NJS /nc /ns /np | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "robocopy segments failed with exit code $LASTEXITCODE" }
    } else {
      Copy-Item -Path (Join-Path $segSrc "*") -Destination $segDst -Recurse -Force
    }
  }

  $appData = Join-Path $env:APPDATA "hospital-queue-management-system"
  foreach ($c in @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache")) {
    $p = Join-Path $appData $c
    if (Test-Path $p) {
      Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $exe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
  if (-not (Test-Path $exe)) { throw "Hospital-QMS.exe not found at $exe" }
  Start-Process -FilePath $exe | Out-Null
  $ready = Wait-HealthReady

  $manifestPath = Join-Path $frontendDst "asset-manifest.json"
  $srcManifest = Join-Path $frontendSrc "asset-manifest.json"
  $srcJs = ""
  $dstJs = ""
  if (Test-Path $srcManifest) {
    $srcJson = Get-Content $srcManifest -Raw | ConvertFrom-Json
    $srcJs = [string]$srcJson.files.'main.js'
  }
  if (Test-Path $manifestPath) {
    $dstJson = Get-Content $manifestPath -Raw | ConvertFrom-Json
    $dstJs = [string]$dstJson.files.'main.js'
  }
  $voiceLangInstalled = Test-Path (Join-Path $dstRoot "backend\utils\voiceLanguage.js")
  $voiceSysInstalled = Test-Path (Join-Path $dstRoot "backend\services\voiceAnnouncementSystem.js")
  $match = ($srcJs -ne "") -and ($srcJs -eq $dstJs) -and $voiceLangInstalled -and $voiceSysInstalled -and $ready

  $lines = @(
    "VOICE ANNOUNCEMENTS RUNTIME DEPLOY",
    "Elevated: $isAdmin",
    "Backup: $backupRoot",
    "Health ready: $ready",
    "Source main.js: $srcJs",
    "Installed main.js: $dstJs",
    "voiceLanguage.js installed: $voiceLangInstalled",
    "voiceAnnouncementSystem.js installed: $voiceSysInstalled",
    "Installer rebuild: NO",
    "Credentials/DB reset: NO",
    "Result: $(if ($match) { 'SUCCESS' } else { 'FAILED' })",
    "timestamp=$(Get-Date -Format o)"
  )
  Write-DeployLog $lines
  if ($match) { $exitCode = 0 } else { $exitCode = 2 }
} catch {
  Write-DeployLog @(
    "ERROR: $($_.Exception.Message)",
    "backup=$backupRoot",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 1
}

exit $exitCode
