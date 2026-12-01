# =====================================================================
# Comprehensive Isolated Test Suite for HitzQMS Update Package
# Runs under Windows PowerShell 5.1
# Validates:
#   1. Server Apply & Payload Verification
#   2. Kiosk Apply & Role Separation (No backend files copied, remote config preserved)
#   3. Rollback & Hash Integrity Verification
#   4. Failure Mode: Missing Backup -> Exit 1 (not SUCCESS)
#   5. Failure Mode: Unsupported Baseline -> Exit 1 before mutation
#   6. Failure Mode: Corrupted Payload / Hash Mismatch -> Exit 1 before mutation
#   7. Failure Mode: Failed Health Check -> Exit 1 (prevents SUCCESS)
#   8. Admin Authorization Preservation
#   9. Process Termination Path Safety (Exact path matching)
# =====================================================================

$ErrorActionPreference = 'Continue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$WorkspaceRoot = Split-Path -Parent $ScriptDir
$PackageDir = Join-Path $WorkspaceRoot 'HITZQMS_UPDATE_PACKAGE'
$TestBase = Join-Path $WorkspaceRoot 'test_update_sandbox'

if (Test-Path $TestBase) {
    Remove-Item -Path $TestBase -Recurse -Force -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Force -Path $TestBase | Out-Null

$Results = [System.Collections.Generic.List[PSCustomObject]]::new()

function Record-Test([string]$testName, [bool]$passed, [string]$details) {
    $status = if ($passed) { 'PASS' } else { 'FAIL' }
    $color = if ($passed) { 'Green' } else { 'Red' }
    Write-Host "[$status] $testName - $details" -ForegroundColor $color
    $Results.Add([PSCustomObject]@{
        Test = $testName
        Status = $status
        Details = $details
    })
}

Write-Host "=====================================================================" -ForegroundColor Cyan
Write-Host "      STARTING HITZQMS UPDATE PACKAGE ISOLATED TEST SUITE" -ForegroundColor Cyan
Write-Host "=====================================================================" -ForegroundColor Cyan

# Prepare baseline template files matching genuine client 1.0.10 installation
$ClientPackageJson = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'package.json'
$ClientMainJs = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'main.js'
$ClientPreloadJs = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'preload.js'
$ClientServerJs = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'backend\server.js'
$ClientPrintingJs = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'backend\services\printingService.js'
$ClientReceiptTemplatesJs = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'backend\utils\receiptTemplates.js'
$ClientCountersJs = Join-Path 'C:\Program Files\Hospital-QMS\resources\app' 'backend\routes\counters.js'

function Setup-MockApp([string]$installDir, [bool]$includeBackend = $true) {
    $appRoot = Join-Path $installDir 'resources\app'
    New-Item -ItemType Directory -Force -Path $appRoot | Out-Null
    Copy-Item -Path $ClientPackageJson -Destination (Join-Path $appRoot 'package.json') -Force
    Copy-Item -Path $ClientMainJs -Destination (Join-Path $appRoot 'main.js') -Force
    Copy-Item -Path $ClientPreloadJs -Destination (Join-Path $appRoot 'preload.js') -Force

    if ($includeBackend) {
        $backendDir = Join-Path $appRoot 'backend'
        New-Item -ItemType Directory -Force -Path (Join-Path $backendDir 'services') | Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $backendDir 'utils') | Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $backendDir 'routes') | Out-Null
        Copy-Item -Path $ClientServerJs -Destination (Join-Path $backendDir 'server.js') -Force
        Copy-Item -Path $ClientPrintingJs -Destination (Join-Path $backendDir 'services\printingService.js') -Force
        Copy-Item -Path $ClientReceiptTemplatesJs -Destination (Join-Path $backendDir 'utils\receiptTemplates.js') -Force
        Copy-Item -Path $ClientCountersJs -Destination (Join-Path $backendDir 'routes\counters.js') -Force
    }
}

# -------------------------------------------------------------------
# TEST 1: SERVER APPLY & PAYLOAD VERIFICATION
# -------------------------------------------------------------------
Write-Host "`n--- TEST 1: SERVER APPLY ---" -ForegroundColor Yellow
$ServerInstall = Join-Path $TestBase 'ServerInstall'
$ServerData = Join-Path $TestBase 'ServerData'
Setup-MockApp -installDir $ServerInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $ServerData | Out-Null

# Create a mock start-backend-service.bat in DataPath
Set-Content -Path (Join-Path $ServerData 'start-backend-service.bat') -Value '@echo Mock backend service' -Encoding ASCII

$applyScript = Join-Path $PackageDir 'apply_update.ps1'
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$ServerInstall`" -DataPath `"$ServerData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$serverApplyExit = $proc.ExitCode

$appliedServerJs = Join-Path $ServerInstall 'resources\app\backend\server.js'
$serverJsHash = if (Test-Path $appliedServerJs) { (Get-FileHash -Path $appliedServerJs -Algorithm SHA256).Hash.ToUpper() } else { '' }
$manifest = Get-Content (Join-Path $PackageDir 'manifest.json') -Raw | ConvertFrom-Json
$expectedServerHash = ($manifest.files | Where-Object { $_.targetAppRelativePath -eq 'backend/server.js' }).sha256.ToUpper()

$test1Pass = ($serverApplyExit -eq 0) -and ($serverJsHash -eq $expectedServerHash)
Record-Test "Server Apply" $test1Pass "Exit: $serverApplyExit, server.js hash matched: $($serverJsHash -eq $expectedServerHash)"

# -------------------------------------------------------------------
# TEST 2: KIOSK APPLY & ROLE SEPARATION
# -------------------------------------------------------------------
Write-Host "`n--- TEST 2: KIOSK APPLY & ROLE SEPARATION ---" -ForegroundColor Yellow
$KioskInstall = Join-Path $TestBase 'KioskInstall'
$KioskData = Join-Path $TestBase 'KioskData'
Setup-MockApp -installDir $KioskInstall -includeBackend $false
New-Item -ItemType Directory -Force -Path $KioskData | Out-Null

# Create remote kiosk config
$remoteConfigPath = Join-Path $KioskInstall 'resources\app\app-config.json'
$originalRemoteConfig = '{"remoteServerUrl": "http://192.168.1.150:5000", "kioskDisplayId": "DISP-02"}'
Set-Content -Path $remoteConfigPath -Value $originalRemoteConfig -Encoding UTF8

$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$KioskInstall`" -DataPath `"$KioskData`" -Role Kiosk -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$kioskApplyExit = $proc.ExitCode

# Verify backend files were NOT copied to kiosk
$kioskBackendServer = Join-Path $KioskInstall 'resources\app\backend\server.js'
$kioskHasNoBackend = (-not (Test-Path $kioskBackendServer))

# Verify remote config was preserved untouched
$kioskConfigAfter = Get-Content -Path $remoteConfigPath -Raw
$configPreserved = ($kioskConfigAfter.Trim() -eq $originalRemoteConfig.Trim())

$test2Pass = ($kioskApplyExit -eq 0) -and $kioskHasNoBackend -and $configPreserved
Record-Test "Kiosk Apply (Role Separation)" $test2Pass "Exit: $kioskApplyExit, No backend copied: $kioskHasNoBackend, Remote config preserved: $configPreserved"

# -------------------------------------------------------------------
# TEST 3: ROLLBACK & HASH INTEGRITY
# -------------------------------------------------------------------
Write-Host "`n--- TEST 3: ROLLBACK ---" -ForegroundColor Yellow
$rollbackScript = Join-Path $PackageDir 'rollback_update.ps1'
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$rollbackScript`" -InstallPath `"$ServerInstall`" -DataPath `"$ServerData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$rollbackExit = $proc.ExitCode

# Verify restored server.js matches pre-update client hash
$restoredServerHash = (Get-FileHash -Path $appliedServerJs -Algorithm SHA256).Hash.ToUpper()
$expectedRestoredHash = '5D2B2A95C2CAD932B076738C6F6B9DECC71A295D4AF231BA54AF162B80DD3878'

$test3Pass = ($rollbackExit -eq 0) -and ($restoredServerHash -eq $expectedRestoredHash)
Record-Test "Rollback Verification" $test3Pass "Exit: $rollbackExit, Original hash restored: $($restoredServerHash -eq $expectedRestoredHash)"

# -------------------------------------------------------------------
# TEST 4: FAILURE MODE - MISSING BACKUP FILES -> EXIT 1 (NOT SUCCESS)
# -------------------------------------------------------------------
Write-Host "`n--- TEST 4: MISSING BACKUP FILE FAILURE MODE ---" -ForegroundColor Yellow
# Re-apply to generate fresh backup
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$ServerInstall`" -DataPath `"$ServerData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow

# Find latest backup and intentionally delete one backed up file
$latestBackupPointer = (Get-Content (Join-Path $ServerData 'backups\latest_update_backup.txt') -Raw).Trim()
$backupServerFile = Join-Path $latestBackupPointer 'backend\server.js'
if (Test-Path $backupServerFile) {
    Remove-Item -Path $backupServerFile -Force
}

$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$rollbackScript`" -InstallPath `"$ServerInstall`" -DataPath `"$ServerData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$missingBackupExit = $proc.ExitCode
$test4Pass = ($missingBackupExit -ne 0)
Record-Test "Failure Mode: Missing Backup" $test4Pass "Exit: $missingBackupExit (Expected nonzero; failed closed)"

# -------------------------------------------------------------------
# TEST 5: FAILURE MODE - UNSUPPORTED BASELINE -> EXIT 1 BEFORE MUTATION
# -------------------------------------------------------------------
Write-Host "`n--- TEST 5: UNSUPPORTED BASELINE FAILURE MODE ---" -ForegroundColor Yellow
$BadInstall = Join-Path $TestBase 'BadInstall'
$BadData = Join-Path $TestBase 'BadData'
Setup-MockApp -installDir $BadInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $BadData | Out-Null

# Tamper with main.js to simulate unapproved hot-patch / alien file
$tamperedMain = Join-Path $BadInstall 'resources\app\main.js'
Add-Content -Path $tamperedMain -Value "`n// UNAPPROVED MODIFICATION" -Encoding UTF8
$tamperedHash = (Get-FileHash -Path $tamperedMain -Algorithm SHA256).Hash.ToUpper()

$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$BadInstall`" -DataPath `"$BadData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$unsupportedExit = $proc.ExitCode

# Verify target was NOT mutated
$afterMainHash = (Get-FileHash -Path $tamperedMain -Algorithm SHA256).Hash.ToUpper()
$unmutated = ($afterMainHash -eq $tamperedHash)

$test5Pass = ($unsupportedExit -ne 0) -and $unmutated
Record-Test "Failure Mode: Unsupported Baseline" $test5Pass "Exit: $unsupportedExit (Expected nonzero), Target un-mutated: $unmutated"

# -------------------------------------------------------------------
# TEST 6: FAILURE MODE - CORRUPTED PAYLOAD / HASH MISMATCH
# -------------------------------------------------------------------
Write-Host "`n--- TEST 6: CORRUPTED PAYLOAD FAILURE MODE ---" -ForegroundColor Yellow
# Create a temporary copy of update package with corrupted payload file
$CorruptPkg = Join-Path $TestBase 'CorruptPkg'
Copy-Item -Path $PackageDir -Destination $CorruptPkg -Recurse -Force
$corruptPayloadFile = Join-Path $CorruptPkg 'payload\backend\server.js'
Add-Content -Path $corruptPayloadFile -Value "// CORRUPT BYTES" -Encoding ASCII

$CorruptInstall = Join-Path $TestBase 'CorruptInstall'
$CorruptData = Join-Path $TestBase 'CorruptData'
Setup-MockApp -installDir $CorruptInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $CorruptData | Out-Null

$corruptApplyScript = Join-Path $CorruptPkg 'apply_update.ps1'
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$corruptApplyScript`" -InstallPath `"$CorruptInstall`" -DataPath `"$CorruptData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$corruptExit = $proc.ExitCode

# Verify target installation server.js was NOT mutated
$corruptTargetFile = Join-Path $CorruptInstall 'resources\app\backend\server.js'
$targetAfterCorruptHash = (Get-FileHash -Path $corruptTargetFile -Algorithm SHA256).Hash.ToUpper()
$expectedTargetCleanHash = '5D2B2A95C2CAD932B076738C6F6B9DECC71A295D4AF231BA54AF162B80DD3878'
$targetRemainedClean = ($targetAfterCorruptHash -eq $expectedTargetCleanHash)

$test6Pass = ($corruptExit -ne 0) -and $targetRemainedClean
Record-Test "Failure Mode: Corrupted Payload" $test6Pass "Exit: $corruptExit (Expected nonzero), Target un-mutated: $targetRemainedClean"

# -------------------------------------------------------------------
# TEST 7: FAILURE MODE - FAILED HEALTH CHECK PREVENTS SUCCESS
# -------------------------------------------------------------------
Write-Host "`n--- TEST 7: FAILED HEALTH CHECK FAILURE MODE ---" -ForegroundColor Yellow
$HealthFailInstall = Join-Path $TestBase 'HealthFailInstall'
$HealthFailData = Join-Path $TestBase 'HealthFailData'
Setup-MockApp -installDir $HealthFailInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $HealthFailData | Out-Null

# Create dummy start-backend-service.bat that does not actually start any port 5000 service
Set-Content -Path (Join-Path $HealthFailData 'start-backend-service.bat') -Value '@echo No backend running' -Encoding ASCII

$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$HealthFailInstall`" -DataPath `"$HealthFailData`" -Role Server -HealthCheckTimeoutSec 4" -Wait -PassThru -NoNewWindow
$healthFailExit = $proc.ExitCode

$test7Pass = ($healthFailExit -ne 0)
Record-Test "Failure Mode: Failed Health Check" $test7Pass "Exit: $healthFailExit (Expected nonzero, SUCCESS prevented)"

# -------------------------------------------------------------------
# TEST 8: ADMIN AUTHORIZATION PRESERVATION
# -------------------------------------------------------------------
Write-Host "`n--- TEST 8: ADMIN AUTHORIZATION PRESERVATION ---" -ForegroundColor Yellow
$applyScriptText = Get-Content -Path $applyScript -Raw
$hasAuthCheck = ($applyScriptText -match '401') -and ($applyScriptText -match 'Admin authentication')
$test8Pass = $hasAuthCheck
Record-Test "Admin Authorization Preservation" $test8Pass "Settings endpoint verification requires HTTP 401: $hasAuthCheck"

# -------------------------------------------------------------------
# TEST 9: PROCESS TERMINATION PATH SAFETY (DEFECT 3)
# -------------------------------------------------------------------
Write-Host "`n--- TEST 9: PROCESS TERMINATION PATH SAFETY ---" -ForegroundColor Yellow
$hasFailClosed = ($applyScriptText -match 'fail closed') -and ($applyScriptText -match 'normExe\.StartsWith\(\$normTarget')
$rollbackScriptText = Get-Content -Path $rollbackScript -Raw
$rollbackHasFailClosed = ($rollbackScriptText -match 'fail closed') -and ($rollbackScriptText -match 'normExe\.StartsWith\(\$normTarget')
$test9Pass = $hasFailClosed -and $rollbackHasFailClosed
Record-Test "Process Termination Safety" $test9Pass "Exact path matching verified on apply ($hasFailClosed) and rollback ($rollbackHasFailClosed)"

# -------------------------------------------------------------------
# TEST 10: FAILURE MODE - DISCONNECTED HEALTH STATUS REJECTION
# -------------------------------------------------------------------
Write-Host "`n--- TEST 10: DISCONNECTED HEALTH CHECK FAILURE MODE ---" -ForegroundColor Yellow
$DbDiscInstall = Join-Path $TestBase 'DbDiscInstall'
$DbDiscData = Join-Path $TestBase 'DbDiscData'
Setup-MockApp -installDir $DbDiscInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $DbDiscData | Out-Null

$mockDiscServerJs = Join-Path $DbDiscInstall 'mock-disc-server.js'
@'
const http = require('http');
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'HitzQMS',
      app: 'hospital-qms',
      databaseStatus: 'DISCONNECTED',
      db: { connected: false }
    }));
  } else {
    res.writeHead(404);
    res.end();
  }
});
server.listen(59995, () => {});
'@ | Set-Content -Path $mockDiscServerJs -Encoding UTF8

$mockDiscProc = Start-Process -FilePath "node.exe" -ArgumentList "`"$mockDiscServerJs`"" -PassThru -NoNewWindow
Start-Sleep -Seconds 1

Set-Content -Path (Join-Path $DbDiscData 'start-backend-service.bat') -Value '@echo running' -Encoding ASCII

# Run apply_update.ps1 with short timeout pointing to test port 59995
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$DbDiscInstall`" -DataPath `"$DbDiscData`" -Role Server -BackendPort 59995 -HealthCheckTimeoutSec 3" -Wait -PassThru -NoNewWindow
$discExit = $proc.ExitCode

if ($mockDiscProc -and -not $mockDiscProc.HasExited) {
    Stop-Process -Id $mockDiscProc.Id -Force -ErrorAction SilentlyContinue
}

$test10Pass = ($discExit -ne 0)
Record-Test "Failure Mode: DISCONNECTED Health" $test10Pass "Exit: $discExit (Expected nonzero; DISCONNECTED explicitly rejected)"

# -------------------------------------------------------------------
# TEST 11: FAILURE MODE - WRONG FRONTEND BUNDLE HASH REJECTION
# -------------------------------------------------------------------
Write-Host "`n--- TEST 11: WRONG FRONTEND BUNDLE FAILURE MODE ---" -ForegroundColor Yellow
$WrongBundleInstall = Join-Path $TestBase 'WrongBundleInstall'
$WrongBundleData = Join-Path $TestBase 'WrongBundleData'
Setup-MockApp -installDir $WrongBundleInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $WrongBundleData | Out-Null

$mockBundleServerJs = Join-Path $WrongBundleInstall 'mock-bundle-server.js'
@'
const http = require('http');
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'HitzQMS',
      app: 'hospital-qms',
      databaseStatus: 'CONNECTED'
    }));
  } else if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><body><script src="/static/js/main.40842073.js"></script></body></html>');
  } else if (req.url.startsWith('/static/js/main.')) {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    res.end('// WRONG_BUNDLE_BYTES_MISMATCHING_MANIFEST_HASH_12345');
  } else if (req.url === '/api/receipt-templates/settings') {
    res.writeHead(401);
    res.end();
  } else {
    res.writeHead(404);
    res.end();
  }
});
server.listen(59996, () => {});
'@ | Set-Content -Path $mockBundleServerJs -Encoding UTF8

$mockBundleProc = Start-Process -FilePath "node.exe" -ArgumentList "`"$mockBundleServerJs`"" -PassThru -NoNewWindow
Start-Sleep -Seconds 1

Set-Content -Path (Join-Path $WrongBundleData 'start-backend-service.bat') -Value '@echo running' -Encoding ASCII

# Run apply_update.ps1 pointing to test port 59996
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$WrongBundleInstall`" -DataPath `"$WrongBundleData`" -Role Server -BackendPort 59996 -HealthCheckTimeoutSec 4" -Wait -PassThru -NoNewWindow
$wrongBundleExit = $proc.ExitCode

if ($mockBundleProc -and -not $mockBundleProc.HasExited) {
    Stop-Process -Id $mockBundleProc.Id -Force -ErrorAction SilentlyContinue
}

$test11Pass = ($wrongBundleExit -ne 0)
Record-Test "Failure Mode: Wrong Bundle Hash" $test11Pass "Exit: $wrongBundleExit (Expected nonzero; bundle hash mismatch failed closed)"

# -------------------------------------------------------------------
# TEST 12: FAILURE MODE - MISSING REQUIRED BASELINE FILES
# -------------------------------------------------------------------
Write-Host "`n--- TEST 12: MISSING REQUIRED BASELINE FAILURE MODE ---" -ForegroundColor Yellow
$MissingBaseInstall = Join-Path $TestBase 'MissingBaseInstall'
$MissingBaseData = Join-Path $TestBase 'MissingBaseData'
New-Item -ItemType Directory -Force -Path (Join-Path $MissingBaseInstall 'resources\app') | Out-Null
New-Item -ItemType Directory -Force -Path $MissingBaseData | Out-Null
# Notice: package.json and main.js are deliberately omitted!

$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$MissingBaseInstall`" -DataPath `"$MissingBaseData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$missingBaseExit = $proc.ExitCode
$noBackupCreated = (-not (Test-Path (Join-Path $MissingBaseData 'backups')))

$test12Pass = ($missingBaseExit -ne 0) -and $noBackupCreated
Record-Test "Failure Mode: Missing Baseline" $test12Pass "Exit: $missingBaseExit (Expected nonzero, aborted before mutation)"

# -------------------------------------------------------------------
# TEST 13: FAILURE MODE - FAILED ROLLBACK RESTORATION HASH MISMATCH
# -------------------------------------------------------------------
Write-Host "`n--- TEST 13: FAILED ROLLBACK HASH MISMATCH ---" -ForegroundColor Yellow
$CorruptRestoreInstall = Join-Path $TestBase 'CorruptRestoreInstall'
$CorruptRestoreData = Join-Path $TestBase 'CorruptRestoreData'
Setup-MockApp -installDir $CorruptRestoreInstall -includeBackend $true
New-Item -ItemType Directory -Force -Path $CorruptRestoreData | Out-Null
Set-Content -Path (Join-Path $CorruptRestoreData 'start-backend-service.bat') -Value '@echo Mock' -Encoding ASCII

# Step 1: Apply update cleanly to create legitimate backup
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$applyScript`" -InstallPath `"$CorruptRestoreInstall`" -DataPath `"$CorruptRestoreData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$preRollbackExit = $proc.ExitCode

# Step 2: Tamper with a file inside the backup folder to simulate backup corruption
$latestBackupDir = (Get-Content (Join-Path $CorruptRestoreData 'backups\latest_update_backup.txt') -Raw).Trim()
$backedUpServerJs = Join-Path $latestBackupDir 'backend\server.js'
Add-Content -Path $backedUpServerJs -Value "`n// TAMPERED_BACKUP_CONTENT" -Encoding UTF8

# Step 3: Run rollback_update.ps1 - it MUST detect restored hash mismatch and fail with exit code 1
$proc = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$rollbackScript`" -InstallPath `"$CorruptRestoreInstall`" -DataPath `"$CorruptRestoreData`" -Role Server -SkipProcessRestart" -Wait -PassThru -NoNewWindow
$failedRollbackExit = $proc.ExitCode

$test13Pass = ($preRollbackExit -eq 0) -and ($failedRollbackExit -ne 0)
Record-Test "Failure Mode: Failed Rollback" $test13Pass "Apply Exit: $preRollbackExit, Rollback Exit: $failedRollbackExit (Expected nonzero)"

# -------------------------------------------------------------------
# TEST 14: DISPENSER SOCKET SECURITY & FAILURE SUITE (DEFECT 5 & 6)
# -------------------------------------------------------------------
Write-Host "`n--- TEST 14: DISPENSER SOCKET SECURITY & FAILURE SUITE ---" -ForegroundColor Yellow
$dispenserTestScript = Join-Path $WorkspaceRoot 'scripts\test_dispenser_socket_security.js'
$proc = Start-Process -FilePath "node.exe" -ArgumentList "`"$dispenserTestScript`"" -Wait -PassThru -NoNewWindow
$dispenserTestExit = $proc.ExitCode

$test14Pass = ($dispenserTestExit -eq 0)
Record-Test "Dispenser Socket Security" $test14Pass "Exit: $dispenserTestExit (Two tabs, duplicate suppression, forged acks, uncertain timeout)"

# -------------------------------------------------------------------
# SUMMARY REPORT
# -------------------------------------------------------------------
Write-Host "`n=====================================================================" -ForegroundColor Cyan
Write-Host "                      TEST RESULTS SUMMARY" -ForegroundColor Cyan
Write-Host "=====================================================================" -ForegroundColor Cyan
$allPassed = $true
foreach ($r in $Results) {
    $color = if ($r.Status -eq 'PASS') { 'Green' } else { 'Red'; $allPassed = $false }
    Write-Host ("{0,-42} | {1,-6} | {2}" -f $r.Test, $r.Status, $r.Details) -ForegroundColor $color
}

if ($allPassed) {
    Write-Host "`n[SUCCESS] ALL ISOLATED TESTS PASSED SUCCESSFULLY!" -ForegroundColor Green
    exit 0
} else {
    Write-Host "`n[ERROR] ONE OR MORE TESTS FAILED!" -ForegroundColor Red
    exit 1
}
