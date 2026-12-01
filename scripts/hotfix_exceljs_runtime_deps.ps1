# Hotfix: install complete exceljs tree into runtime + refresh analyticsReportService.
# Does NOT rebuild installer. Does NOT reset credentials/databases.
$ErrorActionPreference = "Stop"
$srcRoot = "c:\Users\bader\Desktop\QMS Updated"
$dstRoot = "C:\Program Files\Hospital-QMS\resources\app"
$backendDst = Join-Path $dstRoot "backend"
$logFile = Join-Path $srcRoot "deploy_reports_analytics_excel_hotfix_result.txt"
$backupRoot = Join-Path $srcRoot ("deploy_reports_analytics_excel_hotfix_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))

function Write-Log([string[]]$Lines) {
  Set-Content -Path $logFile -Value ($Lines -join "`r`n") -Encoding UTF8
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
  if (Test-Path $exe) { Start-Process -FilePath $exe | Out-Null }
}

try {
  if (-not (Test-Path $backendDst)) { throw "Runtime backend not found: $backendDst" }
  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null

  $svcRel = "backend\services\analyticsReportService.js"
  $svcSrc = Join-Path $srcRoot $svcRel
  $svcDst = Join-Path $dstRoot $svcRel
  if (-not (Test-Path $svcSrc)) { throw "Missing $svcSrc" }
  if (Test-Path $svcDst) {
    $bak = Join-Path $backupRoot $svcRel
    New-Item -ItemType Directory -Path (Split-Path $bak -Parent) -Force | Out-Null
    Copy-Item $svcDst $bak -Force
  }
  Copy-Item $svcSrc $svcDst -Force

  # Backup package.json then ensure exceljs is listed
  $pkgDst = Join-Path $backendDst "package.json"
  $pkgSrc = Join-Path $srcRoot "backend\package.json"
  if (Test-Path $pkgDst) {
    Copy-Item $pkgDst (Join-Path $backupRoot "backend\package.json") -Force
  }
  if (Test-Path $pkgSrc) {
    Copy-Item $pkgSrc $pkgDst -Force
  }

  Push-Location $backendDst
  try {
    $npmOut = & npm.cmd install exceljs@4.4.0 --no-fund --no-audit 2>&1 | Out-String
  } finally {
    Pop-Location
  }

  $verify = & node -e "require(require('path').join(process.argv[1],'node_modules','exceljs')); console.log('EXCELJS_OK');" $backendDst 2>&1 | Out-String
  if ($verify -notmatch "EXCELJS_OK") {
    throw "exceljs verify failed: $verify"
  }

  # Smoke generate buffer using runtime service + exceljs
  $smoke = & node -e @"
const path = require('path');
const root = process.argv[1];
process.chdir(root);
const s = require('./services/analyticsReportService');
const ds = {
  summary: { ticketsIssued: 1, completedTickets: 1, waitingTickets: 0, servingTickets: 0, holdTickets: 0, skippedTickets: 0, averageWaitTime: 1, averageServiceTime: 1, efficiency: 100, validWaitSamples: 1, validServiceSamples: 1, peakHour: '1:00 PM', peakHourCount: 1 },
  totals: { ticketsIssued: 1, completedTickets: 1, waitingTickets: 0, servingTickets: 0, holdTickets: 0, skippedTickets: 0, departmentTicketsIssued: 1, departmentCompleted: 1, counterTicketsServed: 1 },
  departmentStats: [{ name: 'D', code: 'D', ticketsIssued: 1, served: 1, avgWait: 1, avgService: 1, efficiency: 100 }],
  counterStats: [{ counterNumber: 1, name: 'C', departmentName: 'D', status: 'active', operator: 'O', ticketsServed: 1, avgService: 1 }],
  hourlyDistribution: Array.from({ length: 24 }, (_, h) => ({ hour: h, count: 0, label: String(h) })),
  priorityBreakdown: [{ priority: 'Normal', count: 1, percentage: 100 }],
  ticketRows: [],
  organization: { name: 'Razi', logoUrl: '', logoPath: null },
  filters: { startDate: '2026-10-16', endDate: '2026-10-16', department: 'all', departmentName: 'All Departments', counter: 'all', counterName: 'All Counters', reportType: 'daily', timezone: 'Asia/Karachi', periodLabel: '2026-10-16' },
  meta: { generatedAt: new Date().toISOString(), timezone: 'Asia/Karachi', dateRange: { start: new Date().toISOString(), end: new Date().toISOString() }, truncated: false, ticketLimit: 5000, ticketCount: 1, reportTitle: 'Reports & Analytics' }
};
s.generateXlsxBuffer(ds).then((b) => {
  if (!b || b[0] !== 0x50) throw new Error('bad xlsx magic');
  console.log('XLSX_SMOKE_OK ' + b.length);
}).catch((e) => { console.error('XLSX_SMOKE_FAIL ' + (e && e.message)); process.exit(1); });
"@ $backendDst 2>&1 | Out-String
  if ($smoke -notmatch "XLSX_SMOKE_OK") {
    throw "xlsx smoke failed: $smoke"
  }

  Restart-HospitalQms
  $healthy = Wait-HealthReady -Attempts 50
  if (-not $healthy) { throw "Runtime unhealthy after restart" }

  Write-Log @(
    "status=SUCCESS",
    "backup=$backupRoot",
    "verify=$($verify.Trim())",
    "smoke=$($smoke.Trim())",
    "npmLogTail=$($npmOut.Substring([Math]::Max(0,$npmOut.Length-400)))",
    "installerRebuild=NO",
    "credentialsReset=NO",
    "databaseReset=NO"
  )
  exit 0
} catch {
  Write-Log @("status=FAILED", "error=$($_.Exception.Message)", "backup=$backupRoot", "installerRebuild=NO")
  exit 1
}
