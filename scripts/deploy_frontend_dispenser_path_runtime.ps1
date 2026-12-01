# Frontend-only hot-patch: dispenser login-path preservation bundle.
# Backs up existing build. Does NOT touch backend/DB/credentials.
# Does NOT rebuild the installer. Does NOT kill the backend listener.
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_frontend_dispenser_path_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_frontend_only_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))

function Write-DeployLog([string[]]$Lines) {
  Set-Content -Path $logFile -Value ($Lines -join "`r`n") -Encoding UTF8
}

try {
  $frontendSrc = Join-Path $srcRoot "frontend\build"
  $frontendDst = Join-Path $dstRoot "frontend\build"
  if (-not (Test-Path $dstRoot)) { throw "Installed runtime not found: $dstRoot" }
  if (-not (Test-Path $frontendSrc)) { throw "Frontend build missing: $frontendSrc" }
  if (-not (Test-Path $frontendDst)) {
    New-Item -ItemType Directory -Path $frontendDst -Force | Out-Null
  }

  $srcIndex = Get-Content (Join-Path $frontendSrc "index.html") -Raw
  $srcJs = [regex]::Match($srcIndex, "main\.[a-f0-9]+\.js").Value
  $srcCss = [regex]::Match($srcIndex, "main\.[a-f0-9]+\.css").Value
  if (-not $srcJs) { throw "Source index.html missing main.*.js" }

  $srcBundle = Join-Path $frontendSrc "static\js\$srcJs"
  $srcText = Get-Content $srcBundle -Raw
  if ($srcText -notmatch "qms_dispenser_login_path") {
    throw "Source bundle missing qms_dispenser_login_path marker"
  }

  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
  Copy-Item -Path (Join-Path $frontendDst "*") -Destination $backupRoot -Recurse -Force
  Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force

  $dstIndexPath = Join-Path $frontendDst "index.html"
  $dstIndex = Get-Content $dstIndexPath -Raw
  $jsKeep = [regex]::Match($dstIndex, "main\.[a-f0-9]+\.js").Value
  $cssKeep = [regex]::Match($dstIndex, "main\.[a-f0-9]+\.css").Value
  $jsHash = if ($jsKeep) { [regex]::Match($jsKeep, "main\.([a-f0-9]+)\.js").Groups[1].Value } else { "" }
  $cssHash = if ($cssKeep) { [regex]::Match($cssKeep, "main\.([a-f0-9]+)\.css").Groups[1].Value } else { "" }

  $jsDir = Join-Path $frontendDst "static\js"
  if ((Test-Path $jsDir) -and $jsHash) {
    Get-ChildItem -Path $jsDir -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^main\.' -and $_.Name -notmatch [regex]::Escape($jsHash) } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
  }
  $cssDir = Join-Path $frontendDst "static\css"
  if ((Test-Path $cssDir) -and $cssHash) {
    Get-ChildItem -Path $cssDir -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^main\.' -and $_.Name -notmatch [regex]::Escape($cssHash) } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
  }

  if ($jsKeep -ne $srcJs) { throw "Deployed JS mismatch: got $jsKeep expected $srcJs" }

  $dstBundle = Join-Path $jsDir $jsKeep
  $dstText = Get-Content $dstBundle -Raw
  $hasDispPath = $dstText -match "qms_dispenser_login_path"
  $hasPasswordChanged = $dstText -match "passwordChanged"
  if (-not $hasDispPath) { throw "Deployed bundle missing qms_dispenser_login_path" }

  # Clear Chromium caches so Electron picks up new hashed assets
  $appData = Join-Path $env:APPDATA "hospital-queue-management-system"
  foreach ($c in @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache")) {
    $p = Join-Path $appData $c
    if (Test-Path $p) { Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue }
  }

  $ready = $false
  $health = $null
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:5000/api/health" -TimeoutSec 5
    if ($health.status -eq "ok" -or $health.databaseStatus -eq "CONNECTED") { $ready = $true }
  } catch {}

  $assetOk = $false
  $servedIndexJs = ""
  try {
    $idx = Invoke-WebRequest -Uri "http://127.0.0.1:5000/" -UseBasicParsing -TimeoutSec 5
    $servedIndexJs = [regex]::Match($idx.Content, "main\.[a-f0-9]+\.js").Value
    $asset = Invoke-WebRequest -Uri ("http://127.0.0.1:5000/static/js/" + $srcJs) -UseBasicParsing -TimeoutSec 8
    if ($asset.StatusCode -eq 200 -and $asset.RawContentLength -gt 1000) { $assetOk = $true }
  } catch {}

  if (-not $ready) { throw "Health check failed (backend left running; frontend copy may still be on disk)" }
  if (-not $assetOk) { throw "Port 5000 did not serve new JS asset $srcJs" }
  if ($servedIndexJs -and $servedIndexJs -ne $srcJs) {
    throw "index.html on :5000 references $servedIndexJs but expected $srcJs"
  }

  Write-DeployLog @(
    "SUCCESS",
    "srcJs=$srcJs",
    "srcCss=$srcCss",
    "servedIndexJs=$servedIndexJs",
    "assetOk=$assetOk",
    "has_qms_dispenser_login_path=$hasDispPath",
    "has_passwordChanged=$hasPasswordChanged",
    "backup=$backupRoot",
    "backendUntouched=true",
    "backendNotRestarted=true",
    "installerRebuilt=false",
    "electronRepairPaused=true",
    "databaseStatus=$($health.databaseStatus)",
    "timestamp=$(Get-Date -Format o)"
  )
  exit 0
} catch {
  Write-DeployLog @("ERROR: $($_.Exception.Message)", "backup=$backupRoot", "timestamp=$(Get-Date -Format o)")
  exit 1
}
