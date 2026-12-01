# ==============================================================================
# Hospital QMS - Elevated Deployment Script (Preserves Program Files Security)
# ==============================================================================
$ErrorActionPreference = "Stop"

$src = "c:\Users\bader\Desktop\QMS Updated\frontend\build"
$dst = "C:\Program Files\Hospital-QMS\resources\app\frontend\build"
$logFile = "c:\Users\bader\Desktop\QMS Updated\deploy_result.txt"

try {
    # 1. Stop any process on port 5000
    $conns = Get-NetTCPConnection -LocalPort 5000 -ErrorAction SilentlyContinue
    if ($conns) {
        foreach ($c in $conns) {
            if ($c.OwningProcess -gt 0) {
                Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
            }
        }
    }

    # 2. Deploy verified build into Program Files
    if (-not (Test-Path $src)) {
        throw "Source build directory does not exist: $src"
    }

    Copy-Item -Path "$src\*" -Destination "$dst" -Recurse -Force

    # 3. Clear Electron renderer cache (preserving config, credentials, and databases)
    $appData = "$env:APPDATA\hospital-queue-management-system"
    $caches = @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache")
    foreach ($c in $caches) {
        $p = Join-Path $appData $c
        if (Test-Path $p) {
            Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    Set-Content -Path $logFile -Value "SUCCESS" -Encoding UTF8
} catch {
    Set-Content -Path $logFile -Value "ERROR: $($_.Exception.Message)" -Encoding UTF8
}
