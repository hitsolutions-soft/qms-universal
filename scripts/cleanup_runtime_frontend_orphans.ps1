# Remove stale hashed frontend main.* bundles not referenced by installed index.html.
# Does NOT rebuild installer. Does NOT touch DB, credentials, or backend logic.
$ErrorActionPreference = "Stop"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$frontendDst = Join-Path $dstRoot "frontend\build"
$logFile = "c:\Users\bader\Desktop\QMS Updated\deploy_frontend_orphan_cleanup_result.txt"
$removed = @()

try {
  $indexHtml = Join-Path $frontendDst "index.html"
  if (-not (Test-Path $indexHtml)) { throw "index.html missing at $indexHtml" }
  $indexText = Get-Content -Path $indexHtml -Raw
  $jsKeep = [regex]::Match($indexText, "main\.[a-f0-9]+\.js").Value
  $cssKeep = [regex]::Match($indexText, "main\.[a-f0-9]+\.css").Value
  if (-not $jsKeep -or -not $cssKeep) { throw "Could not parse active main assets from index.html" }
  $jsHash = [regex]::Match($jsKeep, "main\.([a-f0-9]+)\.js").Groups[1].Value
  $cssHash = [regex]::Match($cssKeep, "main\.([a-f0-9]+)\.css").Groups[1].Value

  foreach ($pair in @(
    @{ Dir = (Join-Path $frontendDst "static\js"); Keep = $jsHash },
    @{ Dir = (Join-Path $frontendDst "static\css"); Keep = $cssHash }
  )) {
    if (-not (Test-Path $pair.Dir)) { continue }
    Get-ChildItem -Path $pair.Dir -File |
      Where-Object { $_.Name -match '^main\.' -and $_.Name -notmatch [regex]::Escape($pair.Keep) } |
      ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force
        $script:removed += $_.FullName
      }
  }

  # Confirm active tested bundle still present
  $activeJs = Join-Path $frontendDst ("static\js\" + $jsKeep)
  $activeCss = Join-Path $frontendDst ("static\css\" + $cssKeep)
  if (-not (Test-Path $activeJs)) { throw "Active JS missing after cleanup: $jsKeep" }
  if (-not (Test-Path $activeCss)) { throw "Active CSS missing after cleanup: $cssKeep" }

  Set-Content -Path $logFile -Value @(
    "SUCCESS",
    "keptJs=$jsKeep",
    "keptCss=$cssKeep",
    "removedCount=$($removed.Count)",
    "removed=$($removed -join '|')",
    "timestamp=$(Get-Date -Format o)"
  ) -Encoding UTF8
  exit 0
} catch {
  Set-Content -Path $logFile -Value @(
    "ERROR: $($_.Exception.Message)",
    "timestamp=$(Get-Date -Format o)"
  ) -Encoding UTF8
  exit 1
}
