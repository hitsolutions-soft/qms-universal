# Hot-patch organization branding into installed Hospital-QMS.
# Does NOT rebuild the installer. Preserves ProgramData credentials and databases.
# Compatible with Windows PowerShell 5.1.
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_org_branding_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_org_branding_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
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

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) {
    throw "Administrator privileges required to write Program Files. Re-run elevated (APPLY_ORG_BRANDING_TO_RUNTIME.bat)."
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

  # Mirror frontend build (overwrite locked-friendly via robocopy when available)
  $robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
  if (Test-Path $robocopy) {
    & $robocopy $frontendSrc $frontendDst /E /IS /IT /NFL /NDL /NJH /NJS /nc /ns /np | Out-Null
    $rc = $LASTEXITCODE
    if ($rc -ge 8) {
      throw "robocopy failed with exit code $rc"
    }
  } else {
    Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force
  }

  $settingsSrc = Join-Path $srcRoot "backend\routes\settings.js"
  $settingsDst = Join-Path $dstRoot "backend\routes\settings.js"
  if ((Test-Path $settingsSrc) -and (Test-Path (Split-Path $settingsDst -Parent))) {
    $settingsBackupDir = Join-Path $backupRoot "backend\routes"
    New-Item -ItemType Directory -Path $settingsBackupDir -Force | Out-Null
    if (Test-Path $settingsDst) {
      Copy-Item -Path $settingsDst -Destination (Join-Path $settingsBackupDir "settings.js") -Force
    }
    Copy-Item -Path $settingsSrc -Destination $settingsDst -Force
  }

  $serverSrc = Join-Path $srcRoot "backend\server.js"
  $serverDst = Join-Path $dstRoot "backend\server.js"
  if ((Test-Path $serverSrc) -and (Test-Path $serverDst)) {
    $serverBackupDir = Join-Path $backupRoot "backend"
    New-Item -ItemType Directory -Path $serverBackupDir -Force | Out-Null
    Copy-Item -Path $serverDst -Destination (Join-Path $serverBackupDir "server.js") -Force
    Copy-Item -Path $serverSrc -Destination $serverDst -Force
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
  $srcCss = ""
  $dstCss = ""
  if (Test-Path $srcManifest) {
    $srcJson = Get-Content $srcManifest -Raw | ConvertFrom-Json
    $srcJs = [string]$srcJson.files.'main.js'
    $srcCss = [string]$srcJson.files.'main.css'
  }
  if (Test-Path $manifestPath) {
    $dstJson = Get-Content $manifestPath -Raw | ConvertFrom-Json
    $dstJs = [string]$dstJson.files.'main.js'
    $dstCss = [string]$dstJson.files.'main.css'
  }

  $match = ($srcJs -ne "") -and ($srcJs -eq $dstJs) -and ($srcCss -eq $dstCss)
  $isAdminNow = $isAdmin
  $lines = @(
    "ORG BRANDING RUNTIME DEPLOY",
    "Elevated: $isAdminNow",
    "Backup: $backupRoot",
    "Health ready: $ready",
    "Source main.js: $srcJs",
    "Installed main.js: $dstJs",
    "Source main.css: $srcCss",
    "Installed main.css: $dstCss",
    "Bundle match: $match",
    "Installer rebuild: NO"
  )
  Write-DeployLog -Lines $lines

  if (-not $ready) { throw "Health check failed after restart" }
  if (-not $match) { throw "Installed frontend bundle does not match source build" }
  $exitCode = 0
} catch {
  Write-DeployLog -Lines @(
    "ORG BRANDING RUNTIME DEPLOY FAILED",
    $_.Exception.Message,
    "Installer rebuild: NO",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 1
}

exit $exitCode
