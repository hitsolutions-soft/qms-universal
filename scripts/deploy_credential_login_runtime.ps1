# Hot-patch counter/dispenser credential persistence + login hardening into
# installed Hospital-QMS runtime. Does NOT rebuild the installer.
# Does NOT reset production credentials or databases.
$ErrorActionPreference = "Stop"

$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$logFile = Join-Path $srcRoot "deploy_credential_login_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_credential_login_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))

function Write-DeployLog([string[]]$Lines) {
  Set-Content -Path $logFile -Value ($Lines -join "`r`n") -Encoding UTF8
}

try {
  if (-not (Test-Path $dstRoot)) { throw "Installed runtime not found: $dstRoot" }
  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null

  $files = @(
    "backend\routes\auth.js",
    "backend\config\localDAL.js",
    "backend\routes\dispensers.js",
    "frontend\src\services\authService.js",
    "frontend\src\context\AuthContext.js"
  )

  $copied = @()
  foreach ($rel in $files) {
    $from = Join-Path $srcRoot $rel
    $to = Join-Path $dstRoot $rel
    if (-not (Test-Path $from)) { throw "Missing source: $from" }
    if (Test-Path $to) {
      $bak = Join-Path $backupRoot $rel
      New-Item -ItemType Directory -Path (Split-Path $bak -Parent) -Force | Out-Null
      Copy-Item -Path $to -Destination $bak -Force
    }
    New-Item -ItemType Directory -Path (Split-Path $to -Parent) -Force | Out-Null
    Copy-Item -Path $from -Destination $to -Force
    $sh = (Get-FileHash $from -Algorithm SHA256).Hash
    $dh = (Get-FileHash $to -Algorithm SHA256).Hash
    if ($sh -ne $dh) { throw "Hash mismatch after copy: $rel" }
    $copied += $rel
  }

  # Restart backend listener on port 5000 without touching PostgreSQL data
  $listen = Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  $oldPid = if ($listen) { $listen.OwningProcess } else { $null }
  if ($oldPid) {
    Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }

  $bat = "C:\Program Files\Hospital-QMS\resources\installer\backend\start-backend-service.bat"
  $exe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
  $serverJs = Join-Path $dstRoot "backend\server.js"
  if (Test-Path $bat) {
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$bat`"" -WindowStyle Hidden
  } elseif (Test-Path $exe) {
    Start-Process -FilePath $exe -ArgumentList "`"$serverJs`"" -WindowStyle Hidden
  } else {
    Start-Process -FilePath "node.exe" -ArgumentList "`"$serverJs`"" -WorkingDirectory (Join-Path $dstRoot "backend") -WindowStyle Hidden
  }

  $healthOk = $false
  $health = $null
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 2
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:5000/api/health" -TimeoutSec 3
      if ($health.status -eq "ok" -or $health.databaseStatus -eq "CONNECTED") {
        $healthOk = $true
        break
      }
    } catch {}
  }

  $newPid = (Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
  $dispText = Get-Content (Join-Path $dstRoot "backend\routes\dispensers.js") -Raw
  $authText = Get-Content (Join-Path $dstRoot "backend\routes\auth.js") -Raw
  $dalText = Get-Content (Join-Path $dstRoot "backend\config\localDAL.js") -Raw

  $lines = @(
    "CREDENTIAL LOGIN RUNTIME DEPLOY",
    "timestamp=$(Get-Date -Format o)",
    "backup=$backupRoot",
    "copied=$($copied -join ', ')",
    "oldPid=$oldPid",
    "newPid=$newPid",
    "healthOk=$healthOk",
    "databaseStatus=$($health.databaseStatus)",
    "has_passwordChanged=$($dispText -match 'passwordChanged')",
    "has_allowPasswordChange=$($dispText -match 'allowPasswordChange')",
    "has_findDispenserAccount=$($dispText -match 'findDispenserAccount')",
    "has_no_dispenser123=$(-not ($dispText -match 'dispenser123'))",
    "has_storedHash_guard=$($authText -match 'storedHash')",
    "has_nested_password_strip=$($dalText -match 'never let that')",
    "installerRebuilt=false",
    "productionCredentialsReset=false",
    "RESULT=$(if ($healthOk) { 'SUCCESS' } else { 'FAIL_HEALTH' })"
  )
  Write-DeployLog $lines
  if (-not $healthOk) { exit 1 }
  exit 0
} catch {
  Write-DeployLog @("CREDENTIAL LOGIN RUNTIME DEPLOY", "RESULT=FAIL", "error=$($_.Exception.Message)")
  exit 1
}
