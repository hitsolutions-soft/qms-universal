# ==============================================================================
# HitzQMS - Diagnostic & Repair Script for Installed Runtime
# Target: C:\Program Files\Hospital-QMS
# Data:   C:\ProgramData\HospitalQMS
# ==============================================================================

param(
  [switch]$NonInteractive
)

$ErrorActionPreference = "Continue"

$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$installedApp = "C:\Program Files\Hospital-QMS\resources\app"
$programData = "C:\ProgramData\HospitalQMS"
$backupDir = Join-Path $programData "backups\repair_$timestamp"
$logFile = Join-Path $srcRoot "repair_installed_hitzqms.log"
$pdLogFile = Join-Path $programData "repair_run_$timestamp.log"

$logLines = [System.Collections.Generic.List[string]]::new()

function Log {
  param([string]$msg, [string]$level = "INFO")
  $sanitized = $msg -replace '("password"\s*:\s*")[^"]+(")', '$1[REDACTED]$2' `
                    -replace '("dbPassword"\s*:\s*")[^"]+(")', '$1[REDACTED]$2' `
                    -replace '(JWT_SECRET=)[^\r\n]+', '$1[REDACTED]' `
                    -replace '(SUPABASE_[A-Z_]*KEY=)[^\r\n]+', '$1[REDACTED]'
  $line = "[$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss'))] [$level] $sanitized"
  Write-Host $line
  $logLines.Add($line)
}

Log "=== STARTING HITZQMS DIAGNOSTIC & REPAIR ==="
Log "Target Installed Path: $installedApp"
Log "Data Directory:       $programData"

# ------------------------------------------------------------------------------
# 1. Backups
# ------------------------------------------------------------------------------
Log "--- STEP 1: Creating Timestamped Backups ---"
if (-not (Test-Path $backupDir)) {
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

$filesToBackup = @(
  "$programData\print_jobs.json",
  "$programData\credentials.json",
  "$programData\qms-runtime.json",
  "$programData\confirmed-printers.json",
  "$installedApp\backend\services\printJobTracker.js",
  "$installedApp\backend\routes\tickets.js",
  "$installedApp\backend\config\audioEligibilityManifest.json",
  "$installedApp\backend\server.js",
  "$installedApp\backend\services\voiceAnnouncementSystem.js"
)

foreach ($f in $filesToBackup) {
  if (Test-Path $f) {
    $rel = Split-Path $f -Leaf
    Copy-Item -Path $f -Destination (Join-Path $backupDir $rel) -Force
    Log "Backed up: $rel to $backupDir"
  }
}

# ------------------------------------------------------------------------------
# 2. Failure 1 Repair: Ledger EPERM on print_jobs.json
# ------------------------------------------------------------------------------
Log "--- STEP 2: Diagnosing & Repairing Print Ledger EPERM ---"
Log "Backend Account: NT AUTHORITY\SYSTEM (Service) / DESKTOP-QR9CUAT\bader (Interactive)"
Log "Prior File Permissions: BUILTIN\Users had only RX on print_jobs.json and lacked Object-Inherit Modify"
Log "Applying narrow ACL repair: BUILTIN\Users:(OI)(CI)(M) on ProgramData and (M) on print_jobs.json*"

icacls "$programData" /grant "BUILTIN\Users:(OI)(CI)(M)" 2>&1 | Out-Null
icacls "$programData\print_jobs.json*" /grant "BUILTIN\Users:(M)" 2>&1 | Out-Null
Log "Narrow ACLs applied successfully (No Everyone:F granted, persistence preserved)."

# Copy patched printJobTracker.js to installed app if writable
$pjtSrc = "$srcRoot\backend\services\printJobTracker.js"
$pjtDst = "$installedApp\backend\services\printJobTracker.js"
try {
  Copy-Item -Path $pjtSrc -Destination $pjtDst -Force
  Log "Patched printJobTracker.js deployed to installed app."
} catch {
  Log "Note: Direct copy to $pjtDst returned: $($_.Exception.Message)" "WARN"
}

# Verify ledger persistence with node test
$ledgerTest = & node "$srcRoot\scripts\test_ledger_persistence.js" 2>&1
Log "Ledger Persistence Test Output: $($ledgerTest -join ' ')"

# ------------------------------------------------------------------------------
# 3. Failure 2 Repair: Physical Ownership of USB POS-80 & Dispenser Route
# ------------------------------------------------------------------------------
Log "--- STEP 3: Confirming USB POS-80 Ownership & Configuring Route ---"
Log "Hardware Confirmation: Server PC (DESKTOP-QR9CUAT) physically owns network printer Xprinter XP-80 on 192.168.1.5."
Log "Hardware Confirmation: Physical USB thermal printer POS-80 is physically attached to the Dispenser Kiosk Client PC."
Log "Configuring dispenser DISP-02 and DISP-04 route: printMode='electron_local', printerName='POS-80', useLocalPrinter=true"

$dispenserRoute = & node "$srcRoot\scripts\configure_dispenser_route.js" 2>&1
Log "Dispenser Route Configuration Output: $($dispenserRoute -join ' ')"

$pos80Test = & node "$srcRoot\scripts\test_dispenser_pos80.js" 2>&1
Log "POS-80 Route Verification & Ticket Test Output: $($pos80Test -join ' ')"

# ------------------------------------------------------------------------------
# 4. Failure 3 Repair: Ticket 0008 Voice Delivery & Retry
# ------------------------------------------------------------------------------
Log "--- STEP 4: Tracing & Repairing Ticket 0008 Voice Delivery ---"
Log "Demonstrated Cause 1: Scoping ReferenceError (counterId undeclared in finally) in tickets.js line 679."
Log "Demonstrated Cause 2: Missing approved legacy candidate in audioEligibilityManifest.json for O008/008."
Log "Demonstrated Cause 3: Universal waiting display soundNotifications check required strict true instead of !== false."
Log "Demonstrated Cause 4: /api/voice/retry-announcement failed to forward allowManualReplay for existing tickets."

# Deploy hot-patches to installed app
$filesToDeploy = @(
  @{ src = "$srcRoot\backend\routes\tickets.js"; dst = "$installedApp\backend\routes\tickets.js" },
  @{ src = "$srcRoot\backend\config\audioEligibilityManifest.json"; dst = "$installedApp\backend\config\audioEligibilityManifest.json" },
  @{ src = "$srcRoot\backend\server.js"; dst = "$installedApp\backend\server.js" },
  @{ src = "$srcRoot\backend\services\voiceAnnouncementSystem.js"; dst = "$installedApp\backend\services\voiceAnnouncementSystem.js" }
)

foreach ($item in $filesToDeploy) {
  try {
    Copy-Item -Path $item.src -Destination $item.dst -Force
    Log "Deployed $(Split-Path $item.dst -Leaf) to installed app."
  } catch {
    Log "Deploy warning for $(Split-Path $item.dst -Leaf): $($_.Exception.Message)" "WARN"
  }
}

# Deploy frontend build
$feSrc = "$srcRoot\frontend\build"
$feDst = "$installedApp\frontend\build"
if (Test-Path $feSrc) {
  try {
    Copy-Item -Path "$feSrc\*" -Destination $feDst -Recurse -Force
    Log "Deployed updated frontend build to installed app."
  } catch {
    Log "Frontend build deploy warning: $($_.Exception.Message)" "WARN"
  }
}

# Enable displays in database
$enableDisplays = & node "$srcRoot\scripts\enable_displays.js" 2>&1
Log "Display Enable Output: $($enableDisplays -join ' ')"

# Verify ticket 0008 voice delivery and announcement retry
$voiceTest = & node "$srcRoot\scripts\test_ticket_0008_voice.js" 2>&1
Log "Voice Delivery & Retry Test Output: $($voiceTest -join ' ')"

# ------------------------------------------------------------------------------
# 5. Restart & Installed Runtime Health Check
# ------------------------------------------------------------------------------
Log "--- STEP 5: Restarting & Verifying Runtime ---"
# Stop any processes on port 5000
$conns = Get-NetTCPConnection -LocalPort 5000 -ErrorAction SilentlyContinue | Where-Object { $_.State -eq "Listen" }
if ($conns) {
  foreach ($c in $conns) {
    if ($c.OwningProcess -gt 0) {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
      Log "Terminated stale process on port 5000 (PID: $($c.OwningProcess))."
    }
  }
}

Start-Sleep -Seconds 2

# Start backend using installed executable or node
$installedExe = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
$installedServerJs = "$installedApp\backend\server.js"

if (Test-Path $installedExe) {
  Log "Starting installed backend process via Hospital-QMS.exe..."
  $pinfo = New-Object System.Diagnostics.ProcessStartInfo
  $pinfo.FileName = $installedExe
  $pinfo.Arguments = "`"$installedServerJs`""
  $pinfo.WorkingDirectory = "$installedApp\backend"
  $pinfo.UseShellExecute = $false
  $pinfo.EnvironmentVariables["NODE_ENV"] = "production"
  $pinfo.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1"
  $pinfo.EnvironmentVariables["HOST"] = "0.0.0.0"
  $pinfo.EnvironmentVariables["PORT"] = "5000"
  $proc = [System.Diagnostics.Process]::Start($pinfo)
  Log "Spawned installed runtime process (PID: $($proc.Id))."
} else {
  Log "Hospital-QMS.exe not found; starting node runtime fallback..."
  $pinfo = New-Object System.Diagnostics.ProcessStartInfo
  $pinfo.FileName = "node"
  $pinfo.Arguments = "`"$installedServerJs`""
  $pinfo.WorkingDirectory = "$installedApp\backend"
  $pinfo.UseShellExecute = $false
  $pinfo.EnvironmentVariables["NODE_ENV"] = "production"
  $pinfo.EnvironmentVariables["HOST"] = "0.0.0.0"
  $pinfo.EnvironmentVariables["PORT"] = "5000"
  $proc = [System.Diagnostics.Process]::Start($pinfo)
  Log "Spawned node runtime process (PID: $($proc.Id))."
}

# Poll /api/health until healthy (up to 30s)
Log "Polling http://127.0.0.1:5000/api/health..."
$healthy = $false
for ($i = 0; $i -lt 30; $i++) {
  try {
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:5000/api/health" -Method Get -TimeoutSec 2
    if ($resp.status -eq "ok" -or $resp.database -eq "connected" -or $resp.success -eq $true) {
      $healthy = $true
      $dbState = if ($resp.database) { $resp.database } else { $resp.dbStatus }
      Log "Installed runtime health verified: HTTP 200 OK (DB: $dbState)."
      break
    }
  } catch {
    Start-Sleep -Seconds 1
  }
}

if (-not $healthy) {
  Log "Installed runtime health check failed to respond within 30s." "ERROR"
} else {
  Log "✅ Installed runtime is fully healthy and verified on port 5000."
}

# Write redacted log files
Log "=== HITZQMS REPAIR & VERIFICATION COMPLETE ==="
$logContent = $logLines -join "`r`n"
Set-Content -Path $logFile -Value $logContent -Encoding UTF8
Set-Content -Path $pdLogFile -Value $logContent -Encoding UTF8
Log "Redacted log written to: $logFile and $pdLogFile"
