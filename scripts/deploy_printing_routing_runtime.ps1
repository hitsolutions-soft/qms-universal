# Hot-patch printing routing + receipt templates into installed Hospital-QMS runtime.
# Does NOT rebuild the installer. Preserves ProgramData credentials and databases.
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_printing_routing_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_printing_routing_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))
$exitCode = 1
$backedUp = @()

$backendFiles = @(
  "backend\utils\receiptTemplates.js",
  "backend\utils\printerReadiness.js",
  "backend\utils\networkInfo.js",
  "backend\utils\credentialVault.js",
  "backend\utils\counterCooldown.js",
  "backend\utils\deferredAutoCall.js",
  "backend\utils\counterDisplayPayload.js",
  "backend\utils\displayThemes.js",
  "backend\utils\patientCounterTheme.js",
  "backend\utils\refreshProof.js",
  "backend\utils\sessionPolicy.js",
  "backend\utils\transientErrors.js",
  "backend\utils\voiceLanguage.js",
  "backend\utils\backupHelper.js",
  "backend\services\printJobTracker.js",
  "backend\services\printingService.js",
  "backend\services\headOfficeWorker.js",
  "backend\db\migrations\030_authenticated_credential_vault.sql",
  "backend\config\databasePort.js",
  "backend\config\localDAL.js",
  "backend\config\localPgPool.js",
  "backend\config\supabaseDAL.js",
  "backend\routes\auth.js",
  "backend\routes\counters.js",
  "backend\routes\dispensers.js",
  "backend\routes\displays.js",
  "backend\routes\system.js",
  "backend\routes\tickets.js",
  "backend\server.js",
  "main.js",
  "docs\PRINTING_SETUP.md"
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
  param([int]$Attempts = 60)
  for ($i = 0; $i -lt $Attempts; $i++) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:5000/api/health" -UseBasicParsing -TimeoutSec 3
      if ($r.StatusCode -eq 200) { return $true }
    } catch {
      Start-Sleep -Milliseconds 1000
    }
  }
  return $false
}

function Restart-HospitalQms {
  $exe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
  $qmsProcs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.ProcessName -match "Hospital-QMS" -or $_.ProcessName -match "electron") -and 
    $_.Path -and ($_.Path -like "C:\Program Files\Hospital-QMS\*")
  }
  foreach ($p in $qmsProcs) {
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    } catch { }
  }

  try {
    $conns = @(Get-NetTCPConnection -LocalPort 5000 -ErrorAction SilentlyContinue |
      Where-Object { $_.State -eq "Listen" } |
      Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($procId in $conns) {
      if ($procId -and $procId -gt 0) {
        $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($proc -and $proc.Path -and (
          ($proc.Path -like "C:\Program Files\Hospital-QMS\*") -or
          ($proc.Path -like "*QMS Updated*")
        )) {
          Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
      }
    }
  } catch { }

  # Stop any lingering dev electron processes holding the single-instance lock
  $devProcs = Get-Process -Name "electron" -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and ($_.Path -like "*QMS Updated*")
  }
  foreach ($dp in $devProcs) {
    try { Stop-Process -Id $dp.Id -Force -ErrorAction SilentlyContinue } catch { }
  }

  Start-Sleep -Seconds 3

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

  # Restore root files beside Hospital-QMS.exe from dist-installer\win-unpacked if missing
  $instRoot = "C:\Program Files\Hospital-QMS"
  $unpackedRoot = Join-Path $srcRoot "dist-installer\win-unpacked"
  $rootFiles = @(
    "chrome_100_percent.pak",
    "chrome_200_percent.pak",
    "d3dcompiler_47.dll",
    "dxcompiler.dll",
    "dxil.dll",
    "ffmpeg.dll",
    "libEGL.dll",
    "libGLESv2.dll",
    "LICENSE.electron.txt",
    "LICENSES.chromium.html",
    "resources.pak",
    "snapshot_blob.bin",
    "v8_context_snapshot.bin",
    "vk_swiftshader.dll",
    "vk_swiftshader_icd.json",
    "vulkan-1.dll"
  )
  foreach ($rf in $rootFiles) {
    $srcRf = Join-Path $unpackedRoot $rf
    $dstRf = Join-Path $instRoot $rf
    if ((Test-Path $srcRf) -and (-not (Test-Path $dstRf))) {
      try {
        Copy-Item -Path $srcRf -Destination $dstRf -Force
      } catch {
        Write-Warning "Could not copy $rf - $($_.Exception.Message)"
      }
    }
  }

  foreach ($rel in $backendFiles) {
    $src = Join-Path $srcRoot $rel
    if (-not (Test-Path $src)) { throw "Missing source: $src" }
    Backup-TargetFile -RelativePath $rel
  }

  $progDataSvc = "C:\ProgramData\HospitalQMS\start-backend-service.bat"
  $instSvc = Join-Path $srcRoot "installer\backend\start-backend-service.bat"
  if (Test-Path $instSvc) {
    try {
      if (Test-Path $progDataSvc) {
        $bakSvc = Join-Path $backupRoot "start-backend-service.bat"
        Copy-Item -Path $progDataSvc -Destination $bakSvc -Force
      }
      Copy-Item -Path $instSvc -Destination $progDataSvc -Force
    } catch { }
  }

  if (Test-Path $frontendDst) {
    $feBackup = Join-Path $backupRoot "frontend\build"
    New-Item -ItemType Directory -Path $feBackup -Force | Out-Null
    Copy-Item -Path (Join-Path $frontendDst "*") -Destination $feBackup -Recurse -Force
    $script:backedUp += "frontend\build"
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

  Copy-Item -Path (Join-Path $frontendSrc "*") -Destination $frontendDst -Recurse -Force

  $indexHtml = Join-Path $frontendDst "index.html"
  if (Test-Path $indexHtml) {
    $indexText = Get-Content -Path $indexHtml -Raw -ErrorAction SilentlyContinue
    $jsKeep = [regex]::Match($indexText, "main\.[a-f0-9]+\.js").Value
    $cssKeep = [regex]::Match($indexText, "main\.[a-f0-9]+\.css").Value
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
  }

  $appData = Join-Path $env:APPDATA "hospital-queue-management-system"
  foreach ($c in @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache")) {
    $p = Join-Path $appData $c
    if (Test-Path $p) {
      Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  Restart-HospitalQms
  $ready = Wait-HealthReady

  $svcHash = (Get-FileHash (Join-Path $dstRoot "backend\services\printingService.js") -Algorithm SHA256).Hash
  $svcSrc = (Get-FileHash (Join-Path $srcRoot "backend\services\printingService.js") -Algorithm SHA256).Hash
  $tplHash = (Get-FileHash (Join-Path $dstRoot "backend\utils\receiptTemplates.js") -Algorithm SHA256).Hash
  $tplSrc = (Get-FileHash (Join-Path $srcRoot "backend\utils\receiptTemplates.js") -Algorithm SHA256).Hash
  $svcMatch = ($svcHash -eq $svcSrc)
  $tplMatch = ($tplHash -eq $tplSrc)

  $feMarker = $false
  $jsFiles = Get-ChildItem -Path (Join-Path $frontendDst "static\js") -Filter "main.*.js" -ErrorAction SilentlyContinue
  foreach ($f in $jsFiles) {
    $txt = Get-Content -Path $f.FullName -Raw -ErrorAction SilentlyContinue
    if ($txt -and (
      $txt.Contains("electron_local") -or
      $txt.Contains("browser_bridge") -or
      $txt.Contains("PRINT_MODE_ELECTRON_LOCAL")
    )) {
      $feMarker = $true
      break
    }
  }

  if (-not $svcMatch -or -not $tplMatch) {
    throw "Hash verification failed after copy (svcMatch=$svcMatch tplMatch=$tplMatch)"
  }

  if (-not $feMarker) {
    throw "Frontend build marker missing (printMode electron_local/browser_bridge) in installed static/js"
  }

  $owningProcId = (Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -First 1)
  $owningProc = if ($owningProcId) { Get-Process -Id $owningProcId -ErrorAction SilentlyContinue } else { $null }
  $owningPath = if ($owningProc) { $owningProc.Path } else { "" }
  $isInstalledProc = ($owningPath -and ($owningPath -like "C:\Program Files\Hospital-QMS\*"))

  if (-not $ready) {
    Write-DeployLog @(
      "ERROR: Deployed files match source but health check failed after restart.",
      "backup=$backupRoot",
      "svcMatch=$svcMatch",
      "tplMatch=$tplMatch",
      "frontendMarker=$feMarker",
      "owningPid=$owningProcId",
      "owningPath=$owningPath",
      "isInstalledProc=$isInstalledProc",
      "timestamp=$(Get-Date -Format o)"
    )
    $exitCode = 2
  } else {
    Write-DeployLog @(
      "SUCCESS",
      "ready=$ready",
      "svcMatch=$svcMatch",
      "tplMatch=$tplMatch",
      "frontendMarker=$feMarker",
      "svcHash=$svcHash",
      "tplHash=$tplHash",
      "owningPid=$owningProcId",
      "owningPath=$owningPath",
      "isInstalledProc=$isInstalledProc",
      "backup=$backupRoot",
      "hardwarePhysicalDetection=NOT_TESTED",
      "hardwarePaperOutput=NOT_TESTED",
      "hardwareCutting=NOT_TESTED",
      "hardwareSpeed=NOT_TESTED",
      "timestamp=$(Get-Date -Format o)"
    )
    $exitCode = 0
  }
} catch {
  $errMsg = $_.Exception.Message
  try { Restore-FromBackup } catch { }

  Write-DeployLog @(
    "ERROR: $errMsg",
    "backup=$backupRoot",
    "timestamp=$(Get-Date -Format o)"
  )
  $exitCode = 1
}

exit $exitCode
