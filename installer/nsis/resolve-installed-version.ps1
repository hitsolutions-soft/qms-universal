# ==============================================================================
# HitzQMS — Resolve authoritative installed version for NSIS downgrade guard
#
# stdout (single line):
#   SCHEMA_INCOMPATIBLE|<dbHighestNumber>|<dbHighestFilename>|<maxSupportedNumber>|<source>
#   GENUINE|<version>|<source>|<installPath>
#   NONE
#   STALE_CLEARED|<previousVersion>|<backupPath>
#   STALE_DETECTED|<previousVersion>|<backupPath>
#   ERROR|<message>
#
# Genuine = uninstall registry (HKLM/HKCU, 32/64) for this product whose
# InstallLocation / UninstallString directory contains Hospital-QMS.exe.
# qms-runtime.json "version" alone NEVER blocks install, EXCEPT when an actual
# local PostgreSQL database (live schema_migrations or pgdata-backed schema marker)
# has applied migrations newer than this installer's -MaxSupportedMigration.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$InstallerVersion = "",
    [string]$AppId = "com.hitzqms.universal",
    [string]$UninstallAppKey = "",
    [string]$RuntimePath = "C:\ProgramData\HitzQMS\qms-runtime.json",
    [string]$BackupDir = "",
    [switch]$ClearStaleRuntimeVersion,
    [int]$MaxSupportedMigration = 0,
    [string]$PgBinDir = "",
    [string]$ProgramDataDir = "",
    [string]$CredentialsPath = ""
)

$ErrorActionPreference = "Continue"
$ProductNameHints = @("HitzQMS")
$ExeNames = @("Hospital-QMS.exe", "HitzQMS.exe")

function Write-Result([string]$line) { Write-Output $line }

function Get-ExeVersion([string]$exePath) {
    try {
        if (-not (Test-Path -LiteralPath $exePath)) { return $null }
        $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exePath)
        $pv = [string]$vi.ProductVersion
        if (-not $pv) { $pv = [string]$vi.FileVersion }
        if (-not $pv) { return $null }
        $parts = $pv.Trim().Split('.')
        while ($parts.Length -gt 3 -and $parts[-1] -eq '0') {
            $parts = $parts[0..($parts.Length - 2)]
        }
        return ($parts -join '.')
    } catch { return $null }
}

function Find-ExeInDir([string]$dir) {
    if (-not $dir) { return $null }
    $dir = $dir.Trim().TrimEnd('\')
    if (-not (Test-Path -LiteralPath $dir)) { return $null }
    foreach ($name in $ExeNames) {
        $candidate = Join-Path $dir $name
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    return $null
}

function Get-UninstallViews {
    @(
        @{ Hive = "HKLM"; Path = "Software\Microsoft\Windows\CurrentVersion\Uninstall"; View = [Microsoft.Win32.RegistryView]::Registry64 },
        @{ Hive = "HKLM"; Path = "Software\Microsoft\Windows\CurrentVersion\Uninstall"; View = [Microsoft.Win32.RegistryView]::Registry32 },
        @{ Hive = "HKCU"; Path = "Software\Microsoft\Windows\CurrentVersion\Uninstall"; View = [Microsoft.Win32.RegistryView]::Registry64 },
        @{ Hive = "HKCU"; Path = "Software\Microsoft\Windows\CurrentVersion\Uninstall"; View = [Microsoft.Win32.RegistryView]::Registry32 }
    )
}

function Test-ProductMatch($displayName, $keyName, $publisher) {
    if ($AppId -and $keyName -and ($keyName -ieq $AppId -or $keyName -like "*$AppId*")) { return $true }
    if ($UninstallAppKey -and $keyName -and ($keyName -ieq $UninstallAppKey)) { return $true }
    foreach ($h in $ProductNameHints) {
        if ($displayName -and $displayName -ieq $h) { return $true }
    }
    return $false
}

function Get-RegistryGenuineInstalls {
    $found = @()
    foreach ($viewInfo in Get-UninstallViews) {
        try {
            $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
                $(if ($viewInfo.Hive -eq "HKLM") { [Microsoft.Win32.RegistryHive]::LocalMachine } else { [Microsoft.Win32.RegistryHive]::CurrentUser }),
                $viewInfo.View
            )
            $uninstall = $base.OpenSubKey($viewInfo.Path)
            if (-not $uninstall) { continue }
            foreach ($subName in $uninstall.GetSubKeyNames()) {
                $sub = $null
                try {
                    $sub = $uninstall.OpenSubKey($subName)
                    if (-not $sub) { continue }
                    $dn = [string]$sub.GetValue("DisplayName")
                    $dv = [string]$sub.GetValue("DisplayVersion")
                    $loc = [string]$sub.GetValue("InstallLocation")
                    $un = [string]$sub.GetValue("UninstallString")
                    $pub = [string]$sub.GetValue("Publisher")
                    if (-not (Test-ProductMatch $dn $subName $pub)) { continue }

                    $exe = $null
                    if ($loc) { $exe = Find-ExeInDir $loc }
                    if (-not $exe -and $un) {
                        $unPath = $un.Trim().Trim('"')
                        if ($unPath -match '^(.*?\.exe)') { $unPath = $Matches[1] }
                        $unDir = Split-Path -Parent $unPath -ErrorAction SilentlyContinue
                        if ($unDir) { $exe = Find-ExeInDir $unDir }
                    }
                    if (-not $exe) { continue }

                    $fileVer = Get-ExeVersion $exe
                    $version = $null
                    if ($dv) { $version = $dv.Trim() }
                    if (-not $version -and $fileVer) { $version = $fileVer }
                    if (-not $version) { continue }

                    $found += [PSCustomObject]@{
                        Version = $version
                        Source = ("registry:{0}\{1}\{2}" -f $viewInfo.Hive, $(if ($viewInfo.View -eq [Microsoft.Win32.RegistryView]::Registry32) { "32" } else { "64" }), $subName)
                        InstallPath = (Split-Path -Parent $exe)
                        ExePath = $exe
                    }
                } finally {
                    if ($sub) { $sub.Close() }
                }
            }
            $uninstall.Close()
            $base.Close()
        } catch {}
    }
    return $found
}

function Backup-AndClearRuntimeVersion([string]$path, [string]$backupRoot) {
    if (-not (Test-Path -LiteralPath $path)) {
        return @{ cleared = $false; previous = $null; backup = $null }
    }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        $obj = $raw | ConvertFrom-Json
        $prev = $null
        if ($null -ne $obj.version) { $prev = [string]$obj.version }
        if (-not $prev -or -not $prev.Trim()) {
            return @{ cleared = $false; previous = $null; backup = $null }
        }

        if (-not $backupRoot) {
            $backupRoot = Join-Path (Split-Path -Parent $path) "version-check-backups"
        }
        if (-not (Test-Path -LiteralPath $backupRoot)) {
            New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
        }
        $stamp = (Get-Date).ToString("yyyyMMdd_HHmmss")
        $backupPath = Join-Path $backupRoot ("qms-runtime.version-stale_{0}_{1}.json" -f $prev.Trim(), $stamp)
        $snapshot = [ordered]@{
            backedUpAt = (Get-Date).ToString("o")
            reason = "stale_version_without_genuine_install"
            previousVersion = $prev.Trim()
            runtimePath = $path
            runtimeSnapshot = $obj
        }
        $utf8NoBom = New-Object System.Text.UTF8Encoding $false
        [System.IO.File]::WriteAllText($backupPath, ($snapshot | ConvertTo-Json -Depth 8), $utf8NoBom)

        if ($ClearStaleRuntimeVersion) {
            if ($obj.PSObject.Properties.Name -contains "version") {
                $obj.PSObject.Properties.Remove("version")
            }
            $obj | Add-Member -NotePropertyName updatedAt -NotePropertyValue ((Get-Date).ToString("o")) -Force
            [System.IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 8), $utf8NoBom)
        }

        return @{ cleared = [bool]$ClearStaleRuntimeVersion; previous = $prev.Trim(); backup = $backupPath }
    } catch {
        return @{ cleared = $false; previous = $null; backup = $null; error = $_.Exception.Message }
    }
}

function Get-MigrationNumberFromName([string]$name) {
    if (-not $name) { return 0 }
    if ($name.Trim() -match '^(\d+)_') {
        return [int]$Matches[1]
    }
    return 0
}

function Resolve-PsqlExecutable([string]$preferredBinDir, [array]$genuineInstalls) {
    $candidates = @()
    if ($preferredBinDir) { $candidates += (Join-Path $preferredBinDir "psql.exe") }
    foreach ($g in $genuineInstalls) {
        if ($g.InstallPath) {
            $candidates += (Join-Path $g.InstallPath "resources\pgsql\bin\psql.exe")
            $candidates += (Join-Path $g.InstallPath "pgsql\bin\psql.exe")
        }
    }
    $candidates += "C:\Program Files\HitzQMS\resources\pgsql\bin\psql.exe"
    $candidates += "C:\Program Files\Hospital-QMS\resources\pgsql\bin\psql.exe"
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return $c }
    }
    return $null
}

function Get-DatabaseHighestAppliedMigration([string]$pdDir, [string]$rtPath, [string]$credsFile, [string]$pgBin, [array]$genuineInstalls) {
    $bestNum = 0
    $bestFile = ""
    $bestSource = ""

    # 1. Authoritative live PostgreSQL schema_migrations query when credentials + psql are available.
    $psqlExe = Resolve-PsqlExecutable -preferredBinDir $pgBin -genuineInstalls $genuineInstalls
    if ($psqlExe -and $credsFile -and (Test-Path -LiteralPath $credsFile)) {
        $prevPgPass = $env:PGPASSWORD
        $prevPgTimeout = $env:PGCONNECT_TIMEOUT
        try {
            $creds = Get-Content -LiteralPath $credsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $dbHost = if ($creds.host) { [string]$creds.host } else { "127.0.0.1" }
            $dbPort = if ($creds.port) { [int]$creds.port } else { 5435 }
            $dbName = if ($creds.database) { [string]$creds.database } else { "hospital_qms" }
            $dbUser = if ($creds.user) { [string]$creds.user } else { "qms_app" }
            $dbPass = if ($creds.password) { [string]$creds.password } else { "" }

            $env:PGPASSWORD = $dbPass
            $env:PGCONNECT_TIMEOUT = "3"
            $sql = "SELECT filename FROM public.schema_migrations ORDER BY filename;"
            $rows = & $psqlExe -q -t -A -h $dbHost -p $dbPort -U $dbUser -d $dbName -c $sql 2>$null
            if ($LASTEXITCODE -eq 0 -and $rows) {
                foreach ($r in $rows) {
                    $fn = ([string]$r).Trim()
                    $n = Get-MigrationNumberFromName $fn
                    if ($n -gt $bestNum -or ($n -eq $bestNum -and $n -gt 0 -and $fn -gt $bestFile)) {
                        $bestNum = $n
                        $bestFile = $fn
                        $bestSource = "postgresql:schema_migrations"
                    }
                }
            }
        } catch {
            # Non-fatal if PG is currently stopped; fall back to pgdata-backed runtime marker below.
        } finally {
            if ($null -eq $prevPgPass) { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue } else { $env:PGPASSWORD = $prevPgPass }
            if ($null -eq $prevPgTimeout) { Remove-Item Env:PGCONNECT_TIMEOUT -ErrorAction SilentlyContinue } else { $env:PGCONNECT_TIMEOUT = $prevPgTimeout }
        }
    }

    # 2. Secondary marker from qms-runtime.json ONLY when an actual pgdata cluster exists on disk.
    $hasPgData = $pdDir -and (Test-Path -LiteralPath (Join-Path $pdDir "pgdata\PG_VERSION"))
    if ($hasPgData -and $rtPath -and (Test-Path -LiteralPath $rtPath)) {
        try {
            $rtObj = Get-Content -LiteralPath $rtPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $rtNum = 0
            $rtFile = ""
            if ($null -ne $rtObj.highestAppliedMigrationNumber) {
                [void][int]::TryParse([string]$rtObj.highestAppliedMigrationNumber, [ref]$rtNum)
            }
            if ($null -ne $rtObj.highestAppliedMigration) {
                $rtFile = ([string]$rtObj.highestAppliedMigration).Trim()
                $parsedFromName = Get-MigrationNumberFromName $rtFile
                if ($parsedFromName -gt $rtNum) { $rtNum = $parsedFromName }
            }
            if ($rtNum -gt $bestNum) {
                $bestNum = $rtNum
                $bestFile = if ($rtFile) { $rtFile } else { ("{0:D3}_unknown.sql" -f $rtNum) }
                $bestSource = "runtime-json+pgdata"
            }
        } catch {}
    }

    return [PSCustomObject]@{
        Number   = $bestNum
        Filename = $bestFile
        Source   = $bestSource
    }
}

try {
    $effectivePdDir = if ($ProgramDataDir) { $ProgramDataDir } elseif ($RuntimePath) { Split-Path -Parent $RuntimePath } else { "C:\ProgramData\HitzQMS" }
    $effectiveCreds = if ($CredentialsPath) { $CredentialsPath } else { Join-Path $effectivePdDir "credentials.json" }

    $genuine = @(Get-RegistryGenuineInstalls)

    # Schema-aware downgrade protection: refuse older binaries whose MaxSupportedMigration is below
    # the local PostgreSQL database's highest applied migration (even when app versions look equal
    # like 2.0.0 vs 2.0.0, or after an uninstall that preserved C:\ProgramData\HitzQMS\pgdata).
    if ($MaxSupportedMigration -gt 0) {
        $dbSchema = Get-DatabaseHighestAppliedMigration -pdDir $effectivePdDir -rtPath $RuntimePath -credsFile $effectiveCreds -pgBin $PgBinDir -genuineInstalls $genuine
        if ($dbSchema.Number -gt $MaxSupportedMigration) {
            Write-Result ("SCHEMA_INCOMPATIBLE|{0}|{1}|{2}|{3}" -f $dbSchema.Number, $dbSchema.Filename, $MaxSupportedMigration, $dbSchema.Source)
            exit 0
        }
    }

    if ($genuine.Count -gt 0) {
        $best = $genuine | Sort-Object {
            $p = $_.Version.Split('.') | ForEach-Object { [int](($_ -replace '[^\d]', '0')) }
            while ($p.Count -lt 4) { $p += 0 }
            ($p[0] * 1000000000L) + ($p[1] * 1000000L) + ($p[2] * 1000L) + $p[3]
        } -Descending | Select-Object -First 1
        Write-Result ("GENUINE|{0}|{1}|{2}" -f $best.Version, $best.Source, $best.InstallPath)
        exit 0
    }

    $runtimeVersion = $null
    if (Test-Path -LiteralPath $RuntimePath) {
        try {
            $runtimeVersion = [string]((Get-Content -LiteralPath $RuntimePath -Raw -Encoding UTF8 | ConvertFrom-Json).version)
            if ($runtimeVersion) { $runtimeVersion = $runtimeVersion.Trim() }
        } catch { $runtimeVersion = $null }
    }

    if ($runtimeVersion) {
        $clr = Backup-AndClearRuntimeVersion -path $RuntimePath -backupRoot $BackupDir
        if ($clr.backup) {
            if ($clr.cleared) {
                Write-Result ("STALE_CLEARED|{0}|{1}" -f $clr.previous, $clr.backup)
            } else {
                Write-Result ("STALE_DETECTED|{0}|{1}" -f $clr.previous, $clr.backup)
            }
            exit 0
        }
    }

    Write-Result "NONE"
    exit 0
} catch {
    Write-Result ("ERROR|{0}" -f $_.Exception.Message.Replace("|", "/"))
    exit 1
}
