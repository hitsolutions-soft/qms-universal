# Hot-patch kiosk idle keepalive / reconnect into the installed Hospital-QMS runtime.
# Does NOT rebuild the installer. Preserves ProgramData credentials and databases.
# Compatible with Windows PowerShell 5.1 (ASCII punctuation, UTF-8 with BOM).
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_kiosk_keepalive_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_kiosk_keepalive_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
$exitCode = 1
$backedUp = @()

$backendFiles = @(
  "backend\server.js"
)

$electronFiles = @(
  "main.js"
)

function Write-DeployLog {
  param([string[]]$Lines)
  Set-Content -Path $logFile -Value ($Lines -join "`r`n") -Encoding UTF8
}

function Backup-TargetFile {
  param([string]$RelativePath)
  $src = Join-Path $dstRoot $RelativePath
  if (-not (Test-Path $src)) { return }
  $dst = Join-Path $backupRoot $RelativePath
  $dstDir = Split-Path $dst -Parent
  if (-not (Test-Path $dstDir)) {
    New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
  }
  Copy-Item -Path $src -Destination $dst -Force
  $script:backedUp += $RelativePath
}

function Restore-FromBackup {
  if (-not (Test-Path $backupRoot)) { return }
  foreach ($rel in $script:backedUp) {
    $bak = Join-Path $backupRoot $rel
    $dst = Join-Path $dstRoot $rel
    if (Test-Path $bak) {
      $dstDir = Split-Path $dst -Parent
      if (-not (Test-Path $dstDir)) {
        New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
      }
      Copy-Item -Path $bak -Destination $dst -Force
    }
  }
  $feBak = Join-Path $backupRoot "frontend\build"
  $feDst = Join-Path $dstRoot "frontend\build"
  if (Test-Path $feBak) {
    Copy-Item -Path (Join-Path $feBak "*") -Destination $feDst -Recurse -Force
  }
}

function Wait-HealthReady {
  param([int]$Attempts = 40)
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

function Restart-HospitalQms {
  $conns = @()
  try {
    $conns = @(Get-NetTCPConnection -LocalPort 5000 -ErrorAction SilentlyContinue |
      Where-Object { $_.State -eq "Listen" } |
      Select-Object -ExpandProperty OwningProcess -Unique)
  } catch { }

  foreach ($procId in $conns) {
    if ($procId -and $procId -gt 0) {
      $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($proc -and ($proc.ProcessName -match "Hospital-QMS|electron|node")) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      }
    }
  }

  Start-Sleep -Seconds 2
  $exe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
  if (Test-Path $exe) {
    Start-Process -FilePath $exe | Out-Null
  }
}

try {
  if (-not (Test-Path $dstRoot)) {
    throw "Installed runtime not found: $dstRoot"
  }

  $frontendSrc = Join-Path $srcRoot "frontend\build"
  $frontendDst = Join-Path $dstRoot "frontend\build"
  if (-not (Test-Path $frontendSrc)) {
    throw "Frontend build missing at $frontendSrc - run npm run build in frontend first"
  }

  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null

  foreach ($rel in ($backendFiles + $electronFiles)) {
    $src = Join-Path $srcRoot $rel
    if (-not (Test-Path $src)) { throw "Missing source: $src" }
    Backup-TargetFile -RelativePath $rel
  }

  if (Test-Path $frontendDst) {
    $feBackup = Join-Path $backupRoot "frontend\build"
    New-Item -ItemType Directory -Path $feBackup -Force | Out-Null
    Copy-Item -Path (Join-Path $frontendDst "*") -Destination $feBackup -Recurse -Force
    $script:backedUp += "frontend\build"
  }

  foreach ($rel in ($backendFiles + $electronFiles)) {
    $src = Join-Path $srcRoot $rel
    $dst = Join-Path $dstRoot $rel
    $dstDir = Split-Path $dst -Parent
    if (-not (Test-Path $dstDir)) {
      New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    }
    Copy-Item -Path $src -Destination $dst -Force
  }

  Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force

  $appData = Join-Path $env:APPDATA "hospital-queue-management-system"
  foreach ($c in @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache")) {
    $p = Join-Path $appData $c
    if (Test-Path $p) {
      Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  Restart-HospitalQms
  $ready = Wait-HealthReady

  $srvHash = (Get-FileHash (Join-Path $dstRoot "backend\server.js") -Algorithm SHA256).Hash
  $srvSrc = (Get-FileHash (Join-Path $srcRoot "backend\server.js") -Algorithm SHA256).Hash
  $mainHash = (Get-FileHash (Join-Path $dstRoot "main.js") -Algorithm SHA256).Hash
  $mainSrcHash = (Get-FileHash (Join-Path $srcRoot "main.js") -Algorithm SHA256).Hash
  $serverMatch = ($srvHash -eq $srvSrc)
  $mainMatch = ($mainHash -eq $mainSrcHash)

  $feMarker = $false
  $jsFiles = Get-ChildItem -Path (Join-Path $frontendDst "static\js") -Filter "main.*.js" -ErrorAction SilentlyContinue
  foreach ($f in $jsFiles) {
    $txt = Get-Content -Path $f.FullName -Raw -ErrorAction SilentlyContinue
    if ($txt -and ($txt.Contains("KioskKeepalive") -or $txt.Contains("ensureConnected") -or $txt.Contains("pendingDeptTap"))) {
      $feMarker = $true
      break
    }
  }

  if (-not $serverMatch -or -not $mainMatch) {
    throw "Hash verification failed after copy (serverMatch=$serverMatch mainMatch=$mainMatch)"
  }

  if (-not $feMarker) {
    throw "Frontend build marker missing (KioskKeepalive/ensureConnected) in installed static/js"
  }

  if (-not $ready) {
    Write-DeployLog @(
      "ERROR: Deployed files match source but health check failed after restart.",
      "backup=$backupRoot",
      "serverMatch=$serverMatch",
      "mainMatch=$mainMatch",
      "frontendMarker=$feMarker",
      "timestamp=$(Get-Date -Format o)"
    )
    $exitCode = 2
  } else {
    Write-DeployLog @(
      "SUCCESS",
      "ready=$ready",
      "serverMatch=$serverMatch",
      "mainMatch=$mainMatch",
      "frontendMarker=$feMarker",
      "serverHash=$srvHash",
      "mainHash=$mainHash",
      "backup=$backupRoot",
      "timestamp=$(Get-Date -Format o)"
    )
    $exitCode = 0
  }
} catch {
  $errMsg = $_.Exception.Message
  try { Restore-FromBackup } catch { }

  Write-DeployLog @(
    "ERROR: $errMsg",
    "rolledBack=$(Test-Path $backupRoot)",
    "backup=$backupRoot",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 1
}

exit $exitCode
