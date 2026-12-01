# Hot-patch admin appearance (frontend build) into the installed Hospital-QMS runtime.
# Does NOT rebuild the installer. Preserves ProgramData credentials and databases.
# Compatible with Windows PowerShell 5.1 (ASCII punctuation, UTF-8 with BOM).
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_admin_appearance_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_admin_appearance_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
$exitCode = 1

function Write-DeployLog {
  param([string[]]$Lines)
  Set-Content -Path $logFile -Value ($Lines -join "`r`n") -Encoding UTF8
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
  Get-Process Hospital-QMS -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2

  try {
    Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue |
      ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  } catch { }

  Start-Sleep -Seconds 2
  $exe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
  if (Test-Path $exe) {
    Start-Process -FilePath $exe | Out-Null
  } else {
    throw "Hospital-QMS.exe not found at $exe"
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

  # Stop runtime before file copy so Program Files assets are not locked.
  Get-Process Hospital-QMS -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Get-Process electron -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and ($_.Path -like '*Hospital-QMS*' -or $_.Path -like '*\electron\*' )
  } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  try {
    Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue |
      ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  } catch { }
  Start-Sleep -Seconds 2

  if (Test-Path $frontendDst) {
    $feBackup = Join-Path $backupRoot "frontend\build"
    New-Item -ItemType Directory -Path $feBackup -Force | Out-Null
    Copy-Item -Path (Join-Path $frontendDst "*") -Destination $feBackup -Recurse -Force
  } else {
    New-Item -ItemType Directory -Path $frontendDst -Force | Out-Null
  }

  Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force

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
  $manifestSnippet = ""
  if (Test-Path $manifestPath) {
    $manifestSnippet = (Get-Content $manifestPath -Raw).Substring(0, [Math]::Min(400, (Get-Item $manifestPath).Length))
  }

  if (-not $ready) {
    Write-DeployLog @(
      "ERROR: Frontend copied but health check failed after restart.",
      "backup=$backupRoot",
      "timestamp=$(Get-Date -Format o)"
    )
    $exitCode = 2
  } else {
    Write-DeployLog @(
      "SUCCESS",
      "ready=$ready",
      "backup=$backupRoot",
      "frontendDst=$frontendDst",
      "manifestSnippet=$manifestSnippet",
      "timestamp=$(Get-Date -Format o)"
    )
    $exitCode = 0
  }
} catch {
  Write-DeployLog @(
    "ERROR: $($_.Exception.Message)",
    "backup=$backupRoot",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 1
}

exit $exitCode
