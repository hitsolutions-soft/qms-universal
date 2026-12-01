$ErrorActionPreference = "Stop"
$src = "c:\Users\bader\Desktop\QMS Updated"
$dst = "C:\Program Files\Hospital-QMS\resources\app"
$log = Join-Path $src "scratch\theme_fix_deploy.txt"
$bak = Join-Path $src ("deploy_reports_theme_fix_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))

try {
  New-Item -ItemType Directory -Path (Split-Path $log -Parent) -Force | Out-Null
  New-Item -ItemType Directory -Path $bak -Force | Out-Null
  Copy-Item (Join-Path $dst "frontend\build") (Join-Path $bak "frontend\build") -Recurse -Force
  Copy-Item (Join-Path $src "frontend\build\*") (Join-Path $dst "frontend\build") -Recurse -Force
  Copy-Item (Join-Path $src "backend\services\analyticsReportService.js") (Join-Path $dst "backend\services\analyticsReportService.js") -Force

  Get-Process Hospital-QMS -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 2
  Get-NetTCPConnection -LocalPort 5000 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  Start-Process "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"

  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $r = Invoke-WebRequest "http://127.0.0.1:5000/api/health" -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -lt 500) { $ok = $true; break }
    } catch { Start-Sleep -Milliseconds 500 }
  }

  $manifest = Get-Content (Join-Path $dst "frontend\build\asset-manifest.json") -Raw
  Set-Content -Path $log -Value @("status=$(if ($ok) {'SUCCESS'} else {'FAIL'})", "backup=$bak", $manifest) -Encoding UTF8
  if (-not $ok) { exit 1 }
  exit 0
} catch {
  Set-Content -Path $log -Value @("status=FAILED", "error=$($_.Exception.Message)") -Encoding UTF8
  exit 1
}
