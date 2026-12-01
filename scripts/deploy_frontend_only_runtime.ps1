# Hot-patch ONLY frontend/build into installed Hospital-QMS runtime.
# Backs up existing build first. Does NOT touch backend, DB, credentials, or installer.
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_frontend_only_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_frontend_only_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
$exitCode = 1

function Write-DeployLog {
  param([string[]]$Lines)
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

  $marker = $false
  foreach ($f in (Get-ChildItem -Path $jsDir -Filter "main.*.js" -ErrorAction SilentlyContinue)) {
    $txt = Get-Content -Path $f.FullName -Raw -ErrorAction SilentlyContinue
    if ($txt -and (
      $txt.Contains("disp-modal-print-bar") -or
      $txt.Contains("Printer not configured") -or
      $txt.Contains("Register New Ticket Dispenser")
    )) {
      $marker = $true
      break
    }
  }
  $cssMarker = $false
  foreach ($f in (Get-ChildItem -Path $cssDir -Filter "main.*.css" -ErrorAction SilentlyContinue)) {
    $txt = Get-Content -Path $f.FullName -Raw -ErrorAction SilentlyContinue
    # min-height:0 is required; bare height:0 collapses the register/edit modal
    $formRule = [regex]::Match($txt, '\.disp-modal-card>form\{[^}]+\}').Value
    if ($formRule -and ($formRule -notmatch '(?<![-\w])height\s*:\s*0')) {
      $cssMarker = $true
      break
    }
  }

  if ($jsKeep -ne $srcJs) { throw "Deployed JS mismatch: got $jsKeep expected $srcJs" }
  if (-not $marker) { throw "Frontend marker missing (print-bar / Printer not configured)" }
  if (-not $cssMarker) { throw "CSS marker missing: form must not use height:0 (modal collapse bug)" }

  # Clear Chromium caches so Electron serves new hashed assets
  $appData = Join-Path $env:APPDATA "hospital-queue-management-system"
  foreach ($c in @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache")) {
    $p = Join-Path $appData $c
    if (Test-Path $p) { Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue }
  }

  # Soft restart installed app on port 5000 (frontend-only patch)
  $conns = @()
  try {
    $conns = @(Get-NetTCPConnection -LocalPort 5000 -ErrorAction SilentlyContinue |
      Where-Object { $_.State -eq "Listen" } |
      Select-Object -ExpandProperty OwningProcess -Unique)
  } catch {}
  foreach ($procId in $conns) {
    if ($procId -and $procId -gt 0) {
      $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($proc -and ($proc.ProcessName -match "Hospital-QMS|electron")) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      }
    }
  }
  Start-Sleep -Seconds 2
  $exe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
  if (Test-Path $exe) { Start-Process -FilePath $exe | Out-Null }

  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:5000/api/health" -UseBasicParsing -TimeoutSec 3
      if ($r.StatusCode -lt 500) { $ready = $true; break }
    } catch { Start-Sleep -Milliseconds 500 }
  }

  $assetOk = $false
  $servedIndexJs = ""
  try {
    $idx = Invoke-WebRequest -Uri "http://127.0.0.1:5000/" -UseBasicParsing -TimeoutSec 5
    $servedIndexJs = [regex]::Match($idx.Content, "main\.[a-f0-9]+\.js").Value
    $asset = Invoke-WebRequest -Uri ("http://127.0.0.1:5000/static/js/" + $srcJs) -UseBasicParsing -TimeoutSec 8
    if ($asset.StatusCode -eq 200 -and $asset.RawContentLength -gt 1000) { $assetOk = $true }
  } catch {}

  if (-not $ready) { throw "Health check failed after restart" }
  if (-not $assetOk) { throw "Port 5000 did not serve new JS asset $srcJs" }
  if ($servedIndexJs -and $servedIndexJs -ne $srcJs) {
    throw "index.html on :5000 references $servedIndexJs but expected $srcJs"
  }

  Write-DeployLog @(
    "SUCCESS",
    "ready=$ready",
    "assetOk=$assetOk",
    "srcJs=$srcJs",
    "srcCss=$srcCss",
    "servedIndexJs=$servedIndexJs",
    "frontendMarker=$marker",
    "cssNoFormHeight0=$cssMarker",
    "backup=$backupRoot",
    "backendUntouched=true",
    "installerRebuilt=false",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 0
} catch {
  Write-DeployLog @(
    "ERROR: $($_.Exception.Message)",
    "backup=$backupRoot",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 1
}

exit $exitCode
