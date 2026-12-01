# ==============================================================================
# HitzQMS — Resolve authoritative installed version for NSIS downgrade guard
#
# stdout (single line):
#   GENUINE|<version>|<source>|<installPath>
#   NONE
#   STALE_CLEARED|<previousVersion>|<backupPath>
#   STALE_DETECTED|<previousVersion>|<backupPath>
#   ERROR|<message>
#
# Genuine = uninstall registry (HKLM/HKCU, 32/64) for this product whose
# InstallLocation / UninstallString directory contains Hospital-QMS.exe.
# qms-runtime.json "version" alone NEVER blocks install.
# ==============================================================================
[CmdletBinding()]
param(
    [string]$InstallerVersion = "",
    [string]$AppId = "com.hospital.queuemanagement",
    [string]$UninstallAppKey = "33a8fdd1-23d8-56ca-84b3-1f43ddfa6b31",
    [string]$RuntimePath = "C:\ProgramData\HospitalQMS\qms-runtime.json",
    [string]$BackupDir = "",
    [switch]$ClearStaleRuntimeVersion
)

$ErrorActionPreference = "Continue"
$ProductNameHints = @("HitzQMS", "Hospital Queue Management System", "Hospital QMS", "Hospital-QMS")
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
    if ($keyName -and ($keyName -ieq $AppId -or $keyName -like "*$AppId*")) { return $true }
    if ($UninstallAppKey -and $keyName -and ($keyName -ieq $UninstallAppKey)) { return $true }
    foreach ($h in $ProductNameHints) {
        if ($displayName -and $displayName -like "*$h*") { return $true }
    }
    if ("$displayName|$keyName|$publisher" -match 'queuemanagement') { return $true }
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

try {
    $genuine = @(Get-RegistryGenuineInstalls)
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
