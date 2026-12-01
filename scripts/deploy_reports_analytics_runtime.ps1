# Hot-patch Reports & Analytics into the installed Hospital-QMS runtime.
# Does NOT rebuild the installer. Preserves ProgramData credentials and databases.
# Compatible with Windows PowerShell 5.1 (ASCII punctuation, UTF-8 with BOM).
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_reports_analytics_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_reports_analytics_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
$exitCode = 1
$backedUp = @()

$backendFiles = @(
  "backend\routes\analytics.js",
  "backend\services\analyticsReportService.js",
  "backend\package.json"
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

  $exceljsSrc = Join-Path $srcRoot "backend\node_modules\exceljs"
  if (-not (Test-Path $exceljsSrc)) {
    throw "exceljs missing in source backend\node_modules - run npm install in backend first"
  }

  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null

  foreach ($rel in $backendFiles) {
    $src = Join-Path $srcRoot $rel
    if (-not (Test-Path $src)) { throw "Missing source: $src" }
    Backup-TargetFile -RelativePath $rel
  }

  if (Test-Path $frontendDst) {
    $feBackup = Join-Path $backupRoot "frontend\build"
    New-Item -ItemType Directory -Path $feBackup -Force | Out-Null
    Copy-Item -Path (Join-Path $frontendDst "*") -Destination $feBackup -Recurse -Force
  }

  foreach ($rel in $backendFiles) {
    $src = Join-Path $srcRoot $rel
    $dst = Join-Path $dstRoot $rel
    $dstDir = Split-Path $dst -Parent
    if (-not (Test-Path $dstDir)) {
      New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    }
    Copy-Item -Path $src -Destination $dst -Force
  }

  # Install exceljs + declared transitive production deps from package.json
  # (setimmediate, archiver, fast-csv, jszip, etc.) so future installs need no manual repair
  $backendDst = Join-Path $dstRoot "backend"
  $pkgJsonSrc = Join-Path $srcRoot "backend\package.json"
  $pkgJsonDst = Join-Path $backendDst "package.json"
  if (Test-Path $pkgJsonSrc) {
    Copy-Item -Path $pkgJsonSrc -Destination $pkgJsonDst -Force
  }
  Push-Location $backendDst
  try {
    $npmPrev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & npm.cmd install exceljs@4.4.0 setimmediate@^1.0.5 archiver@^5.3.2 dayjs@^1.11.13 fast-csv@^4.3.6 jszip@^3.10.1 readable-stream@^3.6.2 saxes@^5.0.1 tmp@^0.2.3 unzipper@^0.10.14 uuid@^8.3.2 --save --no-fund --no-audit 2>&1 | Out-Null
    $ErrorActionPreference = $npmPrev
  } finally {
    Pop-Location
  }
  $excelCheck = & node -e "const path=require('path'); const root=process.argv[1]; require(path.join(root,'node_modules','exceljs')); require(path.join(root,'node_modules','setimmediate')); console.log('OK');" $backendDst 2>&1 | Out-String
  if ($excelCheck -notmatch "OK") {
    throw "exceljs install verify failed: $excelCheck"
  }

  if (-not (Test-Path $frontendDst)) {
    New-Item -ItemType Directory -Path $frontendDst -Force | Out-Null
  }
  Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force

  Restart-HospitalQms
  $healthy = Wait-HealthReady -Attempts 50
  if (-not $healthy) {
    throw "Runtime did not become healthy on port 5000 after restart"
  }

  $exitCode = 0
  Write-DeployLog @(
    "status=SUCCESS",
    "backup=$backupRoot",
    "dst=$dstRoot",
    "backendFiles=$($backendFiles -join ',')",
    "frontendBuild=deployed",
    "exceljs=deployed",
    "installerRebuild=NO",
    "credentialsReset=NO",
    "databaseReset=NO"
  )
} catch {
  $errMsg = $_.Exception.Message
  try { Restore-FromBackup } catch { }
  Write-DeployLog @(
    "status=FAILED",
    "error=$errMsg",
    "backup=$backupRoot",
    "rolledBack=$(Test-Path $backupRoot)",
    "installerRebuild=NO"
  )
  $exitCode = 1
}

exit $exitCode
