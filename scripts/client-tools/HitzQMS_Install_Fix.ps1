#Requires -Version 5.1
<#
.SYNOPSIS
  HitzQMS 2.0.2 installation diagnose-and-fix tool.

.DESCRIPTION
  Reads the latest installer report and logs, recognizes known installation errors and
  offers the matching safe fix. Each change is shown first and applied only after you
  answer Y (or with -AutoFix for the low-risk fixes only).

  Safety rules:
    - Never deletes a database, pgdata, credentials, backups or any installation folder.
    - Never prints passwords or tokens.
    - Works only on the installation named by the failed installer report (or the
      active installation); never changes another installation's files or services.
    - Every changed file is copied to <data folder>\repair-backups\<time>\ first.
#>
[CmdletBinding()]
param(
    # Only diagnose; change nothing.
    [switch]$DiagnoseOnly,
    # Apply only the low-risk fixes (start services, restart backend, re-add firewall rule,
    # re-encode credentials.json) without asking. Riskier fixes are still skipped.
    [switch]$AutoFix,
    # Test hook: read installer logs from this folder instead of the standard locations.
    [string]$LogDir = '',
    # Test hook: ProgramData root (default: the real %ProgramData%).
    [string]$ProgramDataRoot = ''
)

$ErrorActionPreference = 'Continue'
$script:Now = Get-Date -Format 'yyyyMMdd-HHmmss'
$script:PD = if ($ProgramDataRoot) { $ProgramDataRoot } else { $env:ProgramData }
$script:DefaultDir = Join-Path $script:PD 'HitzQMS'
$script:InstancesRoot = Join-Path $script:PD 'HitzQMS-Instances'
$script:PointerFile = Join-Path $script:InstancesRoot 'active-instance.txt'
$script:IdPattern = '^iso-[0-9]{8}-[0-9a-f]{6,12}$'
$script:Findings = New-Object System.Collections.Generic.List[object]
$script:Transcript = New-Object System.Collections.Generic.List[string]

function Say([string]$Text, [string]$Color = 'Gray') {
    Write-Host $Text -ForegroundColor $Color
    $script:Transcript.Add($Text)
}
function Test-IsAdmin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Read-Json([string]$Path) {
    try { return (Get-Content -LiteralPath $Path -Raw -ErrorAction Stop | ConvertFrom-Json) } catch { return $null }
}
function Add-Finding {
    param([string]$Id, [string]$Problem, [string]$Advice = '', [string]$FixText = '', [scriptblock]$Fix = $null, [ValidateSet('low', 'confirm')] [string]$Risk = 'confirm', [hashtable]$Data = @{})
    $script:Findings.Add([pscustomobject]@{ Id = $Id; Problem = $Problem; Advice = $Advice; FixText = $FixText; Fix = $Fix; Risk = $Risk; Data = $Data })
}
function Backup-File([string]$Path, [string]$DataDir) {
    $dest = Join-Path $DataDir ("repair-backups\{0}" -f $script:Now)
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item -LiteralPath $Path -Destination (Join-Path $dest (Split-Path $Path -Leaf)) -Force -ErrorAction Stop
    Say "  Backed up $(Split-Path $Path -Leaf) to $dest"
}
function Get-Service-Safe([string]$Name) { Get-Service -Name $Name -ErrorAction SilentlyContinue }
function Test-Port([int]$Port) {
    $c = New-Object Net.Sockets.TcpClient
    try { $ar = $c.BeginConnect('127.0.0.1', $Port, $null, $null); $ok = $ar.AsyncWaitHandle.WaitOne(1500) -and $c.Connected; return $ok } catch { return $false } finally { $c.Close() }
}
function Get-Health([int]$Port) {
    try { return Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 8 -UseBasicParsing } catch { return $null }
}

# ---------------------------------------------------------------------------
# 1. Find the latest installer report and log
# ---------------------------------------------------------------------------
function Find-LatestReport {
    $dirs = @()
    if ($LogDir) { $dirs += $LogDir } else {
        $dirs += (Join-Path $script:InstancesRoot 'InstallerLogs')
        if ($env:APPDATA) { $dirs += (Join-Path $env:APPDATA 'HitzQMS-Instances\InstallerLogs') }
        if (Test-Path -LiteralPath $script:InstancesRoot) {
            Get-ChildItem -LiteralPath $script:InstancesRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object { $dirs += (Join-Path $_.FullName 'InstallerLogs') }
        }
        $dirs += (Join-Path $script:DefaultDir 'InstallerLogs')
        if ($env:TEMP) { $dirs += (Join-Path $env:TEMP 'HitzQMS-InstallerLogs') }
        $dirs += (Join-Path $env:SystemRoot 'Temp\HitzQMS-InstallerLogs')
    }
    $reports = foreach ($d in ($dirs | Select-Object -Unique)) {
        if ($d -and (Test-Path -LiteralPath $d)) {
            Get-ChildItem -LiteralPath $d -Filter 'install-report-*.json' -Recurse -Depth 2 -ErrorAction SilentlyContinue
        }
    }
    return ($reports | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
}

# ---------------------------------------------------------------------------
# 2. Work out which installation the problem belongs to
# ---------------------------------------------------------------------------
function Resolve-Target($Report) {
    $t = [ordered]@{ InstanceId = 'default'; DataDir = $script:DefaultDir; PgService = 'HitzQMS-PostgreSQL'; BackendTask = 'HitzQMS-Backend'; FirewallPrefix = 'HitzQMS Backend'; Source = 'default installation' }
    $id = $null
    if ($Report -and $Report.instanceId -and [string]$Report.instanceId -ne 'default') { $id = [string]$Report.instanceId; $t.Source = 'installer report' }
    elseif (-not $Report -and (Test-Path -LiteralPath $script:PointerFile)) {
        $p = (Get-Content -LiteralPath $script:PointerFile -Raw -ErrorAction SilentlyContinue)
        if ($p) { $p = $p.Trim() }
        if ($p -cmatch $script:IdPattern) { $id = $p; $t.Source = 'active-instance pointer' }
    }
    if ($id) {
        if ($id -cnotmatch $script:IdPattern) { $t.InstanceId = 'INVALID'; return [pscustomobject]$t }
        $t.InstanceId = $id
        $t.DataDir = Join-Path $script:InstancesRoot $id
        $t.PgService = "HitzQMS-PostgreSQL-$id"
        $t.BackendTask = "HitzQMS-Backend-$id"
        $t.FirewallPrefix = "HitzQMS-Isolated $id Backend"
    }
    return [pscustomobject]$t
}

# ---------------------------------------------------------------------------
# 3. Known installer failures (exit code + message) -> explanation / fix
# ---------------------------------------------------------------------------
function Check-Report($Report, $Target, [string]$LogText) {
    if (-not $Report) { Say 'No installer report found. Checking the installed system instead.' 'Yellow'; return }
    $code = [int]$Report.exitCode
    $detail = [string]$Report.detail
    if ($Report.ok -eq $true) { Say "Last installation SUCCEEDED ($($Report.timestamp)). Checking the running system." 'Green'; return }
    Say ("Last installation FAILED: exit {0} at '{1}'" -f $code, $Report.failedStage) 'Red'
    if ($detail) { Say "  Detail: $detail" }

    switch ($code) {
        11 {
            $free = [math]::Round((Get-PSDrive C).Free / 1MB)
            if ($free -ge 3072) { Add-Finding 'E11-DISK-OK' "The installer stopped for lack of disk space, but C: now has $free MB free." 'Just run the installer again.'; break }
            Add-Finding 'E11-DISK' "Not enough free disk space on C: (now $free MB free)." `
                'Free at least 3 GB on C: (Disk Cleanup, empty Recycle Bin, move large files), then run the installer again. This tool deletes nothing.' `
                'Open Windows Disk Cleanup for drive C:' { Start-Process cleanmgr.exe '/d C' } 'confirm'
        }
        12 {
            if ($detail -match 'pgdata already exists') {
                Add-Finding 'E12-EXISTING' 'You chose "Fresh Main Server" on a PC that already has a HitzQMS database.' `
                    'Run the installer again and choose "Upgrade Existing Installation" (keeps the data) or "Fresh Isolated Environment" (new separate database). Your data was not changed.'
            } elseif ($detail -match 'Could not restrict permissions|icacls') {
                Add-Finding 'E12-ACL' 'Windows refused to set folder permissions for the new isolated environment.' `
                    'Run the installer with "Run as administrator". If antivirus/ransomware protection (Controlled Folder Access) is on, allow the installer and try again.'
            } else {
                Add-Finding 'E12-PREP' 'Preparing the new installation failed.' `
                    'Run the installer again as administrator. A new isolated installation always uses a new folder, so a half-finished attempt does not block the next one.'
            }
        }
        13 {
            Add-Finding 'E13-BACKUP' 'The safety backup before upgrade failed, so the upgrade was stopped (data untouched).' `
                'Make sure the existing PostgreSQL service is running and C: has free space, then run the upgrade again. The check below can start the service for you.'
        }
        { $_ -in 15, 16, 17 } {
            if ($LogText -match 'UTF-16') {
                Say '  Log shows: credentials.json was written as UTF-16 (a fix is offered below if the file is still UTF-16).' 'Yellow'
            }
            if ($LogText -match '1072|marked for deletion') {
                Add-Finding 'E15-SVCDEL' 'Windows still has the old PostgreSQL service "marked for deletion".' 'Restart Windows, then run the installer again. Nothing else is needed.'
            }
            if ($LogText -match 'No free (TCP )?port|port range') {
                Add-Finding 'E15-PORT' 'No free database port was found in the installer port range.' 'Close other database software using ports 5435-5499 (or restart Windows), then run the installer again.'
            }
            if ($LogText -match 'initdb.exe failed') {
                Add-Finding 'E15-INITDB' 'Creating the database cluster failed (initdb).' 'Usually antivirus blocking postgres.exe/initdb.exe. Allow the HitzQMS folder in antivirus, then run the installer again.'
            }
            if ($LogText -match 'Migration .* failed') {
                Add-Finding 'E15-MIGRATION' 'A database migration failed.' 'Not repairable automatically. Send the diagnostic report (saved by this tool) to support.'
            }
            if ($code -eq 17 -or $LogText -match 'service missing') {
                Add-Finding 'E17-SERVICE' "PostgreSQL service '$($Target.PgService)' was not registered." 'Run the installer "Repair" option as administrator. The checks below show the service state.'
            }
        }
        21 {
            Add-Finding 'E21-BACKEND' 'The backend did not start or did not pass its health check.' 'The checks below restart the backend and test the health page and port.'
        }
        { $_ -in 22, 32 } {
            Add-Finding 'E22-LOCALDEVICE' 'The local Dispenser/Workstation settings could not be written.' 'The server itself is installed. Run the installer again and choose the same option, or "Repair".'
        }
        23 {
            Add-Finding 'E23-POINTER' 'The new isolated environment was installed but could not be made active.' 'See the active-instance check below.'
        }
        30 {
            Add-Finding 'E30-ARGS' 'The installer received an invalid option combination.' 'Run the installer again and pick one option from the list. Nothing was changed.'
        }
        33 {
            Add-Finding 'E33-DOWNGRADE' 'The existing database is newer than this installer (downgrade blocked).' 'Use the same or a newer HitzQMS installer. Data was not modified.'
        }
        default {
            Add-Finding 'E-UNKNOWN' "Unrecognized installer exit code $code." 'Send the diagnostic report saved by this tool to support.'
        }
    }
}

# ---------------------------------------------------------------------------
# 4. System checks for the target installation
# ---------------------------------------------------------------------------
function Check-Pointer {
    if (-not (Test-Path -LiteralPath $script:PointerFile)) { return }
    $raw = (Get-Content -LiteralPath $script:PointerFile -Raw -ErrorAction SilentlyContinue)
    $val = if ($raw) { $raw.Trim() } else { '' }
    if ($val -ceq 'default') { return }
    $valid = $val -cmatch $script:IdPattern
    $dir = if ($valid) { Join-Path $script:InstancesRoot $val } else { $null }
    $complete = $valid -and (Test-Path -LiteralPath (Join-Path $dir 'pgdata\PG_VERSION')) -and (Test-Path -LiteralPath (Join-Path $dir 'credentials.json'))
    if ($complete) { Say "Active installation: isolated environment $val" 'Green'; return }
    $candidates = @(Get-ChildItem -LiteralPath $script:InstancesRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -cmatch $script:IdPattern -and (Test-Path -LiteralPath (Join-Path $_.FullName 'pgdata\PG_VERSION')) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'credentials.json')) } |
        Sort-Object LastWriteTime -Descending)
    $why = if (-not $valid) { "contains an invalid value" } else { "points to $val, which is not a complete installation" }
    if ($candidates.Count -gt 0) {
        $best = $candidates[0].Name
        Add-Finding 'PTR-REPOINT' "The active-installation pointer $why, so the app refuses to start (it fails closed)." `
            "Point it to the most recent complete isolated installation: $best." `
            "Set active installation to $best (old pointer backed up)" {
                param($d)
                Backup-File $script:PointerFile $script:InstancesRoot
                [IO.File]::WriteAllText($script:PointerFile, $d.best, (New-Object Text.UTF8Encoding $false))
                Say "  Active installation set to $($d.best)" 'Green'
            } 'confirm' @{ best = $best }
    } else {
        Add-Finding 'PTR-DEFAULT' "The active-installation pointer $why, and no complete isolated installation exists." `
            'Switch the app back to the default installation (C:\ProgramData\HitzQMS). The pointer file is renamed, not deleted.' `
            'Rename active-instance.txt so the default installation is used' {
                Rename-Item -LiteralPath $script:PointerFile -NewName ("active-instance.txt.disabled-{0}" -f $script:Now)
                Say '  Pointer disabled; the default installation will be used.' 'Green'
            } 'confirm'
    }
}

function Check-Target($Target) {
    if ($Target.InstanceId -eq 'INVALID') { Say 'The installer report names an invalid installation id; nothing will be changed.' 'Red'; return }
    Say ''
    Say ("Checking installation: {0}  ({1})" -f $Target.InstanceId, $Target.DataDir) 'Cyan'
    if (-not (Test-Path -LiteralPath $Target.DataDir)) { Say '  Data folder does not exist (installation did not get that far).' 'Yellow'; return }

    # credentials.json
    $creds = Join-Path $Target.DataDir 'credentials.json'
    $dbPort = $null
    if (Test-Path -LiteralPath $creds) {
        $bytes = [IO.File]::ReadAllBytes($creds)
        $isUtf16 = ($bytes.Length -ge 2 -and (($bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) -or ($bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF))) -or ($bytes.Length -ge 4 -and $bytes[1] -eq 0 -and $bytes[3] -eq 0)
        if ($isUtf16) {
            Add-Finding 'CRED-UTF16' 'credentials.json is UTF-16 encoded; the backend reports "No PostgreSQL credentials found".' '' `
                'Re-encode credentials.json as UTF-8 (content and password unchanged, backup kept)' {
                    param($d)
                    $text = [IO.File]::ReadAllText($d.creds)
                    $null = $text | ConvertFrom-Json -ErrorAction Stop
                    Backup-File $d.creds $d.dir
                    [IO.File]::WriteAllText($d.creds, $text, (New-Object Text.UTF8Encoding $false))
                    Say '  credentials.json re-encoded as UTF-8.' 'Green'
                } 'low' @{ creds = $creds; dir = $Target.DataDir }
        }
        $c = Read-Json $creds
        if ($c) { $dbPort = [int]$c.port; if (-not $isUtf16) { Say "  credentials.json OK (database port $dbPort, password hidden)" 'Green' } }
        elseif (-not $isUtf16) { Add-Finding 'CRED-BAD' 'credentials.json cannot be read as JSON.' 'Restore it from the installer backups (upgrade-backups) or run the installer "Repair". Not changed automatically.' }
    } else {
        Add-Finding 'CRED-MISSING' 'credentials.json is missing.' 'Run the installer "Repair" option. This tool never creates a new database password.'
    }

    # PostgreSQL service
    $svc = Get-Service-Safe $Target.PgService
    if (-not $svc) {
        if (Test-Path -LiteralPath (Join-Path $Target.DataDir 'pgdata\PG_VERSION')) {
            Add-Finding 'PG-NOSERVICE' "Database files exist but service '$($Target.PgService)' is not registered." 'Run the installer "Repair" (or the optional re-register fix shown for the default installation).'
        }
    } else {
        $wmi = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $Target.PgService) -ErrorAction SilentlyContinue
        if ($wmi -and $wmi.StartMode -ne 'Auto') {
            $n = $Target.PgService
            Add-Finding 'PG-MANUAL' "Service '$n' is not set to start automatically." '' "Set '$n' to Automatic" { param($d) Set-Service -Name $d.n -StartupType Automatic; Say "  $($d.n) set to Automatic." 'Green' } 'low' @{ n = $n }
        }
        if ($svc.Status -ne 'Running') {
            $n = $Target.PgService
            Add-Finding 'PG-STOPPED' "Service '$n' is $($svc.Status)." '' "Start '$n'" {
                param($d)
                Start-Service -Name $d.n -ErrorAction Stop
                (Get-Service $d.n).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
                Say "  $($d.n) is running." 'Green'
            } 'low' @{ n = $n }
        } else {
            Say "  PostgreSQL service $($Target.PgService) running" 'Green'
            if ($dbPort -and -not (Test-Port $dbPort)) { Add-Finding 'PG-PORT' "PostgreSQL service runs but port $dbPort does not answer." 'Restart Windows; if it persists, send the diagnostic report to support.' }
        }
    }

    # Backend task + health
    $rt = Read-Json (Join-Path $Target.DataDir 'qms-runtime.json')
    $httpPort = if ($rt -and $rt.serverPort) { [int]$rt.serverPort } else { $null }
    $task = Get-ScheduledTask -TaskName $Target.BackendTask -ErrorAction SilentlyContinue
    if (-not $task) {
        if ($httpPort) { Add-Finding 'BE-NOTASK' "Backend task '$($Target.BackendTask)' is not registered." 'Run the installer "Repair" option as administrator.' }
    } elseif ($httpPort) {
        $h = Get-Health $httpPort
        $expected = $Target.InstanceId
        if (-not $h) {
            $tn = $Target.BackendTask
            Add-Finding 'BE-DOWN' "Backend on port $httpPort does not answer /api/health." '' "Restart backend task '$tn' and re-check" {
                param($d)
                Stop-ScheduledTask -TaskName $d.tn -ErrorAction SilentlyContinue
                Start-Sleep -Seconds 3
                Start-ScheduledTask -TaskName $d.tn
                $ok = $false
                for ($i = 0; $i -lt 30 -and -not $ok; $i++) { Start-Sleep -Seconds 3; $ok = [bool](Get-Health $d.port) }
                if ($ok) { Say "  Backend answers on port $($d.port)." 'Green' } else { Say "  Backend still not answering; send the diagnostic report to support." 'Red' }
            } 'low' @{ tn = $tn; port = $httpPort }
        } elseif ($h.installationId -and [string]$h.installationId -ne $expected) {
            Add-Finding 'BE-WRONG' "Port $httpPort is answered by a DIFFERENT installation ($($h.installationId)), not $expected." 'Two installations are set to the same HTTP port. Run the installer "Repair" for this installation; do not use the app until fixed.'
        } else {
            Say "  Backend healthy on port $httpPort (installation $($h.installationId), database: $($h.database))" 'Green'
        }
    }

    # Firewall + network profile for LAN counters/displays
    if ($httpPort) {
        $ruleName = "$($Target.FirewallPrefix) (Port $httpPort)"
        $rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
        if (-not $rule -or ($rule | Where-Object { $_.Enabled -ne 'True' })) {
            Add-Finding 'FW-MISSING' "Firewall rule '$ruleName' is missing or disabled; counters and displays cannot connect over LAN." '' "Create/enable firewall rule '$ruleName' (TCP $httpPort, Private/Domain networks)" {
                param($d)
                $ruleName = $d.rule
                Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
                New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -LocalPort $d.port -Protocol TCP -Action Allow -Profile Domain, Private -Description 'Allows counter terminals, kiosk displays, and LAN client workstations to access the HitzQMS server.' | Out-Null
                Say "  Firewall rule '$ruleName' created." 'Green'
            } 'low' @{ rule = $ruleName; port = $httpPort }
        } else { Say "  Firewall rule present for port $httpPort" 'Green' }

        $public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' -and $_.IPv4Connectivity -ne 'Disconnected' })
        foreach ($p in $public) {
            $alias = $p.InterfaceAlias
            Add-Finding 'NET-PUBLIC' "Network '$($p.Name)' ($alias) is set to Public; the HitzQMS firewall rule only allows Private/Domain networks, so LAN devices are blocked." `
                'Only do this on your own office/hospital network, not on public Wi-Fi.' "Set network '$alias' to Private" {
                    param($d)
                    Set-NetConnectionProfile -InterfaceAlias $d.alias -NetworkCategory Private
                    Say "  $($d.alias) set to Private." 'Green'
                } 'confirm' @{ alias = $alias }
        }
        $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Select-Object -ExpandProperty IPAddress)
        if ($ips.Count) { Say ("  Counters/displays should open: " + (($ips | ForEach-Object { "http://$($_):$httpPort" }) -join '  ')) 'Cyan' }
    }
}

# Default installation preserved but its service unregistered by the old uninstaller.
function Check-DefaultPreserved($Target) {
    if ($Target.InstanceId -eq 'default') { return }
    $pgdata = Join-Path $script:DefaultDir 'pgdata'
    if (-not (Test-Path -LiteralPath (Join-Path $pgdata 'PG_VERSION'))) { return }
    Say ''
    Say "Previous (default) installation: data present in $pgdata (kept, not modified)" 'Cyan'
    if (Get-Service-Safe 'HitzQMS-PostgreSQL') { Say '  Its PostgreSQL service is still registered.' 'Green'; return }
    $pgCtl = $null
    foreach ($base in @("$env:ProgramFiles\HitzQMS", "$env:ProgramFiles\Hospital-QMS", "${env:ProgramFiles(x86)}\HitzQMS", (Split-Path -Parent $PSScriptRoot))) {
        $cand = Join-Path $base 'resources\pgsql\bin\pg_ctl.exe'
        if ($base -and (Test-Path -LiteralPath $cand)) { $pgCtl = $cand; break }
    }
    $advice = 'Installing a new HitzQMS version unregisters the old database service (data is kept). Only re-register it if you still need to open the OLD installation.'
    if ($pgCtl) {
        Add-Finding 'OLD-SERVICE' "The previous installation's service 'HitzQMS-PostgreSQL' is not registered." $advice `
            "Re-register 'HitzQMS-PostgreSQL' for $pgdata (Manual start; data unchanged)" {
                param($d)
                & $d.pgCtl register -N 'HitzQMS-PostgreSQL' -D $d.pgdata -S demand -w 2>&1 | ForEach-Object { Say "  $_" }
                if (Get-Service-Safe 'HitzQMS-PostgreSQL') { Say "  Registered (Manual). Start it from services.msc when needed." 'Green' } else { Say '  Registration failed; nothing else was changed.' 'Red' }
            } 'confirm' @{ pgCtl = $pgCtl; pgdata = $pgdata }
    } else {
        Add-Finding 'OLD-SERVICE' "The previous installation's service 'HitzQMS-PostgreSQL' is not registered." "$advice (pg_ctl.exe not found, so no automatic fix offered.)"
    }
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
Say '=================================================================' 'Cyan'
Say ' HitzQMS Installation Fix  (diagnose first, change only with your OK)' 'Cyan'
Say '=================================================================' 'Cyan'
if (-not $DiagnoseOnly -and -not $ProgramDataRoot -and -not (Test-IsAdmin)) { Say 'Not running as administrator: switching to diagnose-only.' 'Yellow'; $DiagnoseOnly = $true }

$reportFile = Find-LatestReport
$report = $null; $logText = ''
if ($reportFile) {
    Say "Installer report: $($reportFile.FullName)"
    $report = Read-Json $reportFile.FullName
    $logPath = if ($report -and $report.logFile -and (Test-Path -LiteralPath ([string]$report.logFile))) { [string]$report.logFile } else { $null }
    $logFiles = @(Get-ChildItem -LiteralPath $reportFile.DirectoryName -Filter '*.log' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -ge $reportFile.LastWriteTime.AddHours(-2) })
    if ($logPath) { $logFiles += Get-Item -LiteralPath $logPath }
    $logText = ($logFiles | Select-Object -Unique | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue }) -join "`n"
}
$target = Resolve-Target $report
if (-not $logText) {
    $pgLog = Join-Path $target.DataDir 'pg-install.log'
    if (Test-Path -LiteralPath $pgLog) { $logText = Get-Content -LiteralPath $pgLog -Raw -ErrorAction SilentlyContinue }
}

Check-Report $report $target $logText
Check-Pointer
Check-Target $target
Check-DefaultPreserved $target

Say ''
if ($script:Findings.Count -eq 0) {
    Say 'No known problems found.' 'Green'
} else {
    Say ("Found {0} item(s):" -f $script:Findings.Count) 'Yellow'
    $i = 0
    foreach ($f in $script:Findings) {
        $i++
        Say ''
        Say ("[{0}] {1}" -f $i, $f.Problem) 'Yellow'
        if ($f.Advice) { Say "    What to do: $($f.Advice)" }
        if (-not $f.Fix) { continue }
        Say "    Available fix: $($f.FixText)" 'White'
        if ($DiagnoseOnly) { Say '    (diagnose-only: not applied)'; continue }
        $apply = $false
        if ($AutoFix -and $f.Risk -eq 'low') { $apply = $true }
        elseif ($AutoFix) { Say '    (AutoFix skips this one: needs your confirmation; run without -AutoFix)'; continue }
        else { $apply = ((Read-Host '    Apply this fix? [Y/N]') -match '^[Yy]') }
        if ($apply) {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Stop'
            try { & $f.Fix $f.Data; $script:Transcript.Add("APPLIED $($f.Id)") } catch { Say "    Fix NOT applied: $($_.Exception.Message)" 'Red'; $script:Transcript.Add("FAILED $($f.Id)") } finally { $ErrorActionPreference = $prevEap }
        } else { Say '    Skipped.' }
    }
}

# Diagnostic report (no secrets) for support
try {
    $outDir = if ($ProgramDataRoot) { Join-Path $ProgramDataRoot 'HitzQMS-Fix-Reports' } else { Join-Path ([Environment]::GetFolderPath('Desktop')) 'HitzQMS-Fix-Reports' }
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $out = Join-Path $outDir ("install-fix-{0}.txt" -f $script:Now)
    $script:Transcript | Set-Content -LiteralPath $out -Encoding UTF8
    if ($reportFile) { Copy-Item -LiteralPath $reportFile.FullName -Destination $outDir -Force }
    Say ''
    Say "Report saved: $out" 'Cyan'
} catch {}
if ($script:Findings | Where-Object { $_.Fix -and $_.Id -match '^(CRED|PG|BE|PTR)' }) { Say 'After applying fixes, start HitzQMS again. If the installer failed, run it again (choose the same option, or Repair).' 'Cyan' }
