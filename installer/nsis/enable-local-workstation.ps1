<#
.SYNOPSIS
  Enable Combined Main Server + Local Workstation on an existing or fresh Main Server install.

.DESCRIPTION
  - Backs up C:\ProgramData\HitzQMS\qms-runtime.json before any change.
  - Merges localWorkstationEnabled=true while preserving credentials, ports, and ownership fields.
  - Writes local-workstation.enabled marker.
  - NEVER deletes pgdata, credentials, backups, or installation-mode.txt.
  - Refuses to proceed if runtime clearly belongs to a foreign non-HitzQMS product
    (missing expected keys AND conflicting product markers).

.NOTES
  installationMode remains "server". deviceRole is selected on first launch / setup wizard.
#>
[CmdletBinding()]
param(
  [string]$RuntimeJsonPath = 'C:\ProgramData\HitzQMS\qms-runtime.json',
  [string]$ProgramDataDir = 'C:\ProgramData\HitzQMS',
  [string]$InstallerVersion = '2.0.3',
  # Optional local UI role preset ("Main Server + Dispenser" passes dispenser). Empty keeps
  # the previous behaviour: the role is chosen on first launch.
  [ValidateSet('', 'dispenser', 'counter', 'reception', 'waiting', 'department')]
  [string]$DeviceRole = '',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$logPath = Join-Path $ProgramDataDir 'enable-local-workstation.log'

function Write-Log([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date).ToString('o'), $Message
  try {
    if (-not (Test-Path $ProgramDataDir)) {
      New-Item -ItemType Directory -Path $ProgramDataDir -Force | Out-Null
    }
    Add-Content -Path $logPath -Value $line -Encoding UTF8
  } catch {}
  Write-Host $line
}

function Backup-Runtime([string]$Path) {
  if (-not (Test-Path $Path)) { return $null }
  $backupRoot = Join-Path $ProgramDataDir 'config-backups'
  if (-not (Test-Path $backupRoot)) {
    New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
  }
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $dest = Join-Path $backupRoot ("qms-runtime.pre-combined.{0}.json" -f $stamp)
  Copy-Item -LiteralPath $Path -Destination $dest -Force
  Write-Log ("Backed up qms-runtime.json -> {0}" -f $dest)
  return $dest
}

try {
  Write-Log ("enable-local-workstation.ps1 start version={0}" -f $InstallerVersion)

  if (-not (Test-Path $ProgramDataDir)) {
    New-Item -ItemType Directory -Path $ProgramDataDir -Force | Out-Null
  }

  $existing = $null
  if (Test-Path $RuntimeJsonPath) {
    $raw = Get-Content -LiteralPath $RuntimeJsonPath -Raw -ErrorAction Stop
    try {
      $existing = $raw | ConvertFrom-Json
    } catch {
      Write-Log ("WARN: could not parse existing qms-runtime.json; will merge carefully. {0}" -f $_)
      $existing = [pscustomobject]@{}
    }

    # Ownership / foreign-install guard: if runtime exists but has neither QMS keys nor
    # server/client installationMode, and Force was not set, stop for operator review.
    $hasQmsShape = $false
    if ($null -ne $existing) {
      $names = @($existing.PSObject.Properties.Name)
      foreach ($k in @('installationMode','role','serverPort','databasePort','serverHost','serverUrl','setupCompleted','peshawarDev','branchKey')) {
        if ($names -contains $k) { $hasQmsShape = $true; break }
      }
    }
    if (-not $hasQmsShape -and -not $Force) {
      Write-Log 'STOP: existing qms-runtime.json does not look like a HitzQMS runtime. Refusing to overwrite. Provide a migration plan / use -Force only after operator review.'
      exit 32
    }

    Backup-Runtime -Path $RuntimeJsonPath | Out-Null
  } else {
    $existing = [pscustomobject]@{
      installationMode = 'server'
      role             = 'server'
      setupCompleted   = $false
    }
  }

  # Preserve all existing properties; only set combined-mode fields.
  if ($null -eq $existing) { $existing = [pscustomobject]@{} }

  $map = @{}
  foreach ($p in $existing.PSObject.Properties) {
    $map[$p.Name] = $p.Value
  }

  $map['installationMode'] = 'server'
  $map['localWorkstationEnabled'] = $true
  $map['allowSameMachine'] = $true
  if (-not $map.ContainsKey('role') -or [string]::IsNullOrWhiteSpace([string]$map['role'])) {
    $map['role'] = 'server'
  }
  # Without -DeviceRole the wizard selects dispenser/counter/etc. With it, the role is preset
  # (the first-launch wizard still lets the operator review it).
  if ($DeviceRole) {
    $map['deviceRole'] = $DeviceRole
    $map['presetDeviceRole'] = $DeviceRole
  }
  if (-not $map.ContainsKey('serverHost') -or [string]::IsNullOrWhiteSpace([string]$map['serverHost'])) {
    $map['serverHost'] = '127.0.0.1'
  }
  if (-not $map.ContainsKey('serverPort') -or -not $map['serverPort'] -or $map['serverPort'] -eq 5000 -or $map['serverPort'] -eq 5100) {
    $map['serverPort'] = 5200
  }
  $portNum = [int]$map['serverPort']
  $map['serverUrl'] = 'http://127.0.0.1:{0}' -f $portNum
  $map['combinedModeEnabledAt'] = (Get-Date).ToString('o')
  $map['combinedModeInstallerVersion'] = $InstallerVersion
  $map['updatedAt'] = (Get-Date).ToString('o')

  # Never clear credentials / databasePort / hospitalName / setupCompleted.
  $outObj = [pscustomobject]$map
  $utf8 = New-Object System.Text.UTF8Encoding $false
  $json = $outObj | ConvertTo-Json -Depth 8
  [System.IO.File]::WriteAllText($RuntimeJsonPath, $json, $utf8)
  Write-Log ("Merged localWorkstationEnabled into {0}" -f $RuntimeJsonPath)

  $marker = Join-Path $ProgramDataDir 'local-workstation.enabled'
  [System.IO.File]::WriteAllText($marker, "1`r`n", $utf8)
  Write-Log ("Wrote marker {0}" -f $marker)

  # Ensure installation-mode.txt remains server (do not create competing client mode).
  $modeFile = Join-Path $ProgramDataDir 'installation-mode.txt'
  [System.IO.File]::WriteAllText($modeFile, 'server', $utf8)
  Write-Log 'Confirmed installation-mode.txt = server'

  if ($DeviceRole) {
    Write-Log ("Local UI role preset: {0} (connects via http://127.0.0.1:{1}; other devices use this PC's LAN IP)" -f $DeviceRole, $portNum)
  }
  Write-Log 'SUCCESS: Combined Main Server + Local Workstation enabled (single PG/Express).'
  exit 0
} catch {
  Write-Log ("FATAL: {0}" -f $_)
  exit 1
}
