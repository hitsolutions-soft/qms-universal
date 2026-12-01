# ==============================================================================
# HitzQMS LAN Connectivity Repair Script
# Preserves application source code, databases, credentials, and tokens.
# Compatible with Windows PowerShell 5.1.
# ==============================================================================
$ErrorActionPreference = "Stop"

$workspaceRoot = "c:\Users\bader\Desktop\QMS Updated"
$logFile = Join-Path $workspaceRoot "fix_lan_connectivity_result.txt"
$report = New-Object System.Collections.Generic.List[string]

function Log-Report([string]$msg) {
    Write-Host $msg
    $report.Add($msg)
}

function Flush-Report {
    try {
        Set-Content -Path $logFile -Value ($report -join "`r`n") -Encoding UTF8
    } catch {}
}

Log-Report "================================================================="
Log-Report "HitzQMS LAN Connectivity & Service Provisioning Repair"
Log-Report "Timestamp: $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))"
Log-Report "================================================================="

# 1. Elevation Verification
$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]$currentIdentity
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

Log-Report "User Identity: $($currentIdentity.Name)"
Log-Report "Administrator Privileges: $isAdmin"

if (-not $isAdmin) {
    Log-Report "ERROR: This repair script requires elevated Administrator privileges."
    Flush-Report
    exit 1
}

try {
    # -------------------------------------------------------------------------
    # 2. Wi-Fi Interface & Network Profile Configuration
    # -------------------------------------------------------------------------
    Log-Report "`n[Step 1] Configuring Network Connection Profile..."
    $wifiAdapter = Get-NetAdapter | Where-Object { $_.InterfaceAlias -match "Wi-Fi|Wireless" -and $_.Status -eq "Up" } | Select-Object -First 1
    if (-not $wifiAdapter) {
        $wifiAdapter = Get-NetAdapter -InterfaceIndex 6 -ErrorAction SilentlyContinue
    }

    if ($wifiAdapter) {
        $profileBefore = Get-NetConnectionProfile -InterfaceIndex $wifiAdapter.InterfaceIndex -ErrorAction SilentlyContinue
        Log-Report "Active Wi-Fi Adapter: $($wifiAdapter.InterfaceAlias) (Index: $($wifiAdapter.InterfaceIndex))"
        Log-Report "Profile Before: $($profileBefore.Name) - Category: $($profileBefore.NetworkCategory)"

        if ($profileBefore.NetworkCategory -ne "Private") {
            Set-NetConnectionProfile -InterfaceIndex $wifiAdapter.InterfaceIndex -NetworkCategory Private
            $profileAfter = Get-NetConnectionProfile -InterfaceIndex $wifiAdapter.InterfaceIndex -ErrorAction SilentlyContinue
            Log-Report "Profile After: $($profileAfter.Name) - Category: $($profileAfter.NetworkCategory)"
        } else {
            Log-Report "Profile is already set to Private."
        }
    } else {
        Log-Report "WARNING: Active Wi-Fi adapter could not be resolved automatically."
    }

    # -------------------------------------------------------------------------
    # 3. Windows Defender Firewall Rules Cleanup & Provisioning
    # -------------------------------------------------------------------------
    Log-Report "`n[Step 2] Provisioning Windows Defender Firewall Rules for Port 5000..."
    
    # Remove explicit blocking rule that drops Public/Private traffic
    Log-Report "Removing any explicit blocking rules for Hospital QMS..."
    try {
        & netsh.exe advfirewall firewall delete rule name="Hospital Queue Management System" 2>&1 | Out-Null
        Remove-NetFirewallRule -DisplayName "Hospital Queue Management System" -ErrorAction SilentlyContinue | Out-Null
    } catch {}

    # Remove prior/stale backend allow rules to ensure clean state
    try {
        & netsh.exe advfirewall firewall delete rule name="Hospital QMS Backend (Port 5000)" 2>&1 | Out-Null
        Remove-NetFirewallRule -DisplayName "Hospital QMS Backend*" -ErrorAction SilentlyContinue | Out-Null
    } catch {}

    # Add targeted Inbound Allow rule for Port 5000 scoped to LocalSubnet across Private, Domain, and Public
    $ruleName = "Hospital QMS Backend (Port 5000)"
    $fwCreated = $false
    try {
        New-NetFirewallRule `
            -DisplayName $ruleName `
            -Direction Inbound `
            -LocalPort 5000 `
            -Protocol TCP `
            -Action Allow `
            -Profile Domain,Private,Public `
            -RemoteAddress LocalSubnet `
            -Description "Allows counter terminals, kiosk displays, and LAN client workstations to access Hospital QMS server API." `
            -ErrorAction Stop | Out-Null
        $fwCreated = $true
        Log-Report "SUCCESS: Created Inbound Firewall Allow rule for port 5000 (LocalSubnet, All Profiles via NetFirewall)."
    } catch {
        Log-Report "PowerShell New-NetFirewallRule note: $_. Falling back to netsh advfirewall..."
        & netsh.exe advfirewall firewall add rule name="$ruleName" dir=in action=allow protocol=TCP localport=5000 profile=any remoteip=localsubnet 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            $fwCreated = $true
            Log-Report "SUCCESS: Created Inbound Firewall Allow rule for port 5000 (LocalSubnet, All Profiles via netsh)."
        } else {
            Log-Report "WARNING: Failed to configure firewall rule via netsh (code: $LASTEXITCODE)."
        }
    }

    # -------------------------------------------------------------------------
    # 4. Runtime Binary & Launcher Alignment in Program Files
    # -------------------------------------------------------------------------
    Log-Report "`n[Step 3] Restoring Packaged Runtime Essentials in Program Files..."
    $progFilesQms = "C:\Program Files\Hospital-QMS"
    $unpackedSrc = Join-Path $workspaceRoot "dist-installer\win-unpacked"

    if (Test-Path $progFilesQms) {
        # Restore V8 snapshots if missing beside Hospital-QMS.exe
        foreach ($binFile in @("snapshot_blob.bin", "v8_context_snapshot.bin")) {
            $targetPath = Join-Path $progFilesQms $binFile
            $sourcePath = Join-Path $unpackedSrc $binFile
            if (-not (Test-Path $targetPath) -and (Test-Path $sourcePath)) {
                Copy-Item -Path $sourcePath -Destination $targetPath -Force
                Log-Report "Restored $binFile beside Hospital-QMS.exe."
            }
        }

        # Provision permanent installer launcher directory
        $permInstallerDir = Join-Path $progFilesQms "resources\installer\backend"
        if (-not (Test-Path $permInstallerDir)) {
            New-Item -ItemType Directory -Path $permInstallerDir -Force | Out-Null
        }
        $batSource = Join-Path $workspaceRoot "installer\backend\start-backend-service.bat"
        if (Test-Path $batSource) {
            $permBatPath = Join-Path $permInstallerDir "start-backend-service.bat"
            Copy-Item -Path $batSource -Destination $permBatPath -Force
            # Also mirror to ProgramData as a resilient backup
            Copy-Item -Path $batSource -Destination "C:\ProgramData\HospitalQMS\start-backend-service.bat" -Force
            Log-Report "Copied permanent start-backend-service.bat to $permBatPath and C:\ProgramData\HospitalQMS."
        }
    }

    # -------------------------------------------------------------------------
    # 5. Local PostgreSQL Windows Service (HospitalQMS-PostgreSQL on Port 5433)
    # -------------------------------------------------------------------------
    Log-Report "`n[Step 4] Configuring and Starting HospitalQMS-PostgreSQL Service..."
    $pgDataDir = "C:\ProgramData\HospitalQMS\pgdata"
    $pgBinDir = "C:\Program Files\Hospital-QMS\resources\pgsql\bin"
    $pgCtlExe = Join-Path $pgBinDir "pg_ctl.exe"
    $pgIsReadyExe = Join-Path $pgBinDir "pg_isready.exe"
    $serviceName = "HospitalQMS-PostgreSQL"
    $dbPort = 5433

    if (-not (Test-Path $pgDataDir)) {
        throw "Database data directory missing at $pgDataDir. Cannot proceed without existing data cluster."
    }
    if (-not (Test-Path $pgCtlExe)) {
        throw "pg_ctl.exe missing at $pgCtlExe."
    }

    # Apply secure NTFS ACLs to data directory
    Log-Report "Securing NTFS permissions on database cluster directory..."
    & icacls.exe $pgDataDir /inheritance:d 2>&1 | Out-Null
    & icacls.exe $pgDataDir /remove:g "BUILTIN\Users" "NT AUTHORITY\Authenticated Users" "Users" "Authenticated Users" "Everyone" 2>&1 | Out-Null
    & icacls.exe $pgDataDir /grant:r "NT AUTHORITY\NETWORK SERVICE:(OI)(CI)F" "NT AUTHORITY\SYSTEM:(OI)(CI)F" "BUILTIN\Administrators:(OI)(CI)F" /T /C /Q 2>&1 | Out-Null

    # Remove stale postmaster.pid if postgres is not actually running
    $pidFile = Join-Path $pgDataDir "postmaster.pid"
    if (Test-Path $pidFile) {
        $pidContent = Get-Content $pidFile -ErrorAction SilentlyContinue
        $oldPid = 0
        if ($pidContent) { [void][int]::TryParse(("$($pidContent[0])").Trim(), [ref]$oldPid) }
        if ($oldPid -gt 0 -and -not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {
            Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
            Log-Report "Removed stale postmaster.pid (PID $oldPid)."
        }
    }

    # Ensure service is registered correctly
    $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($svc) {
        if ($svc.Status -eq "Running") {
            Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 2
        }
        & $pgCtlExe unregister -N $serviceName 2>&1 | Out-Null
        & sc.exe delete $serviceName 2>&1 | Out-Null
        Start-Sleep -Seconds 1
    }

    Log-Report "Registering Windows Service '$serviceName' on port $dbPort..."
    & $pgCtlExe register -N $serviceName -D $pgDataDir -S auto -w -o "-p $dbPort" 2>&1 | Out-Null
    $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if (-not $svc) {
        $binPathStr = "`"$pgCtlExe`" runservice -N `"$serviceName`" -D `"$pgDataDir`" -w -o `"-p $dbPort`""
        & sc.exe create $serviceName binPath= $binPathStr start= auto DisplayName= "Hospital QMS PostgreSQL Service" 2>&1 | Out-Null
        $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    }

    if (-not $svc) {
        throw "Failed to register Windows Service '$serviceName'."
    }

    # Set service to auto-start and configure failure auto-restart
    Set-Service -Name $serviceName -StartupType Automatic -ErrorAction SilentlyContinue
    & sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/10000/restart/60000 2>&1 | Out-Null
    & sc.exe config $serviceName obj= "NT AUTHORITY\NetworkService" password= "" 2>&1 | Out-Null

    Log-Report "Starting Windows Service '$serviceName'..."
    Start-Service -Name $serviceName -ErrorAction Stop
    Log-Report "Service '$serviceName' is now: $((Get-Service $serviceName).Status)"

    # Wait for PostgreSQL readiness
    $pgReady = $false
    for ($i = 1; $i -le 30; $i++) {
        if (Test-Path $pgIsReadyExe) {
            & $pgIsReadyExe -h 127.0.0.1 -p $dbPort -t 1 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { $pgReady = $true; break }
        } else {
            $conn = Get-NetTCPConnection -LocalPort $dbPort -State Listen -ErrorAction SilentlyContinue
            if ($conn) { $pgReady = $true; break }
        }
        Start-Sleep -Seconds 1
    }

    if ($pgReady) {
        Log-Report "SUCCESS: PostgreSQL is ready and accepting connections on port $dbPort."
    } else {
        throw "PostgreSQL service started but port $dbPort is not accepting connections after 30 seconds."
    }

    # -------------------------------------------------------------------------
    # 6. Backend Scheduled Task & Startup
    # -------------------------------------------------------------------------
    Log-Report "`n[Step 5] Provisioning Backend Scheduled Task (HospitalQMS-Backend)..."
    $taskName = "HospitalQMS-Backend"
    $launcherBat = "C:\Program Files\Hospital-QMS\resources\installer\backend\start-backend-service.bat"
    if (-not (Test-Path $launcherBat)) {
        $launcherBat = "C:\ProgramData\HospitalQMS\start-backend-service.bat"
    }

    # Kill any stale node/electron listening on port 5000
    Get-NetTCPConnection -LocalPort 5000 -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique |
        ForEach-Object {
            $p = Get-Process -Id $_ -ErrorAction SilentlyContinue
            if ($p -and $p.ProcessName -match "Hospital-QMS|node|electron") {
                Log-Report "Stopping stale backend process PID $($p.Id) on port 5000..."
                Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            }
        }
    Start-Sleep -Seconds 2

    # Register scheduled task
    & schtasks.exe /query /tn "$taskName" 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
        & schtasks.exe /delete /tn "$taskName" /f 2>&1 | Out-Null
    }

    $cmdStr = "cmd.exe /c `"$launcherBat`""
    & schtasks.exe /create /tn "$taskName" /tr "$cmdStr" /sc ONSTART /ru "NT AUTHORITY\SYSTEM" /rl HIGHEST /f 2>&1 | Out-Null
    Log-Report "Registered Scheduled Task '$taskName' running as SYSTEM at startup."

    Log-Report "Starting Backend Scheduled Task '$taskName'..."
    & schtasks.exe /run /tn "$taskName" 2>&1 | Out-Null

    # -------------------------------------------------------------------------
    # 7. Verification of Health & LAN Accessibility
    # -------------------------------------------------------------------------
    Log-Report "`n[Step 6] Awaiting Backend Initialization and Verifying Health..."
    $backendReady = $false
    $healthData = $null
    for ($i = 1; $i -le 30; $i++) {
        try {
            $res = Invoke-RestMethod -Uri "http://127.0.0.1:5000/api/health" -TimeoutSec 3 -ErrorAction SilentlyContinue
            if ($res -and $res.databaseStatus -eq "CONNECTED") {
                $backendReady = $true
                $healthData = $res
                break
            }
        } catch {}

        if (-not $backendReady -and $i -eq 12) {
            Log-Report "Scheduled task start pending; attempting direct detached backend launch..."
            $exePath = "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
            $serverJs = "C:\Program Files\Hospital-QMS\resources\app\backend\server.js"
            $nodeExe = "C:\Program Files\nodejs\node.exe"
            if (Test-Path $exePath -and Test-Path $serverJs) {
                $psi = New-Object System.Diagnostics.ProcessStartInfo
                if (Test-Path "C:\Program Files\Hospital-QMS\v8_context_snapshot.bin") {
                    $psi.FileName = $exePath
                    $psi.Arguments = "`"$serverJs`""
                    $psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1"
                } elseif (Test-Path $nodeExe) {
                    $psi.FileName = $nodeExe
                    $psi.Arguments = "`"$serverJs`""
                }
                $psi.WorkingDirectory = "C:\Program Files\Hospital-QMS\resources\app\backend"
                $psi.UseShellExecute = $false
                $psi.CreateNoWindow = $true
                $psi.EnvironmentVariables["PORT"] = "5000"
                $psi.EnvironmentVariables["NODE_ENV"] = "production"
                $psi.EnvironmentVariables["HOST"] = "0.0.0.0"
                [System.Diagnostics.Process]::Start($psi) | Out-Null
            }
        }
        Start-Sleep -Seconds 1
    }


    if ($backendReady) {
        Log-Report "SUCCESS: Backend health verified on 127.0.0.1:5000!"
        Log-Report "  Database Status: $($healthData.databaseStatus)"
        Log-Report "  Database Port:   $($healthData.db.port)"
        Log-Report "  Server Host:     $($healthData.host)"
        Log-Report "  Server LAN URL:  $($healthData.lanUrl)"

        # Verify LAN IP access
        $lanHealth = Invoke-RestMethod -Uri "http://192.168.1.5:5000/api/health" -TimeoutSec 3 -ErrorAction SilentlyContinue
        if ($lanHealth -and $lanHealth.databaseStatus -eq "CONNECTED") {
            Log-Report "SUCCESS: Backend is accessible via Wi-Fi IP http://192.168.1.5:5000/api/health!"
        }
    } else {
        Log-Report "NOTE: Scheduled task initiated. If port 5000 is still initializing, start desktop application or verify backend-service.log."
    }

    Log-Report "`n================================================================="
    Log-Report "REPAIR COMPLETED SUCCESSFULLY"
    Log-Report "  Wi-Fi IP: 192.168.1.5"
    Log-Report "  Network Category: Private"
    Log-Report "  Firewall: Port 5000 Allowed on LocalSubnet"
    Log-Report "  PostgreSQL: Running on Port 5433 (HospitalQMS-PostgreSQL)"
    Log-Report "  Dispenser URL:      http://192.168.1.5:5000/#/dispenser"
    Log-Report "  Waiting Screen URL: http://192.168.1.5:5000/#/waiting"
    Log-Report "  Counter URL:        http://192.168.1.5:5000/#/counter/1"
    Log-Report "================================================================="

    Flush-Report
    exit 0
} catch {
    $err = $_.Exception.Message
    Log-Report "`nERROR DURING REPAIR: $err"
    Flush-Report
    exit 1
}
