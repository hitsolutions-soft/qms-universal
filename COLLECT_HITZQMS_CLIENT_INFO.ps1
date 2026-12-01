$ErrorActionPreference = 'Continue'
$outDesktop = Join-Path $env:USERPROFILE 'Desktop\HitzQMS_Client_Info.txt'
$outDownloads = Join-Path $env:USERPROFILE 'Downloads\HitzQMS_Client_Info.txt'
$global:HitzQmsInfoLines = New-Object System.Collections.Generic.List[string]
function global:HitzQmsInfoA([string]$m) {
    [void]$global:HitzQmsInfoLines.Add($m)
    Write-Host $m
}

HitzQmsInfoA '=== HitzQMS Client PC Info (no passwords) ==='
HitzQmsInfoA ('Collected: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
HitzQmsInfoA ('Computer: ' + $env:COMPUTERNAME)
HitzQmsInfoA ('User: ' + $env:USERNAME)
HitzQmsInfoA ('OS: ' + [Environment]::OSVersion.VersionString)
HitzQmsInfoA ''

HitzQmsInfoA '--- Install folders ---'
foreach ($p in @(
    'C:\Program Files\Hospital-QMS',
    'C:\Program Files\HitzQMS',
    'C:\Program Files\Hospital-QMS-Client'
)) {
    HitzQmsInfoA ($p + ' exists=' + (Test-Path -LiteralPath $p))
    if (Test-Path -LiteralPath $p) {
        Get-ChildItem -LiteralPath $p -Filter '*.exe' -File -ErrorAction SilentlyContinue |
            Select-Object -First 10 |
            ForEach-Object { HitzQmsInfoA ('  exe: ' + $_.Name) }
    }
}

HitzQmsInfoA ''
HitzQmsInfoA '--- ProgramData\HospitalQMS ---'
$pd = 'C:\ProgramData\HospitalQMS'
HitzQmsInfoA ('exists=' + (Test-Path -LiteralPath $pd))
if (Test-Path -LiteralPath $pd) {
    Get-ChildItem -LiteralPath $pd -Force -ErrorAction SilentlyContinue |
        ForEach-Object { HitzQmsInfoA ('  ' + $_.Name + '  ' + $_.Mode + '  ' + $_.Length) }

    foreach ($f in @('installation-mode.txt', 'setup-operator.txt', 'qms-runtime.json', 'credentials.json')) {
        $fp = Join-Path $pd $f
        if (-not (Test-Path -LiteralPath $fp)) {
            HitzQmsInfoA ($f + ': MISSING')
            continue
        }
        if ($f -eq 'credentials.json') {
            try {
                $j = Get-Content -LiteralPath $fp -Raw | ConvertFrom-Json
                HitzQmsInfoA ('credentials.json: host=' + $j.host + ' port=' + $j.port + ' db=' + $j.database + ' user=' + $j.user + ' hasPassword=' + [bool]$j.password)
            } catch {
                HitzQmsInfoA 'credentials.json: UNREADABLE'
            }
        } elseif ($f -eq 'qms-runtime.json') {
            try {
                $j = Get-Content -LiteralPath $fp -Raw | ConvertFrom-Json
                HitzQmsInfoA ('qms-runtime: role=' + $j.role + ' serverHost=' + $j.serverHost + ' serverPort=' + $j.serverPort + ' databasePort=' + $j.databasePort + ' serverUrl=' + $j.serverUrl + ' lanUrl=' + $j.lanUrl)
            } catch {
                HitzQmsInfoA 'qms-runtime.json: UNREADABLE'
            }
        } else {
            HitzQmsInfoA ($f + ': ' + ((Get-Content -LiteralPath $fp -Raw).Trim()))
        }
    }

    HitzQmsInfoA ('pgdata\PG_VERSION exists=' + (Test-Path -LiteralPath (Join-Path $pd 'pgdata\PG_VERSION')))
    $bak = @(Get-ChildItem (Join-Path $pd 'upgrade-backups') -Recurse -Filter 'credentials.json' -ErrorAction SilentlyContinue)
    $bak2 = @(Get-ChildItem (Join-Path $pd 'backups') -Recurse -Filter 'credentials.json' -ErrorAction SilentlyContinue)
    HitzQmsInfoA ('credentials backups found=' + ($bak.Count + $bak2.Count))
}

HitzQmsInfoA ''
HitzQmsInfoA '--- Services ---'
foreach ($n in @('HospitalQMS-PostgreSQL', 'HospitalQMS-Backend', 'HospitalQMS')) {
    $s = Get-Service -Name $n -ErrorAction SilentlyContinue
    if ($s) { HitzQmsInfoA ($n + ' Status=' + $s.Status + ' StartType=' + $s.StartType) }
    else { HitzQmsInfoA ($n + ' NOT INSTALLED') }
}

HitzQmsInfoA ''
HitzQmsInfoA '--- Listening ports (5000-5100, 5433-5445) ---'
try {
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object {
            ($_.LocalPort -ge 5000 -and $_.LocalPort -le 5100) -or
            ($_.LocalPort -ge 5433 -and $_.LocalPort -le 5445)
        } |
        Select-Object -ExpandProperty LocalPort -Unique |
        Sort-Object |
        ForEach-Object { HitzQmsInfoA ('  listen TCP ' + $_) }
} catch {
    HitzQmsInfoA '  (could not query ports)'
}

HitzQmsInfoA ''
HitzQmsInfoA '--- AppData qms-config (no secrets) ---'
foreach ($r in @(
    (Join-Path $env:APPDATA 'HitzQMS'),
    (Join-Path $env:APPDATA 'hospital-queue-management-system'),
    (Join-Path $env:APPDATA 'Hospital Queue Management System')
)) {
    $c = Join-Path $r 'qms-config.json'
    if (Test-Path -LiteralPath $c) {
        try {
            $j = Get-Content -LiteralPath $c -Raw | ConvertFrom-Json
            HitzQmsInfoA $c
            HitzQmsInfoA ('  installationMode=' + $j.installationMode + ' deviceRole=' + $j.deviceRole + ' serverHost=' + $j.serverHost + ' serverPort=' + $j.serverPort + ' serverUrl=' + $j.serverUrl)
        } catch {
            HitzQmsInfoA ($c + ' UNREADABLE')
        }
    }
}

HitzQmsInfoA ''
HitzQmsInfoA '--- Running Hospital/Hitz/postgres processes ---'
Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -match 'Hospital-QMS|HitzQMS|postgres' } |
    ForEach-Object { HitzQmsInfoA ('  ' + $_.ProcessName + ' PID=' + $_.Id) }

HitzQmsInfoA ''
HitzQmsInfoA '=== END ==='
HitzQmsInfoA 'Send this whole text back (or the Desktop/Downloads HitzQMS_Client_Info.txt file).'

$text = $global:HitzQmsInfoLines -join [Environment]::NewLine
foreach ($path in @($outDesktop, $outDownloads)) {
    try {
        Set-Content -LiteralPath $path -Value $text -Encoding UTF8
        Write-Host ('Saved: ' + $path)
    } catch {
        Write-Host ('Save failed: ' + $path + ' :: ' + $_.Exception.Message)
    }
}
exit 0
