'use strict';

/**
 * ============================================================================
 * Branch Credential Vault — Windows DPAPI Protected Store
 * ============================================================================
 *
 * Target: HitzQMS Universal Installation
 * Security Level: Critical
 *
 * ARCHITECTURAL REQUIREMENTS (Stage A1 / Decision D-01):
 * 1. Exclusive Production SYSTEM Ownership (`NT AUTHORITY\SYSTEM`, S-1-5-18):
 *    All production DPAPI CurrentUser vault reads, writes, rotations, and
 *    clear operations execute strictly under S-1-5-18. Non-SYSTEM production
 *    callers fail closed with DPAPI_SYSTEM_IDENTITY_REQUIRED.
 * 2. CurrentUser DPAPI Scope:
 *    Branch credentials always encrypt and decrypt under Windows DPAPI
 *    DataProtectionScope::CurrentUser (never LocalMachine).
 * 3. Zero Static Fallback Encryption:
 *    Hardcoded static passphrase/salt encryption is permanently removed.
 *    Windows and production environments never accept aes256_gcm_fallback.
 * 4. Process Separation & Secret Non-Disclosure:
 *    Credentials never enter renderer storage, IPC, or unredacted logs.
 * 5. Secure File Permissions:
 *    Vault files and folders restrict NTFS ACLs to SYSTEM and Administrators.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const {
  getQmsDataDir,
  getUniversalProgramDataDir,
  getLegacyLahoreProgramDataDir,
  getLahoreProgramDataDir,
  getBranch1ProgramDataDir,
  isUniversalProduct,
  isIsolatedBranchDev,
  isLahoreDev,
  isPeshawarDev
} = require('../config/qmsRuntimePaths');
const { validateHeadOfficeUrl, redactEndpointForDisplay, redactSensitiveError } = require('../utils/headOfficeUrlValidator');

const VAULT_FILE_NAME = 'branch_installation.dpapi';
const SECURITY_STATE_DIR_NAME = 'sync-state';
const LEGACY_FALLBACK_SUPPRESSION_FILE = 'legacy_fallback.disabled';
const PAUSE_INTENT_FILE = 'sync_pause_intent.json';
const MIGRATION_STATE_FILE = 'vault_migration_state.json';
const MIGRATION_ANCHOR_PROD_SUBKEY = 'SOFTWARE\\HitzQMS\\Universal\\MigrationAnchor';
const MIGRATION_ANCHOR_TEST_PREFIX = 'Software\\HitzQMS-Test\\';
const MIGRATION_ANCHOR_ISOLATED_PREFIX = 'Software\\HitzQMS-Isolated\\';
const VALID_MIGRATION_STATES = new Set(['legacy_fallback_eligible', 'universal_initialized', 'disconnected']);
const DPAPI_ENTROPY_SALT = 'hitzqms-universal-branch-vault-v1';
const LEGACY_DPAPI_ENTROPY_SALTS = ['hitzqms-ibcc-lahore-branch-vault-v1'];
const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const VALID_ALGORITHM = 'aes-256-gcm';

function getRegExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(sysRoot, 'System32', 'reg.exe');
  return fs.existsSync(candidate) ? candidate : 'reg.exe';
}

function getScrubbedChildEnv() {
  const clean = { ...process.env };
  for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'DB_PASSWORD', 'PGPASSWORD', 'LOCAL_PG_PASSWORD', 'SUPABASE_SERVICE_ROLE_KEY']) {
    delete clean[key];
  }
  if (process.platform === 'win32') {
    // Pin Windows PowerShell 5.1 to its own module folders. An inherited PowerShell 7 PSModulePath
    // makes 5.1 load incompatible core modules (cmdlets such as ConvertFrom-Json go missing), and a
    // missing PSModulePath falls back to machine-wide extras that can stall command discovery. It
    // also keeps user-writable module folders out of the processes that handle DPAPI secrets.
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    clean.PSModulePath = [
      path.join(programFiles, 'WindowsPowerShell', 'Modules'),
      path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
    ].join(';');
  }
  return clean;
}

function getPowerShellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(candidate) ? candidate : 'powershell.exe';
}

function getIcaclsExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(sysRoot, 'System32', 'icacls.exe');
  return fs.existsSync(candidate) ? candidate : 'icacls.exe';
}

/**
 * Fixed static PowerShell scripts for DPAPI protection.
 * Data, salt, and scope are transmitted strictly via standard input as JSON,
 * eliminating shell concatenation and script interpolation.
 */
const DPAPI_PROTECT_SCRIPT = `
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
$scope = [System.Security.Cryptography.DataProtectionScope]::($raw.scope)
$dataBytes = [Convert]::FromBase64String($raw.data)
$saltBytes = [Convert]::FromBase64String($raw.salt)
$encrypted = [System.Security.Cryptography.ProtectedData]::Protect($dataBytes, $saltBytes, $scope)
[Convert]::ToBase64String($encrypted)
`.trim();

const DPAPI_UNPROTECT_SCRIPT = `
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
$scope = [System.Security.Cryptography.DataProtectionScope]::($raw.scope)
$cipherBytes = [Convert]::FromBase64String($raw.ciphertext)
$saltBytes = [Convert]::FromBase64String($raw.salt)
$decrypted = [System.Security.Cryptography.ProtectedData]::Unprotect($cipherBytes, $saltBytes, $scope)
[Convert]::ToBase64String($decrypted)
`.trim();

const WINDOWS_SID_SCRIPT = '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value';

/**
 * Fixed static PowerShell scripts for the independent Windows Registry migration anchor.
 * All parameters are passed strictly via stdin JSON (zero shell concatenation/interpolation).
 */
const REG_READ_ANCHOR_SCRIPT = `
$ErrorActionPreference = 'Stop'
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
$hive = [Microsoft.Win32.RegistryHive]::($raw.hive)
$base = $null
$key = $null
$parent = $null
function Read-RegValueWithKind($regKey, [string]$name) {
  $val = $regKey.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($null -eq $val) {
    return @{ value = $null; kind = $null }
  }
  $kind = [string]$regKey.GetValueKind($name)
  return @{ value = $val; kind = $kind }
}
try {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)
  $key = $base.OpenSubKey($raw.subKey, $false)
  if ($null -ne $key) {
    $p = Read-RegValueWithKind $key 'AnchorPayload'
    $s = Read-RegValueWithKind $key 'State'
    $a = Read-RegValueWithKind $key 'LegacyFallbackAllowed'
    $v = Read-RegValueWithKind $key 'Version'
    $q = Read-RegValueWithKind $key 'Sequence'
    @{
      status = 'present'
      payload = if ($null -eq $p.value) { $null } else { [string]$p.value }
      payloadKind = $p.kind
      state = if ($null -eq $s.value) { $null } else { [string]$s.value }
      stateKind = $s.kind
      legacyFallbackAllowed = if ($null -eq $a.value) { $null } else { [string]$a.value }
      legacyFallbackAllowedKind = $a.kind
      version = if ($null -eq $v.value) { $null } else { [string]$v.value }
      versionKind = $v.kind
      sequence = if ($null -eq $q.value) { $null } else { [string]$q.value }
      sequenceKind = $q.kind
    } | ConvertTo-Json -Compress
  } else {
    $parent = $base.OpenSubKey($raw.parentKey, $false)
    if ($null -ne $parent) {
      @{ status = 'absent'; errorCode = $null; diagnostic = $null } | ConvertTo-Json -Compress
    } else {
      @{ status = 'indeterminate'; errorCode = 'MIGRATION_ANCHOR_PARENT_MISSING'; diagnostic = 'Parent Windows Registry key for migration anchor could not be opened.' } | ConvertTo-Json -Compress
    }
  }
} catch [System.Security.SecurityException] {
  @{ status = 'indeterminate'; errorCode = 'EACCES'; diagnostic = 'Access denied reading independent migration anchor in Windows Registry.' } | ConvertTo-Json -Compress
} catch [System.UnauthorizedAccessException] {
  @{ status = 'indeterminate'; errorCode = 'EACCES'; diagnostic = 'Unauthorized access reading independent migration anchor in Windows Registry.' } | ConvertTo-Json -Compress
} catch {
  $ex = $_.Exception
  $isDenied = ($ex -is [System.Security.SecurityException]) -or ($ex -is [System.UnauthorizedAccessException]) -or ($ex.InnerException -is [System.Security.SecurityException]) -or ($ex.InnerException -is [System.UnauthorizedAccessException])
  @{
    status = 'indeterminate'
    errorCode = if ($isDenied) { 'EACCES' } else { 'MIGRATION_ANCHOR_READ_FAILED' }
    diagnostic = if ($isDenied) { 'Access denied reading independent migration anchor in Windows Registry.' } else { 'Unable to inspect independent migration anchor in Windows Registry.' }
  } | ConvertTo-Json -Compress
} finally {
  if ($null -ne $key) { try { $key.Close() } catch {} }
  if ($null -ne $parent) { try { $parent.Close() } catch {} }
  if ($null -ne $base) { try { $base.Close() } catch {} }
}
`.trim();

const REG_WRITE_ANCHOR_SCRIPT = `
$ErrorActionPreference = 'Stop'
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
$hive = [Microsoft.Win32.RegistryHive]::($raw.hive)
$mutex = New-Object System.Threading.Mutex($false, [string]$raw.mutexName)
$acquired = $false
$base = $null
$existingKey = $null
$writeKey = $null
function Read-RegValueWithKind($regKey, [string]$name) {
  $val = $regKey.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($null -eq $val) {
    return @{ value = $null; kind = $null }
  }
  $kind = [string]$regKey.GetValueKind($name)
  return @{ value = $val; kind = $kind }
}
function Convert-StrictJsonPositiveInt($val) {
  if ($null -eq $val) { return $null }
  if ($val -is [int]) {
    if ($val -ge 1) { return [int]$val }
    return $null
  }
  if ($val -is [long]) {
    if ($val -ge 1 -and $val -le [int]::MaxValue) { return [int]$val }
    return $null
  }
  if ($val -is [decimal]) {
    if ($val -ge 1 -and $val -le [int]::MaxValue -and [decimal]::Truncate($val) -eq $val) {
      return [int]$val
    }
    return $null
  }
  if ($val -is [double]) {
    if (-not [double]::IsNaN($val) -and -not [double]::IsInfinity($val) -and $val -ge 1 -and $val -le [int]::MaxValue -and [math]::Truncate($val) -eq $val) {
      return [int]$val
    }
    return $null
  }
  return $null
}
function Test-JsonWs([char]$c) {
  $code = [int]$c
  return ($code -eq 32 -or $code -eq 9 -or $code -eq 10 -or $code -eq 13)
}
function Get-StrictTopLevelJsonKeys([string]$json) {
  if ([string]::IsNullOrEmpty($json)) { return $null }
  $len = $json.Length
  $i = 0
  while ($i -lt $len -and (Test-JsonWs $json[$i])) { $i++ }
  if ($i -ge $len -or $json[$i] -cne '{') { return $null }
  $i++
  $keys = New-Object 'System.Collections.Generic.List[string]'
  $expectFirst = $true
  while ($true) {
    while ($i -lt $len -and (Test-JsonWs $json[$i])) { $i++ }
    if ($i -ge $len) { return $null }
    if ($json[$i] -ceq '}') {
      $i++
      break
    }
    if (-not $expectFirst) {
      if ($json[$i] -cne ',') { return $null }
      $i++
      while ($i -lt $len -and (Test-JsonWs $json[$i])) { $i++ }
      if ($i -ge $len) { return $null }
    }
    $expectFirst = $false
    if ($json[$i] -cne '"') { return $null }
    $start = $i
    $i++
    $hasEsc = $false
    $closed = $false
    $end = -1
    while ($i -lt $len) {
      $ch = $json[$i]
      if ($ch -ceq [char]92) {
        $hasEsc = $true
        $i += 2
        continue
      }
      if ($ch -ceq '"') {
        $end = $i
        $i++
        $closed = $true
        break
      }
      $i++
    }
    if (-not $closed) { return $null }
    if ($hasEsc) {
      try {
        $decodedKey = ($json.Substring($start, $end - $start + 1) | ConvertFrom-Json)
        if (-not ($decodedKey -is [string])) { return $null }
        $keys.Add($decodedKey)
      } catch {
        return $null
      }
    } else {
      $keys.Add($json.Substring($start + 1, $end - $start - 1))
    }
    while ($i -lt $len -and (Test-JsonWs $json[$i])) { $i++ }
    if ($i -ge $len -or $json[$i] -cne ':') { return $null }
    $i++
    while ($i -lt $len -and (Test-JsonWs $json[$i])) { $i++ }
    if ($i -ge $len) { return $null }
    $valCh = $json[$i]
    if ($valCh -ceq '"') {
      $i++
      $vClosed = $false
      while ($i -lt $len) {
        $ch = $json[$i]
        if ($ch -ceq [char]92) { $i += 2; continue }
        if ($ch -ceq '"') { $i++; $vClosed = $true; break }
        $i++
      }
      if (-not $vClosed) { return $null }
    } elseif ($valCh -ceq '{' -or $valCh -ceq '[') {
      $depth = 0
      while ($i -lt $len) {
        $ch = $json[$i]
        if ($ch -ceq '"') {
          $i++
          $sClosed = $false
          while ($i -lt $len) {
            $sc = $json[$i]
            if ($sc -ceq [char]92) { $i += 2; continue }
            if ($sc -ceq '"') { $i++; $sClosed = $true; break }
            $i++
          }
          if (-not $sClosed) { return $null }
          continue
        }
        if ($ch -ceq '{' -or $ch -ceq '[') { $depth++; $i++; continue }
        if ($ch -ceq '}' -or $ch -ceq ']') {
          $depth--
          $i++
          if ($depth -eq 0) { break }
          continue
        }
        $i++
      }
      if ($depth -ne 0) { return $null }
    } else {
      $startVal = $i
      while ($i -lt $len -and $json[$i] -cne ',' -and $json[$i] -cne '}' -and -not (Test-JsonWs $json[$i])) {
        $i++
      }
      if ($i -eq $startVal) { return $null }
    }
  }
  while ($i -lt $len -and (Test-JsonWs $json[$i])) { $i++ }
  if ($i -ne $len) { return $null }
  return ,$keys
}
function Test-ValidExistingAnchor($regKey) {
  $p = Read-RegValueWithKind $regKey 'AnchorPayload'
  $s = Read-RegValueWithKind $regKey 'State'
  $a = Read-RegValueWithKind $regKey 'LegacyFallbackAllowed'
  $v = Read-RegValueWithKind $regKey 'Version'
  $q = Read-RegValueWithKind $regKey 'Sequence'

  if ($null -eq $p.value -or $null -eq $s.value -or $null -eq $a.value -or $null -eq $v.value -or $null -eq $q.value) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_INCOMPLETE'; diagnostic = 'Existing migration anchor registry key is missing one or more required values; refusing to bootstrap or overwrite fail-closed.' }
  }
  if ($p.kind -cne 'String' -or $s.kind -cne 'String' -or $a.kind -cne 'String' -or $v.kind -cne 'DWord' -or $q.kind -cne 'DWord') {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor registry key contains unsupported value type(s); refusing to bootstrap or overwrite fail-closed.' }
  }
  if (-not ($p.value -is [string]) -or -not ($s.value -is [string]) -or -not ($a.value -is [string]) -or -not ($v.value -is [int]) -or -not ($q.value -is [int])) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor registry value runtime types are invalid; refusing to bootstrap or overwrite fail-closed.' }
  }
  $payloadStr = $p.value
  if ([string]::IsNullOrWhiteSpace($payloadStr) -or [string]::IsNullOrWhiteSpace($s.value) -or [string]::IsNullOrWhiteSpace($a.value)) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload or mirror scalar is empty; refusing to bootstrap or overwrite fail-closed.' }
  }
  $parsed = $null
  try {
    $parsed = $payloadStr | ConvertFrom-Json
  } catch {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload contains malformed JSON; refusing to bootstrap or overwrite fail-closed.' }
  }
  if (-not ($parsed -is [System.Management.Automation.PSCustomObject])) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload must be a JSON object; refusing to bootstrap or overwrite fail-closed.' }
  }
  $requiredProps = @('version', 'sequence', 'state', 'legacyFallbackAllowed')
  $optionalProps = @('reason', 'updatedAt')
  $allowedProps = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($n in $requiredProps) { [void]$allowedProps.Add($n) }
  foreach ($n in $optionalProps) { [void]$allowedProps.Add($n) }
  $rawKeys = Get-StrictTopLevelJsonKeys $payloadStr
  if ($null -eq $rawKeys) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload JSON properties could not be strictly enumerated; refusing to bootstrap or overwrite fail-closed.' }
  }
  $seenRawExact = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($rawKey in $rawKeys) {
    if (-not $seenRawExact.Add($rawKey)) {
      return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload contains duplicate JSON property names; refusing to bootstrap or overwrite fail-closed.' }
    }
    if (-not $allowedProps.Contains($rawKey)) {
      return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload contains unexpected or invalidly cased JSON property name; refusing to bootstrap or overwrite fail-closed.' }
    }
  }
  $matchedProps = New-Object 'System.Collections.Generic.Dictionary[string, System.Management.Automation.PSPropertyInfo]' ([System.StringComparer]::Ordinal)
  $seenObjExact = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($prop in $parsed.PSObject.Properties) {
    $propName = [string]$prop.Name
    if (-not $seenObjExact.Add($propName)) {
      return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload contains duplicate parsed property names; refusing to bootstrap or overwrite fail-closed.' }
    }
    if (-not $allowedProps.Contains($propName)) {
      return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload contains unexpected or invalidly cased parsed property name; refusing to bootstrap or overwrite fail-closed.' }
    }
    $matchedProps.Add($propName, $prop)
  }
  if ($seenObjExact.Count -ne $seenRawExact.Count) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload property count mismatch; refusing to bootstrap or overwrite fail-closed.' }
  }
  foreach ($reqName in $requiredProps) {
    if (-not $matchedProps.ContainsKey($reqName) -or -not $seenRawExact.Contains($reqName)) {
      return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor payload is missing required fields; refusing to bootstrap or overwrite fail-closed.' }
    }
  }
  foreach ($optName in $optionalProps) {
    if ($matchedProps.ContainsKey($optName)) {
      $optVal = $matchedProps[$optName].Value
      if (-not ($optVal -is [string])) {
        return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor optional metadata field must be a string; refusing to bootstrap or overwrite fail-closed.' }
      }
    }
  }
  $verVal = $matchedProps['version'].Value
  $seqVal = $matchedProps['sequence'].Value
  $stateVal = $matchedProps['state'].Value
  $allowVal = $matchedProps['legacyFallbackAllowed'].Value
  if (-not ($allowVal -is [bool])) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor legacyFallbackAllowed must be boolean; refusing to bootstrap or overwrite fail-closed.' }
  }
  if (-not ($stateVal -is [string])) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor state must be a string; refusing to bootstrap or overwrite fail-closed.' }
  }
  $verInt = Convert-StrictJsonPositiveInt $verVal
  if ($null -eq $verInt -or $verInt -ne 1) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor version must be strict numeric integer 1; refusing to bootstrap or overwrite fail-closed.' }
  }
  $seqInt = Convert-StrictJsonPositiveInt $seqVal
  if ($null -eq $seqInt -or $seqInt -lt 1) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor sequence must be a strict positive numeric integer; refusing to bootstrap or overwrite fail-closed.' }
  }
  $verScalarInt = $v.value
  if ($verScalarInt -ne 1) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CONTRADICTORY'; diagnostic = 'Existing migration anchor Version mirror is invalid or contradicts payload; refusing to bootstrap or overwrite fail-closed.' }
  }
  $seqScalarInt = $q.value
  if ($seqScalarInt -lt 1 -or $seqScalarInt -ne $seqInt) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CONTRADICTORY'; diagnostic = 'Existing migration anchor Sequence mirror is invalid or contradicts payload; refusing to bootstrap or overwrite fail-closed.' }
  }
  $validStates = @('legacy_fallback_eligible', 'universal_initialized', 'disconnected')
  $stateStr = $stateVal
  if ($validStates -cnotcontains $stateStr) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CORRUPTED'; diagnostic = 'Existing migration anchor state is invalid; refusing to bootstrap or overwrite fail-closed.' }
  }
  $expectedAllow = ($stateStr -ceq 'legacy_fallback_eligible')
  if ($allowVal -ne $expectedAllow) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CONTRADICTORY'; diagnostic = 'Existing migration anchor payload state contradicts legacyFallbackAllowed; refusing to bootstrap or overwrite fail-closed.' }
  }
  if ($s.value.Trim() -cne $stateStr) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CONTRADICTORY'; diagnostic = 'Existing migration anchor State mirror contradicts payload; refusing to bootstrap or overwrite fail-closed.' }
  }
  $expectedAllowScalar = if ($expectedAllow) { '1' } else { '0' }
  if ($a.value.Trim() -cne $expectedAllowScalar) {
    return @{ valid = $false; errorCode = 'MIGRATION_ANCHOR_CONTRADICTORY'; diagnostic = 'Existing migration anchor LegacyFallbackAllowed mirror contradicts payload; refusing to bootstrap or overwrite fail-closed.' }
  }
  return @{
    valid = $true
    parsed = $parsed
    sequence = $seqInt
    state = $stateStr
    payload = $payloadStr
    payloadKind = $p.kind
    stateScalar = $s.value
    stateKind = $s.kind
    allowScalar = $a.value
    allowKind = $a.kind
    versionScalar = [string]$verScalarInt
    versionKind = $v.kind
    sequenceScalar = [string]$seqScalarInt
    sequenceKind = $q.kind
  }
}
try {
  try {
    $acquired = $mutex.WaitOne(8000)
  } catch [System.Threading.AbandonedMutexException] {
    $acquired = $true
  }
  if (-not $acquired) {
    @{ ok = $false; errorCode = 'MIGRATION_ANCHOR_LOCK_TIMEOUT'; diagnostic = 'Timed out acquiring migration anchor synchronization mutex.' } | ConvertTo-Json -Compress
    exit 0
  }

  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)
  $existingKey = $base.OpenSubKey($raw.subKey, $false)
  $nextSeq = 1
  if ($null -ne $existingKey) {
    # Key ALREADY exists: validate EVERY required mirror value and type before returning or transitioning.
    # An empty, incomplete, malformed, or contradictory existing key ALWAYS fails closed (never bootstrapped or overwritten).
    $check = Test-ValidExistingAnchor $existingKey
    $existingKey.Close()
    $existingKey = $null
    if (-not $check.valid) {
      @{ ok = $false; errorCode = $check.errorCode; diagnostic = $check.diagnostic } | ConvertTo-Json -Compress
      exit 0
    }
    if ([bool]$raw.createIfAbsentOnly) {
      @{
        ok = $true
        written = $false
        existing = $true
        payload = $check.payload
        payloadKind = $check.payloadKind
        state = $check.stateScalar
        stateKind = $check.stateKind
        legacyFallbackAllowed = $check.allowScalar
        legacyFallbackAllowedKind = $check.allowKind
        version = $check.versionScalar
        versionKind = $check.versionKind
        sequence = $check.sequenceScalar
        sequenceKind = $check.sequenceKind
      } | ConvertTo-Json -Compress
      exit 0
    }
    if ([string]$raw.state -ceq 'legacy_fallback_eligible' -and ($check.state -ceq 'universal_initialized' -or $check.state -ceq 'disconnected')) {
      @{ ok = $false; errorCode = 'MIGRATION_ANCHOR_DOWNGRADE_FORBIDDEN'; diagnostic = 'Refusing to downgrade migration anchor back to legacy_fallback_eligible.' } | ConvertTo-Json -Compress
      exit 0
    }
    if ($check.sequence -ge [int]::MaxValue) {
      @{ ok = $false; errorCode = 'MIGRATION_ANCHOR_SEQUENCE_OVERFLOW'; diagnostic = 'Existing migration anchor sequence reached maximum 32-bit integer value; refusing to overflow.' } | ConvertTo-Json -Compress
      exit 0
    }
    $nextSeq = $check.sequence + 1
  }

  $writeKey = $base.CreateSubKey($raw.subKey, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree)
  if ($null -eq $writeKey) {
    @{ ok = $false; errorCode = 'MIGRATION_ANCHOR_WRITE_FAILED'; diagnostic = 'Failed to create or open migration anchor registry key.' } | ConvertTo-Json -Compress
    exit 0
  }

  # Enforce explicit RegistrySecurity ACL before committing anchor payload
  try {
    $sec = New-Object System.Security.AccessControl.RegistrySecurity
    $sec.SetAccessRuleProtection($true, $false)
    $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $prop = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $full = [System.Security.AccessControl.RegistryRights]::FullControl
    $sysSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
    $admSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
    $sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($sysSid, $full, $inherit, $prop, $allow)))
    $sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($admSid, $full, $inherit, $prop, $allow)))
    if (-not [bool]$raw.hardenProdAcl) {
      $curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      if ($curSid.Value -ne 'S-1-5-18' -and $curSid.Value -ne 'S-1-5-32-544') {
        $sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, $full, $inherit, $prop, $allow)))
      }
    }
    $writeKey.SetAccessControl($sec)
  } catch {
    if ([bool]$raw.hardenProdAcl) {
      @{ ok = $false; errorCode = 'MIGRATION_ANCHOR_ACL_FAILED'; diagnostic = 'Failed to enforce explicit ACL on production migration anchor registry key.' } | ConvertTo-Json -Compress
      exit 0
    }
  }

  $allowBool = ([bool]$raw.legacyFallbackAllowed) -and ([string]$raw.state -eq 'legacy_fallback_eligible')
  $allowScalarOut = if ($allowBool) { '1' } else { '0' }
  $payloadObj = [ordered]@{
    version = 1
    state = [string]$raw.state
    legacyFallbackAllowed = $allowBool
    reason = [string]$raw.reason
    sequence = $nextSeq
    updatedAt = [string]$raw.updatedAt
  }
  $payloadJson = $payloadObj | ConvertTo-Json -Compress

  # Write scalar mirrors first, then canonical AnchorPayload last
  $writeKey.SetValue('Version', 1, [Microsoft.Win32.RegistryValueKind]::DWord)
  $writeKey.SetValue('Sequence', $nextSeq, [Microsoft.Win32.RegistryValueKind]::DWord)
  $writeKey.SetValue('State', [string]$raw.state, [Microsoft.Win32.RegistryValueKind]::String)
  $writeKey.SetValue('LegacyFallbackAllowed', $allowScalarOut, [Microsoft.Win32.RegistryValueKind]::String)
  $writeKey.SetValue('AnchorPayload', $payloadJson, [Microsoft.Win32.RegistryValueKind]::String)
  $writeKey.Flush()

  @{
    ok = $true
    written = $true
    existing = $false
    payload = $payloadJson
    payloadKind = 'String'
    state = [string]$raw.state
    stateKind = 'String'
    legacyFallbackAllowed = $allowScalarOut
    legacyFallbackAllowedKind = 'String'
    version = '1'
    versionKind = 'DWord'
    sequence = [string]$nextSeq
    sequenceKind = 'DWord'
  } | ConvertTo-Json -Compress
} catch [System.Security.SecurityException] {
  @{ ok = $false; errorCode = 'EACCES'; diagnostic = 'Access denied writing independent migration anchor in Windows Registry.' } | ConvertTo-Json -Compress
} catch [System.UnauthorizedAccessException] {
  @{ ok = $false; errorCode = 'EACCES'; diagnostic = 'Unauthorized access writing independent migration anchor in Windows Registry.' } | ConvertTo-Json -Compress
} catch {
  $ex = $_.Exception
  $isDenied = ($ex -is [System.Security.SecurityException]) -or ($ex -is [System.UnauthorizedAccessException]) -or ($ex.InnerException -is [System.Security.SecurityException]) -or ($ex.InnerException -is [System.UnauthorizedAccessException])
  @{
    ok = $false
    errorCode = if ($isDenied) { 'EACCES' } else { 'MIGRATION_ANCHOR_WRITE_FAILED' }
    diagnostic = if ($isDenied) { 'Access denied writing independent migration anchor in Windows Registry.' } else { 'Failed to write independent migration anchor in Windows Registry.' }
  } | ConvertTo-Json -Compress
} finally {
  if ($null -ne $writeKey) { try { $writeKey.Close() } catch {} }
  if ($null -ne $existingKey) { try { $existingKey.Close() } catch {} }
  if ($null -ne $base) { try { $base.Close() } catch {} }
  if ($acquired) { try { $mutex.ReleaseMutex() } catch {} }
  try { $mutex.Dispose() } catch {}
}
`.trim();

const REG_DELETE_TEST_ANCHOR_SCRIPT = `
$ErrorActionPreference = 'Stop'
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
$subKey = [string]$raw.subKey
if (-not ($subKey.StartsWith('Software\\HitzQMS-Test\\') -or $subKey.StartsWith('Software\\HitzQMS-Isolated\\'))) {
  throw 'Refusing to delete non-test registry path'
}
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
try {
  try {
    $kFix = $base.OpenSubKey($subKey, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]::ChangePermissions)
    if ($null -ne $kFix) {
      $secFix = New-Object System.Security.AccessControl.RegistrySecurity
      $curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $secFix.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
      $kFix.SetAccessControl($secFix)
      $kFix.Close()
    }
  } catch {}
  $base.DeleteSubKeyTree($subKey, $false)
  # Clean empty parent container if under HitzQMS-Test or HitzQMS-Isolated
  $parentSub = Split-Path -Parent $subKey
  if ($parentSub -and ($parentSub.StartsWith('Software\\HitzQMS-Test\\') -or $parentSub.StartsWith('Software\\HitzQMS-Isolated\\'))) {
    try {
      $pk = $base.OpenSubKey($parentSub, $false)
      if ($null -ne $pk) {
        $subCount = $pk.SubKeyCount
        $valCount = $pk.ValueCount
        $pk.Close()
        if ($subCount -eq 0 -and $valCount -eq 0) {
          $base.DeleteSubKey($parentSub, $false)
        }
      }
    } catch {}
  }
  @{ ok = $true } | ConvertTo-Json -Compress
} finally {
  $base.Close()
}
`.trim();

let inMemoryCachedCredentials = null;
let testSidResolverOverride = null;

/**
 * Register an internal SID resolver strictly for isolated unit tests when NODE_ENV === 'test'.
 * Ignored completely in production or non-test environments.
 */
function setSidResolverForTest(fn) {
  if (String(process.env.NODE_ENV || '').toLowerCase() !== 'test') {
    throw new Error('setSidResolverForTest is forbidden outside NODE_ENV=test');
  }
  testSidResolverOverride = typeof fn === 'function' ? fn : null;
}

/**
 * Query the actual OS Windows user SID for the current process.
 * Never reads spoofable environment variables.
 *
 * @returns {string|null}
 */
let cachedProcessWindowsSid = null;

function getCurrentWindowsSid(options = {}) {
  if (process.platform !== 'win32') return null;

  const isProdNodeEnv = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  if (!isProdNodeEnv && String(process.env.NODE_ENV || '').toLowerCase() === 'test') {
    if (typeof options.sidResolver === 'function') {
      return String(options.sidResolver() || '').trim();
    }
    if (typeof testSidResolverOverride === 'function') {
      return String(testSidResolverOverride() || '').trim();
    }
  }

  // A Windows process security token SID is immutable for the lifetime of the process.
  if (cachedProcessWindowsSid) {
    return cachedProcessWindowsSid;
  }

  const exe = getPowerShellExe();
  const out = execFileSync(
    exe,
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SID_SCRIPT],
    {
      env: getScrubbedChildEnv(),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000
    }
  );
  const sid = String(out || '').trim();
  if (sid) {
    cachedProcessWindowsSid = sid;
  }
  return sid;
}

/**
 * Determine whether the current execution targets a production branch vault.
 * Unpackaged dev/test invocations in temp/isolated directories do not false-trigger
 * SYSTEM SID blocking unless NODE_ENV=production, packaged, or targeting machine ProgramData.
 */
function isProductionVaultContext(env = process.env, targetDir = null) {
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'production') return true;

  const isDevFlag = isLahoreDev(env) || isPeshawarDev(env);
  if (targetDir) {
    const normalizedTarget = path.resolve(targetDir).toLowerCase();
    const universalProdDir = path.resolve(getUniversalProgramDataDir(env)).toLowerCase();
    const legacyLahoreProdDir = path.resolve(getLegacyLahoreProgramDataDir(env)).toLowerCase();
    const lahoreProdDir = path.resolve(getLahoreProgramDataDir(env)).toLowerCase();
    const branch1ProdDir = path.resolve(getBranch1ProgramDataDir(env)).toLowerCase();
    const prodRoots = [universalProdDir, legacyLahoreProdDir, lahoreProdDir, branch1ProdDir];
    const underMachineProgramData = prodRoots.some(
      (rootDir) => normalizedTarget === rootDir || normalizedTarget.startsWith(rootDir + path.sep)
    );

    if (underMachineProgramData && nodeEnv !== 'test' && !isDevFlag) {
      return true;
    }
    if (!underMachineProgramData && nodeEnv !== 'production' && !Boolean(process.pkg) && String(env.QMS_PACKAGED || '') !== '1') {
      return false;
    }
  }

  if (isDevFlag || nodeEnv === 'test') return false;
  const isPackagedExe =
    Boolean(process.pkg) ||
    String(env.QMS_PACKAGED || '') === '1' ||
    (Boolean(process.versions && process.versions.electron) && !process.defaultApp);
  return isPackagedExe;
}

/**
 * Enforce exclusive NT AUTHORITY\SYSTEM (S-1-5-18) identity for production vault operations.
 */
function assertSystemVaultOwner(options = {}) {
  if (process.platform !== 'win32') return;
  const prod = options.forceProduction === true || isProductionVaultContext(process.env, options.vaultDir);
  if (!prod) return;

  let sid = null;
  try {
    sid = getCurrentWindowsSid(options);
  } catch (sidErr) {
    const err = new Error(
      `DPAPI_SYSTEM_IDENTITY_REQUIRED: Unable to verify Windows security principal (${sidErr.message}). Production vault requires NT AUTHORITY\\SYSTEM (${SYSTEM_SID}).`
    );
    err.code = 'DPAPI_SYSTEM_IDENTITY_REQUIRED';
    throw err;
  }

  if (!sid || sid.toUpperCase() !== SYSTEM_SID) {
    const err = new Error(
      `DPAPI_SYSTEM_IDENTITY_REQUIRED: Production branch vault operations must execute under NT AUTHORITY\\SYSTEM (${SYSTEM_SID}). Current SID: ${sid || 'UNKNOWN'}.`
    );
    err.code = 'DPAPI_SYSTEM_IDENTITY_REQUIRED';
    throw err;
  }
}

/**
 * Compute expected primary vault directory path without creating directories or modifying ACLs.
 */
function getExpectedVaultDir() {
  if (isIsolatedBranchDev(process.env)) {
    return path.join(getQmsDataDir(), 'vault');
  }
  const isProd = isProductionVaultContext(process.env);
  if (isProd) {
    return path.join(getQmsDataDir(), 'vault');
  }

  const candidates = [
    path.join(getQmsDataDir(), 'vault'),
    path.join(getLahoreProgramDataDir(), 'vault'),
    path.join(__dirname, '..', 'data', 'vault')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

/**
 * Compute expected separate security-state directory path OUTSIDE the vault directory
 * (e.g. C:\ProgramData\HitzQMS\sync-state or <QMS_RUNTIME_ROOT>\sync-state).
 * Keeping invalidation tombstones, durable pause intent, and migration state outside `vault/`
 * guarantees that deleting the vault directory after disconnect can NEVER erase security state
 * or resurrect untouched legacy credentials.
 */
function getExpectedSecurityStateDir() {
  if (isIsolatedBranchDev(process.env)) {
    return path.join(getQmsDataDir(), SECURITY_STATE_DIR_NAME);
  }
  const isProd = isProductionVaultContext(process.env);
  if (isProd) {
    return path.join(getQmsDataDir(), SECURITY_STATE_DIR_NAME);
  }
  const vaultParent = path.dirname(getExpectedVaultDir());
  return path.join(vaultParent, SECURITY_STATE_DIR_NAME);
}

/**
 * Resolve and create the protected security-state directory outside `vault/`.
 * Fails closed under isolated dev mode and production contexts.
 */
function resolveSecurityStateDir(options = {}) {
  const stateDir = getExpectedSecurityStateDir();
  assertSystemVaultOwner({ ...options, vaultDir: stateDir });
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
  hardenWindowsAcl(stateDir, options);
  return stateDir;
}

/**
 * Compute path to the durable, ACL-protected vault invalidation tombstone
 * inside the separate security-state directory (e.g. C:\ProgramData\HitzQMS\sync-state\legacy_fallback.disabled).
 * Presence of this tombstone blocks BOTH old primary vault files (if deletion failed) AND untouched
 * legacy C:\ProgramData\HospitalQMS-IBCC-Lahore\vault\branch_installation.dpapi files from loading,
 * even if the entire Universal `vault/` directory is deleted.
 */
function getLegacySuppressionMarkerPath() {
  return path.join(getExpectedSecurityStateDir(), LEGACY_FALLBACK_SUPPRESSION_FILE);
}

function getVaultInvalidationMarkerPath() {
  return getLegacySuppressionMarkerPath();
}

/**
 * Path to the legacy R1-R3 marker location inside `vault/` (inspected read-only for backward
 * compatibility and cleaned up alongside the canonical `sync-state/` marker on new activation).
 */
function getLegacyInVaultInvalidationMarkerPath() {
  return path.join(getExpectedVaultDir(), LEGACY_FALLBACK_SUPPRESSION_FILE);
}

/**
 * Path to the explicit durable migration/initialization state file outside `vault/`.
 */
function getMigrationStatePath() {
  return path.join(getExpectedSecurityStateDir(), MIGRATION_STATE_FILE);
}

/**
 * Explicit fail-closed filesystem path inspection.
 *
 * Strictly distinguishes:
 *  - 'present':       `lstatSync(targetPath)` succeeded — includes regular files,
 *                     symbolic links (including dangling symlinks), directories, or other entries.
 *  - 'absent':        `lstatSync(targetPath)` threw `ENOENT` AND the parent directory
 *                     (or nearest existing ancestor when parent is genuinely absent) is
 *                     positively verified as an accessible directory (never a dangling symlink)
 *                     and `readdirSync` confirms the entry is not listed.
 *  - 'indeterminate': invalid path, non-ENOENT `lstatSync` failure (`EACCES`, `EPERM`, `EIO`,
 *                     `ENOTDIR`, `ELOOP`, etc.), parent/ancestor is inaccessible or a dangling
 *                     symlink or non-directory, or directory listing contradicts `ENOENT`.
 */
function inspectPathPresence(targetPath, pathLabel = 'path') {
  if (!targetPath || typeof targetPath !== 'string') {
    return {
      state: 'indeterminate',
      pathLabel,
      entryType: null,
      isFile: false,
      isSymbolicLink: false,
      isDirectory: false,
      errorCode: 'PATH_INVALID',
      diagnostic: `Unable to resolve ${pathLabel} location.`
    };
  }

  try {
    const st = fs.lstatSync(targetPath);
    const isSymbolicLink = st.isSymbolicLink();
    const isFile = st.isFile();
    const isDirectory = st.isDirectory();
    const entryType = isSymbolicLink ? 'symlink' : (isFile ? 'file' : (isDirectory ? 'directory' : 'other'));
    return {
      state: 'present',
      pathLabel,
      entryType,
      isFile,
      isSymbolicLink,
      isDirectory,
      errorCode: null,
      diagnostic: null
    };
  } catch (statErr) {
    if (!statErr || statErr.code !== 'ENOENT') {
      const code = (statErr && statErr.code) || 'PATH_STAT_FAILED';
      return {
        state: 'indeterminate',
        pathLabel,
        entryType: null,
        isFile: false,
        isSymbolicLink: false,
        isDirectory: false,
        errorCode: code,
        diagnostic: `Unable to inspect ${pathLabel} (${code}).`
      };
    }
  }

  // lstatSync reported ENOENT; positively verify parent directory accessibility
  // using lstatSync first so a dangling symlink at parentDir is never mistaken for absence.
  const parentDir = path.dirname(targetPath);
  try {
    const parentLstat = fs.lstatSync(parentDir);
    if (parentLstat.isSymbolicLink()) {
      let resolvedParent;
      try {
        resolvedParent = fs.statSync(parentDir);
      } catch (symErr) {
        const symCode = (symErr && symErr.code) || 'PATH_PARENT_DANGLING_SYMLINK';
        return {
          state: 'indeterminate',
          pathLabel,
          entryType: null,
          isFile: false,
          isSymbolicLink: false,
          isDirectory: false,
          errorCode: symCode === 'ENOENT' ? 'PATH_PARENT_DANGLING_SYMLINK' : symCode,
          diagnostic: `Parent location for ${pathLabel} is an unreadable or dangling symbolic link.`
        };
      }
      if (!resolvedParent.isDirectory()) {
        return {
          state: 'indeterminate',
          pathLabel,
          entryType: null,
          isFile: false,
          isSymbolicLink: false,
          isDirectory: false,
          errorCode: 'PATH_PARENT_NOT_DIRECTORY',
          diagnostic: `Parent location for ${pathLabel} does not resolve to a directory.`
        };
      }
    } else if (!parentLstat.isDirectory()) {
      return {
        state: 'indeterminate',
        pathLabel,
        entryType: null,
        isFile: false,
        isSymbolicLink: false,
        isDirectory: false,
        errorCode: 'PATH_PARENT_NOT_DIRECTORY',
        diagnostic: `Parent location for ${pathLabel} is not a directory.`
      };
    }

    fs.accessSync(parentDir, fs.constants.R_OK);
    const entries = fs.readdirSync(parentDir);
    const baseLower = path.basename(targetPath).toLowerCase();
    if (entries.some((entry) => String(entry).toLowerCase() === baseLower)) {
      return {
        state: 'indeterminate',
        pathLabel,
        entryType: null,
        isFile: false,
        isSymbolicLink: false,
        isDirectory: false,
        errorCode: 'PATH_DIR_ENTRY_INACCESSIBLE',
        diagnostic: `${pathLabel} is listed in parent directory but could not be inspected.`
      };
    }
    return {
      state: 'absent',
      pathLabel,
      entryType: null,
      isFile: false,
      isSymbolicLink: false,
      isDirectory: false,
      errorCode: null,
      diagnostic: null
    };
  } catch (parentErr) {
    if (parentErr && parentErr.code === 'ENOENT') {
      let ancestor = path.dirname(parentDir);
      const visited = new Set();
      while (ancestor && !visited.has(ancestor)) {
        visited.add(ancestor);
        try {
          const ancLstat = fs.lstatSync(ancestor);
          if (ancLstat.isSymbolicLink()) {
            let resolvedAnc;
            try {
              resolvedAnc = fs.statSync(ancestor);
            } catch (ancSymErr) {
              const ancSymCode = (ancSymErr && ancSymErr.code) || 'PATH_ANCESTOR_DANGLING_SYMLINK';
              return {
                state: 'indeterminate',
                pathLabel,
                entryType: null,
                isFile: false,
                isSymbolicLink: false,
                isDirectory: false,
                errorCode: ancSymCode === 'ENOENT' ? 'PATH_ANCESTOR_DANGLING_SYMLINK' : ancSymCode,
                diagnostic: `Ancestor location for ${pathLabel} is an unreadable or dangling symbolic link.`
              };
            }
            if (!resolvedAnc.isDirectory()) {
              return {
                state: 'indeterminate',
                pathLabel,
                entryType: null,
                isFile: false,
                isSymbolicLink: false,
                isDirectory: false,
                errorCode: 'PATH_ANCESTOR_NOT_DIRECTORY',
                diagnostic: `Ancestor location for ${pathLabel} does not resolve to a directory.`
              };
            }
          } else if (!ancLstat.isDirectory()) {
            return {
              state: 'indeterminate',
              pathLabel,
              entryType: null,
              isFile: false,
              isSymbolicLink: false,
              isDirectory: false,
              errorCode: 'PATH_ANCESTOR_NOT_DIRECTORY',
              diagnostic: `Ancestor location for ${pathLabel} is not a directory.`
            };
          }
          fs.accessSync(ancestor, fs.constants.R_OK);
          return {
            state: 'absent',
            pathLabel,
            entryType: null,
            isFile: false,
            isSymbolicLink: false,
            isDirectory: false,
            errorCode: null,
            diagnostic: null
          };
        } catch (ancErr) {
          if (ancErr && ancErr.code === 'ENOENT') {
            const next = path.dirname(ancestor);
            if (next === ancestor) break;
            ancestor = next;
            continue;
          }
          const ancCode = (ancErr && ancErr.code) || 'PATH_ANCESTOR_ACCESS_FAILED';
          return {
            state: 'indeterminate',
            pathLabel,
            entryType: null,
            isFile: false,
            isSymbolicLink: false,
            isDirectory: false,
            errorCode: ancCode,
            diagnostic: `Unable to verify directory accessibility for ${pathLabel} (${ancCode}).`
          };
        }
      }
      return {
        state: 'indeterminate',
        pathLabel,
        entryType: null,
        isFile: false,
        isSymbolicLink: false,
        isDirectory: false,
        errorCode: 'PATH_ANCESTOR_UNVERIFIABLE',
        diagnostic: `Unable to verify filesystem root for ${pathLabel}.`
      };
    }

    const parentCode = (parentErr && parentErr.code) || 'PATH_PARENT_ACCESS_FAILED';
    return {
      state: 'indeterminate',
      pathLabel,
      entryType: null,
      isFile: false,
      isSymbolicLink: false,
      isDirectory: false,
      errorCode: parentCode,
      diagnostic: `Parent directory for ${pathLabel} is inaccessible (${parentCode}).`
    };
  }
}

/**
 * Fail-closed filesystem marker inspection.
 *
 * Strictly distinguishes:
 *  - 'absent':        marker is positively confirmed absent (lstatSync threw ENOENT AND
 *                     its parent directory or nearest existing ancestor is positively accessible).
 *  - 'present':       marker exists as a regular file.
 *  - 'indeterminate': path invalid, lstatSync threw non-ENOENT (EACCES, EPERM, EIO, etc.),
 *                     marker is not a regular file, or parent/ancestor directory is inaccessible.
 *
 * Returns safe diagnostic metadata without exposing raw filesystem paths or credentials.
 */
function inspectMarkerFile(markerPath, markerName = 'marker') {
  if (!markerPath || typeof markerPath !== 'string') {
    return {
      state: 'indeterminate',
      markerName,
      errorCode: 'MARKER_PATH_INVALID',
      diagnostic: `Unable to resolve ${markerName} location.`
    };
  }

  try {
    const st = fs.lstatSync(markerPath);
    if (!st.isFile()) {
      return {
        state: 'indeterminate',
        markerName,
        errorCode: 'MARKER_NOT_REGULAR_FILE',
        diagnostic: `${markerName} is not a regular file.`
      };
    }
    return {
      state: 'present',
      markerName,
      errorCode: null,
      diagnostic: null
    };
  } catch (statErr) {
    if (!statErr || statErr.code !== 'ENOENT') {
      const code = (statErr && statErr.code) || 'MARKER_STAT_FAILED';
      return {
        state: 'indeterminate',
        markerName,
        errorCode: code,
        diagnostic: `Unable to inspect ${markerName} (${code}).`
      };
    }
  }

  // lstatSync reported ENOENT; positively verify parent directory accessibility so an
  // inaccessible directory or filesystem error is never mistaken for marker absence.
  const parentDir = path.dirname(markerPath);
  try {
    const parentStat = fs.statSync(parentDir);
    if (!parentStat.isDirectory()) {
      return {
        state: 'indeterminate',
        markerName,
        errorCode: 'MARKER_PARENT_NOT_DIRECTORY',
        diagnostic: `Parent location for ${markerName} is not a directory.`
      };
    }
    fs.accessSync(parentDir, fs.constants.R_OK);
    const entries = fs.readdirSync(parentDir);
    const baseLower = path.basename(markerPath).toLowerCase();
    if (entries.some((entry) => String(entry).toLowerCase() === baseLower)) {
      return {
        state: 'indeterminate',
        markerName,
        errorCode: 'MARKER_DIR_ENTRY_INACCESSIBLE',
        diagnostic: `${markerName} is listed in vault directory but could not be inspected.`
      };
    }
    return {
      state: 'absent',
      markerName,
      errorCode: null,
      diagnostic: null
    };
  } catch (parentErr) {
    if (parentErr && parentErr.code === 'ENOENT') {
      // Vault directory does not exist yet (e.g. fresh install or pre-upgrade legacy install).
      // Positively verify the nearest existing ancestor directory is accessible.
      let ancestor = path.dirname(parentDir);
      const visited = new Set();
      while (ancestor && !visited.has(ancestor)) {
        visited.add(ancestor);
        try {
          const ancStat = fs.statSync(ancestor);
          if (!ancStat.isDirectory()) {
            return {
              state: 'indeterminate',
              markerName,
              errorCode: 'MARKER_ANCESTOR_NOT_DIRECTORY',
              diagnostic: `Ancestor location for ${markerName} is not a directory.`
            };
          }
          fs.accessSync(ancestor, fs.constants.R_OK);
          return {
            state: 'absent',
            markerName,
            errorCode: null,
            diagnostic: null
          };
        } catch (ancErr) {
          if (ancErr && ancErr.code === 'ENOENT') {
            const next = path.dirname(ancestor);
            if (next === ancestor) break;
            ancestor = next;
            continue;
          }
          const ancCode = (ancErr && ancErr.code) || 'MARKER_ANCESTOR_ACCESS_FAILED';
          return {
            state: 'indeterminate',
            markerName,
            errorCode: ancCode,
            diagnostic: `Unable to verify directory accessibility for ${markerName} (${ancCode}).`
          };
        }
      }
      return {
        state: 'indeterminate',
        markerName,
        errorCode: 'MARKER_ANCESTOR_UNVERIFIABLE',
        diagnostic: `Unable to verify filesystem root for ${markerName}.`
      };
    }

    const parentCode = (parentErr && parentErr.code) || 'MARKER_PARENT_ACCESS_FAILED';
    return {
      state: 'indeterminate',
      markerName,
      errorCode: parentCode,
      diagnostic: `Parent directory for ${markerName} is inaccessible (${parentCode}).`
    };
  }
}

/**
 * Inspect a single invalidation marker file path fail-closed.
 */
function inspectSingleInvalidationPath(markerPath, markerLabel) {
  const inspection = inspectMarkerFile(markerPath, markerLabel);
  if (inspection.state === 'absent') {
    return {
      state: 'absent',
      invalidated: false,
      indeterminate: false,
      corrupted: false,
      errorCode: null,
      diagnostic: null
    };
  }

  if (inspection.state === 'present') {
    try {
      const raw = fs.readFileSync(markerPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return {
          state: 'present',
          invalidated: true,
          indeterminate: false,
          corrupted: true,
          errorCode: 'VAULT_INVALIDATION_MARKER_CORRUPTED',
          diagnostic: 'Vault invalidation tombstone is malformed; credentials remain blocked fail-closed.'
        };
      }
      return {
        state: 'present',
        invalidated: true,
        indeterminate: false,
        corrupted: false,
        errorCode: null,
        diagnostic: null
      };
    } catch (readErr) {
      const isParseErr = readErr instanceof SyntaxError;
      const code = isParseErr ? 'VAULT_INVALIDATION_MARKER_CORRUPTED' : ((readErr && readErr.code) || 'VAULT_MARKER_READ_FAILED');
      return {
        state: isParseErr ? 'present' : 'indeterminate',
        invalidated: true,
        indeterminate: !isParseErr,
        corrupted: isParseErr,
        errorCode: code,
        diagnostic: isParseErr
          ? 'Vault invalidation tombstone is corrupted; credentials remain blocked fail-closed.'
          : `Unable to read vault invalidation tombstone (${code}); credentials remain blocked fail-closed.`
      };
    }
  }

  return {
    state: 'indeterminate',
    invalidated: true,
    indeterminate: true,
    corrupted: false,
    errorCode: inspection.errorCode,
    diagnostic: inspection.diagnostic
  };
}

/**
 * Inspect vault invalidation tombstone fail-closed.
 * Checks canonical `sync-state/legacy_fallback.disabled` AND (for backward compatibility with pre-R4
 * tombstones) `vault/legacy_fallback.disabled`. If EITHER is present or indeterminate, fails closed.
 */
function inspectVaultInvalidationMarker() {
  let stateMarkerPath;
  let inVaultMarkerPath;
  try {
    stateMarkerPath = getLegacySuppressionMarkerPath();
    inVaultMarkerPath = getLegacyInVaultInvalidationMarkerPath();
  } catch (pathErr) {
    const code = (pathErr && pathErr.code) || 'VAULT_MARKER_PATH_ERROR';
    return {
      state: 'indeterminate',
      invalidated: true,
      indeterminate: true,
      errorCode: code,
      diagnostic: `Unable to resolve vault invalidation tombstone location (${code}).`
    };
  }

  const primaryCheck = inspectSingleInvalidationPath(stateMarkerPath, 'vault_invalidation_marker');
  if (primaryCheck.invalidated) {
    return primaryCheck;
  }

  if (path.resolve(inVaultMarkerPath).toLowerCase() !== path.resolve(stateMarkerPath).toLowerCase()) {
    const legacyCheck = inspectSingleInvalidationPath(inVaultMarkerPath, 'vault_invalidation_marker');
    if (legacyCheck.invalidated) {
      return legacyCheck;
    }
  }

  return {
    state: 'absent',
    invalidated: false,
    indeterminate: false,
    corrupted: false,
    errorCode: null,
    diagnostic: null
  };
}

/**
 * Inspect the explicit durable migration/initialization state file (`sync-state/vault_migration_state.json`).
 * Strictly distinguishes:
 *  - 'eligible':      explicitly records `{ state: 'legacy_fallback_eligible', legacyFallbackAllowed: true }`
 *  - 'disallowed':    explicitly records initialized/disconnected state (`legacyFallbackAllowed: false`)
 *  - 'absent_fresh':  `sync-state/` directory does NOT yet exist (genuine first-time pre-upgrade host)
 *  - 'missing_state': `sync-state/` exists (already initialized) but `vault_migration_state.json` is missing -> DENY
 *  - 'indeterminate': inaccessible, unreadable, corrupted, or path error -> DENY
 */
function inspectMigrationState() {
  let stateDir;
  let migPath;
  try {
    stateDir = getExpectedSecurityStateDir();
    migPath = getMigrationStatePath();
  } catch (pathErr) {
    const code = (pathErr && pathErr.code) || 'MIGRATION_STATE_PATH_ERROR';
    return {
      status: 'indeterminate',
      legacyFallbackAllowed: false,
      errorCode: code,
      diagnostic: `Unable to resolve migration state location (${code}).`
    };
  }

  const inspection = inspectMarkerFile(migPath, 'vault_migration_state');
  if (inspection.state === 'indeterminate') {
    return {
      status: 'indeterminate',
      legacyFallbackAllowed: false,
      errorCode: inspection.errorCode,
      diagnostic: inspection.diagnostic
    };
  }

  if (inspection.state === 'present') {
    try {
      const raw = fs.readFileSync(migPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.version !== 1 ||
        typeof parsed.state !== 'string' ||
        !VALID_MIGRATION_STATES.has(parsed.state) ||
        typeof parsed.legacyFallbackAllowed !== 'boolean'
      ) {
        return {
          status: 'indeterminate',
          legacyFallbackAllowed: false,
          corrupted: true,
          errorCode: 'MIGRATION_STATE_CORRUPTED',
          diagnostic: 'Vault migration state file is malformed or contains an unsupported state; failing closed.'
        };
      }
      const expectedAllowed = parsed.state === 'legacy_fallback_eligible';
      if (parsed.legacyFallbackAllowed !== expectedAllowed) {
        return {
          status: 'indeterminate',
          legacyFallbackAllowed: false,
          corrupted: true,
          errorCode: 'MIGRATION_STATE_CONTRADICTORY',
          diagnostic: 'Vault migration state file contains contradictory state and eligibility fields; failing closed.'
        };
      }
      if (parsed.state === 'legacy_fallback_eligible') {
        return {
          status: 'eligible',
          state: parsed.state,
          legacyFallbackAllowed: true,
          errorCode: null,
          diagnostic: null
        };
      }
      return {
        status: 'disallowed',
        state: parsed.state,
        legacyFallbackAllowed: false,
        errorCode: null,
        diagnostic: null
      };
    } catch (readErr) {
      const isParseErr = readErr instanceof SyntaxError;
      const code = isParseErr ? 'MIGRATION_STATE_CORRUPTED' : ((readErr && readErr.code) || 'MIGRATION_STATE_READ_FAILED');
      return {
        status: 'indeterminate',
        legacyFallbackAllowed: false,
        corrupted: isParseErr,
        errorCode: code,
        diagnostic: isParseErr
          ? 'Vault migration state file contains invalid JSON; legacy fallback blocked fail-closed.'
          : `Unable to read vault migration state (${code}); legacy fallback blocked fail-closed.`
      };
    }
  }

  // File is positively absent. Distinguish genuinely fresh host (sync-state/ does not exist yet)
  // from an already-initialized Universal installation whose migration state file is missing!
  try {
    fs.statSync(stateDir);
    // sync-state/ already exists, yet vault_migration_state.json is missing -> missing security state -> DENY!
    return {
      status: 'missing_state',
      legacyFallbackAllowed: false,
      errorCode: 'MIGRATION_STATE_MISSING',
      diagnostic: 'Universal security state directory exists without migration eligibility state; legacy fallback denied fail-closed.'
    };
  } catch (dirErr) {
    if (dirErr && dirErr.code === 'ENOENT') {
      return {
        status: 'absent_fresh',
        legacyFallbackAllowed: false,
        errorCode: null,
        diagnostic: null
      };
    }
    const code = (dirErr && dirErr.code) || 'MIGRATION_STATE_DIR_ERROR';
    return {
      status: 'indeterminate',
      legacyFallbackAllowed: false,
      errorCode: code,
      diagnostic: `Unable to verify security state directory (${code}).`
    };
  }
}

/**
 * Atomically write the explicit durable migration/initialization state file inside `sync-state/`.
 */
function writeMigrationState({ state, legacyFallbackAllowed, reason = 'state_update' } = {}, options = {}) {
  const stateDir = resolveSecurityStateDir(options);
  const migPath = path.join(stateDir, MIGRATION_STATE_FILE);
  const tmpPath = path.join(
    stateDir,
    `.${MIGRATION_STATE_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const now = new Date().toISOString();
  const payload = JSON.stringify({
    version: 1,
    state: String(state || 'universal_initialized'),
    legacyFallbackAllowed: Boolean(legacyFallbackAllowed === true && state === 'legacy_fallback_eligible'),
    reason: String(reason || 'state_update'),
    updatedAt: now
  }, null, 2);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, migPath);
    hardenWindowsAcl(migPath, options);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
    if (!err.code) err.code = 'MIGRATION_STATE_WRITE_FAILED';
    throw err;
  }
  return true;
}

/**
 * Compute descriptor for the independent machine-level migration anchor outside BOTH `vault/`
 * and `sync-state/`.
 *
 * Production Windows:
 *   HKLM\SOFTWARE\HitzQMS\Universal\MigrationAnchor (64-bit registry view, explicit ACL:
 *   NT AUTHORITY\SYSTEM + BUILTIN\Administrators FullControl only; inheritance disabled).
 *
 * Isolated Dev / Test Windows:
 *   HKCU\Software\HitzQMS-Isolated\<hash>\MigrationAnchor or HKCU\Software\HitzQMS-Test\<hash>\MigrationAnchor
 *   (real Windows Registry + real RegistrySecurity ACLs, isolated from machine HKLM).
 */
function getMigrationAnchorDescriptor(env = process.env, options = {}) {
  const stateDir = getExpectedSecurityStateDir();
  const dataRoot = path.resolve(path.dirname(stateDir)).toLowerCase();
  const rootHash = crypto.createHash('sha256').update(dataRoot, 'utf8').digest('hex').slice(0, 16);

  if (process.platform !== 'win32') {
    const anchorDir = path.join(require('os').tmpdir(), 'hitzqms-migration-anchors');
    return {
      backend: 'file_non_win',
      filePath: path.join(anchorDir, `anchor-${rootHash}.json`),
      isProductionAnchor: false,
      mutexName: null
    };
  }

  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const isTestEnv = nodeEnv === 'test';
  const explicitTestPath = isTestEnv ? String(options.anchorRegistryPath || env.QMS_TEST_ANCHOR_REG_PATH || '').trim() : '';

  if (explicitTestPath) {
    const normalized = explicitTestPath.replace(/\//g, '\\').replace(/^HKEY_CURRENT_USER\\/i, 'HKCU\\');
    if (!/^HKCU\\Software\\HitzQMS-Test\\[A-Za-z0-9._\\-]+$/i.test(normalized) || normalized.includes('..')) {
      const err = new Error('Invalid test migration anchor registry path.');
      err.code = 'MIGRATION_ANCHOR_PATH_INVALID';
      throw err;
    }
    const subKey = normalized.slice('HKCU\\'.length);
    const keyHash = crypto.createHash('sha256').update(subKey.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
    return {
      backend: 'windows_registry',
      hive: 'CurrentUser',
      regExeHive: 'HKCU',
      subKey,
      parentKey: 'Software',
      fullPath: `HKCU\\${subKey}`,
      isProductionAnchor: false,
      mutexName: `Local\\HitzQMS-MigrationAnchor-${keyHash}`
    };
  }

  if (isIsolatedBranchDev(env)) {
    const subKey = `${MIGRATION_ANCHOR_ISOLATED_PREFIX}${rootHash}\\MigrationAnchor`;
    return {
      backend: 'windows_registry',
      hive: 'CurrentUser',
      regExeHive: 'HKCU',
      subKey,
      parentKey: 'Software',
      fullPath: `HKCU\\${subKey}`,
      isProductionAnchor: false,
      mutexName: `Local\\HitzQMS-MigrationAnchor-${rootHash}`
    };
  }

  if (isTestEnv) {
    const subKey = `${MIGRATION_ANCHOR_TEST_PREFIX}${rootHash}\\MigrationAnchor`;
    return {
      backend: 'windows_registry',
      hive: 'CurrentUser',
      regExeHive: 'HKCU',
      subKey,
      parentKey: 'Software',
      fullPath: `HKCU\\${subKey}`,
      isProductionAnchor: false,
      mutexName: `Local\\HitzQMS-MigrationAnchor-${rootHash}`
    };
  }

  return {
    backend: 'windows_registry',
    hive: 'LocalMachine',
    regExeHive: 'HKLM',
    subKey: MIGRATION_ANCHOR_PROD_SUBKEY,
    parentKey: 'SOFTWARE',
    fullPath: `HKLM\\${MIGRATION_ANCHOR_PROD_SUBKEY}`,
    isProductionAnchor: true,
    mutexName: 'Global\\HitzQMS-MigrationAnchor-Universal'
  };
}

/**
 * Parse a strict positive integer from a Windows Registry DWORD value
 * (supports `0x...` hex from `reg.exe` and decimal integers from .NET/JSON).
 * Returns null for missing, negative, zero, floating-point, or malformed values.
 */
function parseStrictRegistryPositiveInt(rawVal) {
  if (typeof rawVal === 'number') {
    return Number.isInteger(rawVal) && rawVal >= 1 && rawVal <= 2147483647 ? rawVal : null;
  }
  if (typeof rawVal !== 'string') return null;
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  let num = NaN;
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    num = parseInt(trimmed, 16);
  } else if (/^\d+$/.test(trimmed)) {
    num = parseInt(trimmed, 10);
  } else {
    return null;
  }
  return Number.isSafeInteger(num) && num >= 1 && num <= 2147483647 ? num : null;
}

/**
 * Normalize `reg.exe` value type labels (`REG_SZ`, `REG_DWORD`, ...) into .NET RegistryValueKind names.
 */
function mapRegExeTypeToKind(regType) {
  switch (String(regType || '').trim().toUpperCase()) {
    case 'REG_SZ': return 'String';
    case 'REG_DWORD': return 'DWord';
    case 'REG_QWORD': return 'QWord';
    case 'REG_EXPAND_SZ': return 'ExpandString';
    case 'REG_MULTI_SZ': return 'MultiString';
    case 'REG_BINARY': return 'Binary';
    default: return String(regType || 'Unknown');
  }
}

/**
 * Closed migration anchor JSON schema (exact ordinal property names, no unknown extensions):
 *  - Required (4): `version`, `sequence`, `state`, `legacyFallbackAllowed`
 *  - Optional canonical metadata written by both Registry & file writers (2): `reason` (string), `updatedAt` (string)
 */
const ANCHOR_REQUIRED_JSON_PROPERTIES = ['version', 'sequence', 'state', 'legacyFallbackAllowed'];
const ANCHOR_OPTIONAL_JSON_PROPERTIES = ['reason', 'updatedAt'];
const ANCHOR_ALLOWED_JSON_PROPERTIES = new Set([
  ...ANCHOR_REQUIRED_JSON_PROPERTIES,
  ...ANCHOR_OPTIONAL_JSON_PROPERTIES
]);

function isJsonWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

/**
 * Strictly enumerate top-level JSON object property names from raw JSON text so exact duplicate
 * or case-variant property names cannot be silently collapsed by JSON.parse.
 */
function extractStrictTopLevelJsonKeys(jsonStr) {
  if (typeof jsonStr !== 'string' || jsonStr.length === 0) return null;
  const len = jsonStr.length;
  let i = 0;
  while (i < len && isJsonWhitespace(jsonStr[i])) i++;
  if (i >= len || jsonStr[i] !== '{') return null;
  i++;
  const keys = [];
  let expectFirst = true;
  while (true) {
    while (i < len && isJsonWhitespace(jsonStr[i])) i++;
    if (i >= len) return null;
    if (jsonStr[i] === '}') {
      i++;
      break;
    }
    if (!expectFirst) {
      if (jsonStr[i] !== ',') return null;
      i++;
      while (i < len && isJsonWhitespace(jsonStr[i])) i++;
      if (i >= len) return null;
    }
    expectFirst = false;
    if (jsonStr[i] !== '"') return null;
    const start = i;
    i++;
    let hasEsc = false;
    let closed = false;
    let end = -1;
    while (i < len) {
      const ch = jsonStr[i];
      if (ch === '\\') {
        hasEsc = true;
        i += 2;
        continue;
      }
      if (ch === '"') {
        end = i;
        i++;
        closed = true;
        break;
      }
      i++;
    }
    if (!closed) return null;
    if (hasEsc) {
      try {
        const decoded = JSON.parse(jsonStr.slice(start, end + 1));
        if (typeof decoded !== 'string') return null;
        keys.push(decoded);
      } catch (_) {
        return null;
      }
    } else {
      keys.push(jsonStr.slice(start + 1, end));
    }
    while (i < len && isJsonWhitespace(jsonStr[i])) i++;
    if (i >= len || jsonStr[i] !== ':') return null;
    i++;
    while (i < len && isJsonWhitespace(jsonStr[i])) i++;
    if (i >= len) return null;
    const valCh = jsonStr[i];
    if (valCh === '"') {
      i++;
      let vClosed = false;
      while (i < len) {
        const ch = jsonStr[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') { i++; vClosed = true; break; }
        i++;
      }
      if (!vClosed) return null;
    } else if (valCh === '{' || valCh === '[') {
      let depth = 0;
      while (i < len) {
        const ch = jsonStr[i];
        if (ch === '"') {
          i++;
          let sClosed = false;
          while (i < len) {
            const sc = jsonStr[i];
            if (sc === '\\') { i += 2; continue; }
            if (sc === '"') { i++; sClosed = true; break; }
            i++;
          }
          if (!sClosed) return null;
          continue;
        }
        if (ch === '{' || ch === '[') { depth++; i++; continue; }
        if (ch === '}' || ch === ']') {
          depth--;
          i++;
          if (depth === 0) break;
          continue;
        }
        i++;
      }
      if (depth !== 0) return null;
    } else {
      const startVal = i;
      while (i < len && jsonStr[i] !== ',' && jsonStr[i] !== '}' && !isJsonWhitespace(jsonStr[i])) {
        i++;
      }
      if (i === startVal) return null;
    }
  }
  while (i < len && isJsonWhitespace(jsonStr[i])) i++;
  if (i !== len) return null;
  return keys;
}

/**
 * Strictly validate parsed independent migration anchor values AND every Registry mirror/type:
 *  - Version (DWord === 1)
 *  - Sequence (DWord >= 1, positive integer matching payload.sequence)
 *  - State (String matching payload.state in VALID_MIGRATION_STATES)
 *  - LegacyFallbackAllowed (String '1'|'0' matching payload.legacyFallbackAllowed)
 *  - AnchorPayload (String valid JSON object matching all mirrors)
 *
 * Missing, malformed, unsupported, wrong-type, or contradictory values ALWAYS return indeterminate.
 */
function validateParsedAnchorRecord({
  payloadRaw,
  payloadKind = null,
  stateScalar = null,
  stateKind = null,
  allowScalar = null,
  allowKind = null,
  versionScalar = null,
  versionKind = null,
  sequenceScalar = null,
  sequenceKind = null,
  requireAllMirrors = true
} = {}) {
  const fail = (errorCode, diagnostic) => ({
    status: 'indeterminate',
    state: null,
    legacyFallbackAllowed: false,
    corrupted: true,
    errorCode,
    diagnostic
  });

  if (requireAllMirrors) {
    if (
      payloadRaw === null || payloadRaw === undefined || payloadKind === null ||
      stateScalar === null || stateScalar === undefined || stateKind === null ||
      allowScalar === null || allowScalar === undefined || allowKind === null ||
      versionScalar === null || versionScalar === undefined || versionKind === null ||
      sequenceScalar === null || sequenceScalar === undefined || sequenceKind === null
    ) {
      return fail(
        'MIGRATION_ANCHOR_INCOMPLETE',
        'Independent migration anchor is missing one or more required Registry mirror values; failing closed.'
      );
    }

    if (
      payloadKind !== 'String' ||
      stateKind !== 'String' ||
      allowKind !== 'String' ||
      versionKind !== 'DWord' ||
      sequenceKind !== 'DWord'
    ) {
      return fail(
        'MIGRATION_ANCHOR_CORRUPTED',
        'Independent migration anchor contains invalid or unsupported Registry value type(s); failing closed.'
      );
    }

    if (
      String(payloadRaw).trim() === '' ||
      String(stateScalar).trim() === '' ||
      String(allowScalar).trim() === '' ||
      String(versionScalar).trim() === '' ||
      String(sequenceScalar).trim() === ''
    ) {
      return fail(
        'MIGRATION_ANCHOR_INCOMPLETE',
        'Independent migration anchor contains one or more empty Registry mirror values; failing closed.'
      );
    }
  } else if (!payloadRaw || typeof payloadRaw !== 'string' || !payloadRaw.trim()) {
    return fail(
      'MIGRATION_ANCHOR_CORRUPTED',
      'Independent migration anchor payload is missing or empty; failing closed.'
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(payloadRaw);
  } catch (_) {
    return fail(
      'MIGRATION_ANCHOR_CORRUPTED',
      'Independent migration anchor contains invalid JSON; failing closed.'
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail(
      'MIGRATION_ANCHOR_CORRUPTED',
      'Independent migration anchor schema, version, or sequence is invalid; failing closed.'
    );
  }

  const rawKeys = extractStrictTopLevelJsonKeys(payloadRaw);
  if (!rawKeys) {
    return fail(
      'MIGRATION_ANCHOR_CORRUPTED',
      'Independent migration anchor JSON properties could not be strictly enumerated; failing closed.'
    );
  }
  const seenExact = new Set();
  for (const key of rawKeys) {
    if (seenExact.has(key)) {
      return fail(
        'MIGRATION_ANCHOR_CORRUPTED',
        'Independent migration anchor contains duplicate JSON property names; failing closed.'
      );
    }
    if (!ANCHOR_ALLOWED_JSON_PROPERTIES.has(key)) {
      return fail(
        'MIGRATION_ANCHOR_CORRUPTED',
        'Independent migration anchor contains unexpected or invalidly cased JSON property name; failing closed.'
      );
    }
    seenExact.add(key);
  }
  const parsedKeys = Object.keys(parsed);
  if (
    parsedKeys.length !== seenExact.size ||
    !parsedKeys.every((k) => ANCHOR_ALLOWED_JSON_PROPERTIES.has(k) && seenExact.has(k)) ||
    !ANCHOR_REQUIRED_JSON_PROPERTIES.every((reqName) => seenExact.has(reqName) && Object.prototype.hasOwnProperty.call(parsed, reqName))
  ) {
    return fail(
      'MIGRATION_ANCHOR_CORRUPTED',
      'Independent migration anchor is missing required fields or contains unsupported properties; failing closed.'
    );
  }
  for (const optName of ANCHOR_OPTIONAL_JSON_PROPERTIES) {
    if (Object.prototype.hasOwnProperty.call(parsed, optName) && typeof parsed[optName] !== 'string') {
      return fail(
        'MIGRATION_ANCHOR_CORRUPTED',
        'Independent migration anchor optional metadata field must be a string; failing closed.'
      );
    }
  }

  if (
    parsed.version !== 1 ||
    !Number.isSafeInteger(parsed.sequence) ||
    parsed.sequence < 1 ||
    parsed.sequence > 2147483647 ||
    typeof parsed.state !== 'string' ||
    !VALID_MIGRATION_STATES.has(parsed.state) ||
    typeof parsed.legacyFallbackAllowed !== 'boolean'
  ) {
    return fail(
      'MIGRATION_ANCHOR_CORRUPTED',
      'Independent migration anchor schema, version, or sequence is invalid; failing closed.'
    );
  }

  const expectedAllowed = parsed.state === 'legacy_fallback_eligible';
  if (parsed.legacyFallbackAllowed !== expectedAllowed) {
    return fail(
      'MIGRATION_ANCHOR_CONTRADICTORY',
      'Independent migration anchor contains contradictory state and eligibility fields; failing closed.'
    );
  }

  if (requireAllMirrors || (versionScalar !== null && versionScalar !== undefined)) {
    const verInt = parseStrictRegistryPositiveInt(versionScalar);
    if (verInt !== 1 || verInt !== parsed.version) {
      return fail(
        'MIGRATION_ANCHOR_CONTRADICTORY',
        'Independent migration anchor Version mirror is invalid or contradicts canonical payload; failing closed.'
      );
    }
  }

  if (requireAllMirrors || (sequenceScalar !== null && sequenceScalar !== undefined)) {
    const seqInt = parseStrictRegistryPositiveInt(sequenceScalar);
    if (seqInt === null || seqInt !== parsed.sequence) {
      return fail(
        'MIGRATION_ANCHOR_CONTRADICTORY',
        'Independent migration anchor Sequence mirror is invalid or contradicts canonical payload; failing closed.'
      );
    }
  }

  if (requireAllMirrors || (stateScalar !== null && stateScalar !== undefined)) {
    if (String(stateScalar).trim() !== parsed.state) {
      return fail(
        'MIGRATION_ANCHOR_CONTRADICTORY',
        'Independent migration anchor State mirror contradicts canonical payload; failing closed.'
      );
    }
  }

  if (requireAllMirrors || (allowScalar !== null && allowScalar !== undefined)) {
    const expectedScalar = expectedAllowed ? '1' : '0';
    if (String(allowScalar).trim() !== expectedScalar) {
      return fail(
        'MIGRATION_ANCHOR_CONTRADICTORY',
        'Independent migration anchor LegacyFallbackAllowed mirror contradicts canonical payload; failing closed.'
      );
    }
  }

  if (parsed.state === 'legacy_fallback_eligible') {
    return {
      status: 'eligible',
      state: 'legacy_fallback_eligible',
      legacyFallbackAllowed: true,
      version: parsed.version,
      sequence: parsed.sequence,
      updatedAt: parsed.updatedAt || null,
      corrupted: false,
      errorCode: null,
      diagnostic: null
    };
  }

  return {
    status: 'disallowed',
    state: parsed.state,
    legacyFallbackAllowed: false,
    version: parsed.version,
    sequence: parsed.sequence,
    updatedAt: parsed.updatedAt || null,
    corrupted: false,
    errorCode: null,
    diagnostic: null
  };
}

/**
 * Fast-path Windows Registry query via native reg.exe (used only when exit code === 0).
 * Captures ALL 5 required mirrors and their exact Registry value types.
 * Non-zero exit codes always fall back to typed .NET RegistryKey inspection via PowerShell
 * so missing vs access-denied detection is 100% language-independent.
 */
function tryReadWindowsRegistryAnchorFast(descriptor) {
  try {
    const regExe = getRegExe();
    const out = execFileSync(regExe, ['query', descriptor.fullPath, '/reg:64'], {
      env: getScrubbedChildEnv(),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000
    });
    let payloadRaw = null;
    let payloadKind = null;
    let stateScalar = null;
    let stateKind = null;
    let allowScalar = null;
    let allowKind = null;
    let versionScalar = null;
    let versionKind = null;
    let sequenceScalar = null;
    let sequenceKind = null;
    for (const line of String(out || '').split(/\r?\n/)) {
      const m = line.match(/^\s{4}(\S+)\s+(REG_\S+)\s{4}(.*)$/);
      if (!m) continue;
      const [, name, regType, val] = m;
      const kind = mapRegExeTypeToKind(regType);
      if (name === 'AnchorPayload') { payloadRaw = val; payloadKind = kind; }
      else if (name === 'State') { stateScalar = val; stateKind = kind; }
      else if (name === 'LegacyFallbackAllowed') { allowScalar = val; allowKind = kind; }
      else if (name === 'Version') { versionScalar = val; versionKind = kind; }
      else if (name === 'Sequence') { sequenceScalar = val; sequenceKind = kind; }
    }
    return {
      hit: true,
      payloadRaw,
      payloadKind,
      stateScalar,
      stateKind,
      allowScalar,
      allowKind,
      versionScalar,
      versionKind,
      sequenceScalar,
      sequenceKind,
      requireAllMirrors: true
    };
  } catch (_) {
    return { hit: false };
  }
}

/**
 * Inspect the independent machine-level migration anchor fail-closed.
 * Returns:
 *  - status: 'eligible' | 'disallowed' | 'absent' | 'indeterminate'
 *  - state:  'legacy_fallback_eligible' | 'universal_initialized' | 'disconnected' | null
 */
function inspectMigrationAnchor(env = process.env, options = {}) {
  let descriptor;
  try {
    descriptor = getMigrationAnchorDescriptor(env, options);
  } catch (descErr) {
    const code = (descErr && descErr.code) || 'MIGRATION_ANCHOR_PATH_ERROR';
    return {
      status: 'indeterminate',
      state: null,
      legacyFallbackAllowed: false,
      corrupted: false,
      errorCode: code,
      diagnostic: `Unable to resolve independent migration anchor location (${code}).`
    };
  }

  if (descriptor.backend === 'file_non_win') {
    const inspection = inspectMarkerFile(descriptor.filePath, 'migration_anchor');
    if (inspection.state === 'absent') {
      return {
        status: 'absent',
        state: null,
        legacyFallbackAllowed: false,
        corrupted: false,
        errorCode: null,
        diagnostic: null
      };
    }
    if (inspection.state === 'indeterminate') {
      return {
        status: 'indeterminate',
        state: null,
        legacyFallbackAllowed: false,
        corrupted: false,
        errorCode: inspection.errorCode,
        diagnostic: inspection.diagnostic
      };
    }
    try {
      const raw = fs.readFileSync(descriptor.filePath, 'utf8');
      return validateParsedAnchorRecord({ payloadRaw: raw, requireAllMirrors: false });
    } catch (readErr) {
      return {
        status: 'indeterminate',
        state: null,
        legacyFallbackAllowed: false,
        corrupted: false,
        errorCode: (readErr && readErr.code) || 'MIGRATION_ANCHOR_READ_FAILED',
        diagnostic: `Unable to read independent migration anchor (${(readErr && readErr.code) || 'READ_FAILED'}).`
      };
    }
  }

  // Fast path: reg.exe exit 0 -> key exists & readable
  const fast = tryReadWindowsRegistryAnchorFast(descriptor);
  if (fast.hit) {
    return validateParsedAnchorRecord(fast);
  }

  // Language-independent typed .NET RegistryKey check via PowerShell
  try {
    const exe = getPowerShellExe();
    const input = JSON.stringify({
      hive: descriptor.hive,
      subKey: descriptor.subKey,
      parentKey: descriptor.parentKey
    });
    const out = execFileSync(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', REG_READ_ANCHOR_SCRIPT],
      {
        env: getScrubbedChildEnv(),
        input,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 10000
      }
    );
    const parsed = JSON.parse(String(out || '').trim());
    if (!parsed || typeof parsed !== 'object') {
      return {
        status: 'indeterminate',
        state: null,
        legacyFallbackAllowed: false,
        corrupted: false,
        errorCode: 'MIGRATION_ANCHOR_READ_FAILED',
        diagnostic: 'Unexpected empty response inspecting independent migration anchor.'
      };
    }
    if (parsed.status === 'absent') {
      return {
        status: 'absent',
        state: null,
        legacyFallbackAllowed: false,
        corrupted: false,
        errorCode: null,
        diagnostic: null
      };
    }
    if (parsed.status === 'present') {
      return validateParsedAnchorRecord({
        payloadRaw: parsed.payload,
        payloadKind: parsed.payloadKind,
        stateScalar: parsed.state,
        stateKind: parsed.stateKind,
        allowScalar: parsed.legacyFallbackAllowed,
        allowKind: parsed.legacyFallbackAllowedKind,
        versionScalar: parsed.version,
        versionKind: parsed.versionKind,
        sequenceScalar: parsed.sequence,
        sequenceKind: parsed.sequenceKind,
        requireAllMirrors: true
      });
    }
    return {
      status: 'indeterminate',
      state: null,
      legacyFallbackAllowed: false,
      corrupted: false,
      errorCode: parsed.errorCode || 'MIGRATION_ANCHOR_READ_FAILED',
      diagnostic: parsed.diagnostic || 'Unable to verify independent migration anchor state.'
    };
  } catch (err) {
    return {
      status: 'indeterminate',
      state: null,
      legacyFallbackAllowed: false,
      corrupted: false,
      errorCode: (err && err.code) || 'MIGRATION_ANCHOR_READ_FAILED',
      diagnostic: 'Unable to query independent migration anchor in Windows Registry; failing closed.'
    };
  }
}

/**
 * Fail-closed file-backed migration anchor writer used on non-Windows platforms.
 * Uses explicit `inspectPathPresence()` so dangling symlinks, non-regular files,
 * and inaccessible/indeterminate paths are never mistaken for absence or overwritten.
 */
function writeFileMigrationAnchor(
  filePath,
  { state, legacyFallbackAllowed, reason = 'state_update', updatedAt = new Date().toISOString() } = {},
  createIfAbsentOnly = false
) {
  const normalizedState = String(state || '').trim();
  if (!VALID_MIGRATION_STATES.has(normalizedState)) {
    const err = new Error(`Invalid migration anchor state '${normalizedState}'.`);
    err.code = 'MIGRATION_ANCHOR_INVALID_STATE';
    throw err;
  }
  const allowBool = Boolean(legacyFallbackAllowed === true && normalizedState === 'legacy_fallback_eligible');

  const existingInspection = inspectPathPresence(filePath, 'migration_anchor');
  if (existingInspection.state === 'indeterminate') {
    const err = new Error(
      existingInspection.diagnostic || 'Unable to inspect existing file migration anchor; refusing to bootstrap or overwrite fail-closed.'
    );
    err.code = existingInspection.errorCode || 'MIGRATION_ANCHOR_INSPECTION_FAILED';
    throw err;
  }

  let nextSeq = 1;
  if (existingInspection.state === 'present') {
    if (!existingInspection.isFile) {
      const err = new Error(
        existingInspection.isSymbolicLink
          ? 'Existing file migration anchor path is a symbolic link (including dangling symlink); refusing to bootstrap or overwrite fail-closed.'
          : 'Existing file migration anchor path is not a regular file; refusing to bootstrap or overwrite fail-closed.'
      );
      err.code = 'MIGRATION_ANCHOR_CORRUPTED';
      throw err;
    }

    let existingRaw;
    try {
      existingRaw = fs.readFileSync(filePath, 'utf8');
    } catch (readErr) {
      const err = new Error(`Unable to read existing file migration anchor (${(readErr && readErr.code) || 'READ_FAILED'}); refusing to overwrite fail-closed.`);
      err.code = (readErr && readErr.code) || 'MIGRATION_ANCHOR_READ_FAILED';
      throw err;
    }

    const validated = validateParsedAnchorRecord({ payloadRaw: existingRaw, requireAllMirrors: false });
    if (validated.status === 'indeterminate') {
      const err = new Error(validated.diagnostic || 'Existing migration anchor is corrupted; refusing to overwrite.');
      err.code = validated.errorCode || 'MIGRATION_ANCHOR_CORRUPTED';
      throw err;
    }
    if (createIfAbsentOnly) {
      return { written: false, existing: true, sequence: validated.sequence, anchor: validated };
    }
    if (normalizedState === 'legacy_fallback_eligible' && (validated.state === 'universal_initialized' || validated.state === 'disconnected')) {
      const err = new Error('Refusing to downgrade migration anchor back to legacy_fallback_eligible.');
      err.code = 'MIGRATION_ANCHOR_DOWNGRADE_FORBIDDEN';
      throw err;
    }
    if (validated.sequence >= 2147483647) {
      const err = new Error('Existing migration anchor sequence reached maximum 32-bit integer value; refusing to overflow.');
      err.code = 'MIGRATION_ANCHOR_SEQUENCE_OVERFLOW';
      throw err;
    }
    nextSeq = validated.sequence + 1;
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const payload = JSON.stringify({
    version: 1,
    state: normalizedState,
    legacyFallbackAllowed: allowBool,
    reason: String(reason || 'state_update'),
    sequence: nextSeq,
    updatedAt: String(updatedAt || new Date().toISOString())
  });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (writeErr) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    if (!writeErr.code) writeErr.code = 'MIGRATION_ANCHOR_WRITE_FAILED';
    throw writeErr;
  }
  return {
    written: true,
    existing: false,
    sequence: nextSeq,
    anchor: validateParsedAnchorRecord({ payloadRaw: payload, requireAllMirrors: false })
  };
}

/**
 * Atomically persist the independent machine-level migration anchor with OS Mutex
 * concurrency protection and explicit Windows RegistrySecurity ACL hardening.
 */
function writeMigrationAnchorInternal(
  { state, legacyFallbackAllowed, reason = 'state_update' } = {},
  options = {},
  createIfAbsentOnly = false
) {
  const normalizedState = String(state || '').trim();
  if (!VALID_MIGRATION_STATES.has(normalizedState)) {
    const err = new Error(`Invalid migration anchor state '${normalizedState}'.`);
    err.code = 'MIGRATION_ANCHOR_INVALID_STATE';
    throw err;
  }
  const allowBool = Boolean(legacyFallbackAllowed === true && normalizedState === 'legacy_fallback_eligible');
  const descriptor = getMigrationAnchorDescriptor(process.env, options);

  if (options.forceProduction === true || descriptor.isProductionAnchor) {
    assertSystemVaultOwner({ ...options, vaultDir: getExpectedSecurityStateDir() });
  }

  const now = new Date().toISOString();

  if (descriptor.backend === 'file_non_win') {
    return writeFileMigrationAnchor(
      descriptor.filePath,
      { state: normalizedState, legacyFallbackAllowed: allowBool, reason, updatedAt: now },
      createIfAbsentOnly
    );
  }

  const exe = getPowerShellExe();
  const input = JSON.stringify({
    hive: descriptor.hive,
    subKey: descriptor.subKey,
    mutexName: descriptor.mutexName,
    createIfAbsentOnly: Boolean(createIfAbsentOnly),
    hardenProdAcl: Boolean(descriptor.isProductionAnchor),
    state: normalizedState,
    legacyFallbackAllowed: allowBool,
    reason: String(reason || 'state_update'),
    updatedAt: now
  });

  let out;
  try {
    out = execFileSync(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', REG_WRITE_ANCHOR_SCRIPT],
      {
        env: getScrubbedChildEnv(),
        input,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15000
      }
    );
  } catch (execErr) {
    const err = new Error(`Failed to execute migration anchor registry writer (${execErr.message}).`);
    err.code = execErr.code || 'MIGRATION_ANCHOR_WRITE_FAILED';
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(String(out || '').trim());
  } catch (_) {
    const err = new Error('Migration anchor registry writer returned an invalid response.');
    err.code = 'MIGRATION_ANCHOR_WRITE_FAILED';
    throw err;
  }

  if (!parsed || parsed.ok !== true) {
    const err = new Error((parsed && parsed.diagnostic) || 'Failed to persist independent migration anchor.');
    err.code = (parsed && parsed.errorCode) || 'MIGRATION_ANCHOR_WRITE_FAILED';
    throw err;
  }

  const validatedOut = validateParsedAnchorRecord({
    payloadRaw: parsed.payload,
    payloadKind: parsed.payloadKind,
    stateScalar: parsed.state,
    stateKind: parsed.stateKind,
    allowScalar: parsed.legacyFallbackAllowed,
    allowKind: parsed.legacyFallbackAllowedKind,
    versionScalar: parsed.version,
    versionKind: parsed.versionKind,
    sequenceScalar: parsed.sequence,
    sequenceKind: parsed.sequenceKind,
    requireAllMirrors: true
  });

  if (validatedOut.status === 'indeterminate') {
    const err = new Error(validatedOut.diagnostic || 'Migration anchor validation failed after Registry operation.');
    err.code = validatedOut.errorCode || 'MIGRATION_ANCHOR_CORRUPTED';
    throw err;
  }

  if (parsed.existing === true) {
    return {
      written: false,
      existing: true,
      sequence: validatedOut.sequence,
      anchor: validatedOut
    };
  }

  return {
    written: true,
    existing: false,
    sequence: validatedOut.sequence,
    anchor: validatedOut
  };
}

function writeMigrationAnchor(stateObj, options = {}) {
  return writeMigrationAnchorInternal(stateObj, options, false);
}

function bootstrapMigrationAnchorIfAbsent(stateObj, options = {}) {
  return writeMigrationAnchorInternal(stateObj, options, true);
}

/**
 * Test-only cleanup helper to remove temporary HKCU\Software\HitzQMS-Test\* or
 * HKCU\Software\HitzQMS-Isolated\* keys created during isolated test suites.
 * Strictly refuses execution outside NODE_ENV=test or on HKLM.
 */
function deleteTestMigrationAnchorForTest(options = {}) {
  if (String(process.env.NODE_ENV || '').trim().toLowerCase() !== 'test') {
    throw new Error('deleteTestMigrationAnchorForTest is forbidden outside NODE_ENV=test');
  }
  const descriptor = getMigrationAnchorDescriptor(process.env, options);
  if (descriptor.backend === 'file_non_win') {
    const fileState = inspectPathPresence(descriptor.filePath, 'test_migration_anchor');
    if (fileState.state === 'present') {
      fs.unlinkSync(descriptor.filePath);
    } else if (fileState.state === 'indeterminate') {
      const err = new Error(fileState.diagnostic || 'Unable to inspect non-Windows test migration anchor for cleanup.');
      err.code = fileState.errorCode || 'MIGRATION_ANCHOR_DELETE_FAILED';
      throw err;
    }
    return true;
  }
  if (descriptor.hive !== 'CurrentUser' || descriptor.isProductionAnchor) {
    throw new Error('Refusing to delete non-test HKLM migration anchor');
  }
  const exe = getPowerShellExe();
  execFileSync(
    exe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', REG_DELETE_TEST_ANCHOR_SCRIPT],
    {
      env: getScrubbedChildEnv(),
      input: JSON.stringify({ subKey: descriptor.subKey }),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000
    }
  );
  return true;
}

/**
 * Strictly validate an untouched legacy DPAPI credential file before allowing a controlled
 * one-time R4-to-R5 legacy_fallback_eligible anchor migration.
 * Never mutates, moves, or deletes the legacy file.
 */
function validateLegacyCredentialFileForMigration(legacyPath, env = process.env, options = {}) {
  if (!legacyPath || typeof legacyPath !== 'string') {
    return { valid: false, errorCode: 'LEGACY_CREDENTIAL_MISSING', diagnostic: 'Legacy credential file path unavailable.' };
  }
  try {
    const st = fs.lstatSync(legacyPath);
    if (!st.isFile()) {
      return { valid: false, errorCode: 'LEGACY_CREDENTIAL_INVALID', diagnostic: 'Legacy credential path is not a regular file.' };
    }
  } catch (statErr) {
    return {
      valid: false,
      errorCode: (statErr && statErr.code === 'ENOENT') ? 'LEGACY_CREDENTIAL_MISSING' : ((statErr && statErr.code) || 'LEGACY_CREDENTIAL_UNREADABLE'),
      diagnostic: 'Legacy credential file does not exist or cannot be inspected.'
    };
  }

  let envelope;
  try {
    const raw = fs.readFileSync(legacyPath, 'utf8');
    envelope = JSON.parse(raw);
  } catch (_) {
    return { valid: false, errorCode: 'LEGACY_CREDENTIAL_CORRUPTED', diagnostic: 'Legacy credential file is corrupted or unreadable JSON.' };
  }

  if (!envelope || typeof envelope !== 'object' || !envelope.ciphertext) {
    return { valid: false, errorCode: 'LEGACY_CREDENTIAL_CORRUPTED', diagnostic: 'Legacy credential envelope is invalid.' };
  }

  const isWindows = process.platform === 'win32';
  const legacyDir = path.dirname(legacyPath);
  const isProd = options.forceProduction === true || isProductionVaultContext(env, legacyDir);

  if ((isWindows || isProd) && envelope.mode !== 'windows_dpapi') {
    return { valid: false, errorCode: 'VAULT_DOWNGRADE_REJECTED', diagnostic: 'Legacy credential envelope mode is rejected.' };
  }
  if (envelope.scope && envelope.scope !== 'CurrentUser') {
    return { valid: false, errorCode: 'VAULT_SCOPE_VIOLATION', diagnostic: 'Legacy credential envelope scope is rejected.' };
  }

  try {
    const decrypted = envelope.mode === 'windows_dpapi'
      ? dpapiUnprotect(envelope.ciphertext, 'CurrentUser')
      : (!isWindows && !isProd && envelope.mode === 'dev_vault_aes256_gcm'
        ? fallbackUnprotect(envelope.ciphertext, legacyDir)
        : null);
    if (!decrypted) {
      return { valid: false, errorCode: 'LEGACY_CREDENTIAL_UNSUPPORTED_MODE', diagnostic: 'Unsupported legacy credential protection mode.' };
    }
    const creds = JSON.parse(decrypted);
    validateCredentialPayload(creds, options);
    return { valid: true, errorCode: null, diagnostic: null };
  } catch (err) {
    return {
      valid: false,
      errorCode: (err && err.code) || 'LEGACY_CREDENTIAL_INVALID',
      diagnostic: 'Legacy credential file failed decryption or payload validation.'
    };
  }
}

/**
 * Controlled, one-time R4-to-R5 migration when the independent Registry anchor is positively
 * absent while trustworthy R4 `sync-state/` (or a valid pre-R5 invalidation tombstone) exists.
 *
 * All transitions serialize through `bootstrapMigrationAnchorIfAbsent()` using the exact same
 * Windows Registry OS Mutex as `clearCredentials()` so a concurrent disconnect can never be
 * downgraded or overwritten.
 */
function attemptControlledR4ToR5AnchorMigration(env, options, { invState, fsMig }) {
  let primaryDir;
  let primaryPath;
  try {
    primaryDir = getExpectedVaultDir();
    primaryPath = path.join(primaryDir, VAULT_FILE_NAME);
  } catch (pathErr) {
    return {
      status: 'indeterminate',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'migration_anchor_indeterminate',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
      fsMigration: fsMig,
      invState,
      errorCode: (pathErr && pathErr.code) || 'VAULT_PATH_RESOLUTION_FAILED',
      diagnostic: 'Unable to resolve vault directory during R4-to-R5 migration; failing closed.'
    };
  }

  // Case A: Disconnected R4 installation (valid invalidation tombstone OR valid fs `disconnected`).
  // Contradictory tombstone + active/eligible fsMig MUST fail closed without bootstrapping!
  const hasValidTombstone = Boolean(invState.invalidated && !invState.indeterminate && !invState.corrupted);
  const hasCorruptedTombstone = Boolean(invState.invalidated && (invState.indeterminate || invState.corrupted));
  if (hasCorruptedTombstone) {
    return {
      status: 'indeterminate',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'vault_invalidation_indeterminate',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
      fsMigration: fsMig,
      invState,
      errorCode: invState.errorCode || 'VAULT_INVALIDATION_MARKER_CORRUPTED',
      diagnostic: invState.diagnostic || 'Corrupted invalidation tombstone prevents R4-to-R5 migration; failing closed.'
    };
  }

  const fsSaysDisconnected = fsMig.status === 'disallowed' && fsMig.state === 'disconnected';
  const fsSaysActiveOrEligible =
    fsMig.status === 'eligible' ||
    (fsMig.status === 'disallowed' && fsMig.state === 'universal_initialized');

  if (hasValidTombstone && fsSaysActiveOrEligible) {
    return {
      status: 'contradictory',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'migration_state_contradictory',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
      fsMigration: fsMig,
      invState,
      errorCode: 'MIGRATION_STATE_CONTRADICTORY',
      diagnostic: 'Invalidation tombstone contradicts R4 filesystem migration state; failing closed.'
    };
  }

  if (hasValidTombstone || fsSaysDisconnected) {
    try {
      const boot = bootstrapMigrationAnchorIfAbsent({
        state: 'disconnected',
        legacyFallbackAllowed: false,
        reason: 'r4_to_r5_migration_disconnected'
      }, options);
      if (!boot || !boot.anchor || boot.anchor.status === 'indeterminate') {
        return {
          status: 'indeterminate',
          invalidated: true,
          indeterminate: true,
          workerBlocked: true,
          blockReason: 'migration_anchor_indeterminate',
          allowPrimary: false,
          allowLegacyFallback: false,
          legacySuppressed: true,
          anchor: (boot && boot.anchor) || null,
          fsMigration: fsMig,
          invState,
          errorCode: (boot && boot.anchor && boot.anchor.errorCode) || 'MIGRATION_ANCHOR_INDETERMINATE',
          diagnostic: (boot && boot.anchor && boot.anchor.diagnostic) || 'R4-to-R5 disconnected anchor migration returned indeterminate state.'
        };
      }
      return {
        status: 'disconnected',
        invalidated: true,
        indeterminate: false,
        workerBlocked: true,
        blockReason: hasValidTombstone ? 'vault_invalidated' : 'migration_anchor_disconnected',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: boot.anchor,
        fsMigration: fsMig,
        invState,
        errorCode: null,
        diagnostic: null
      };
    } catch (bootErr) {
      return {
        status: 'indeterminate',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_anchor_indeterminate',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: (bootErr && bootErr.code) || 'MIGRATION_ANCHOR_BOOTSTRAP_FAILED',
        diagnostic: bootErr && bootErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
          ? redactSensitiveError(bootErr.message)
          : `Failed to migrate disconnected R4 state to independent Registry anchor (${(bootErr && bootErr.code) || 'ANCHOR_ERROR'}); failing closed.`
      };
    }
  }

  // Case B: Active R4 `universal_initialized` (no invalidation tombstone).
  if (fsMig.status === 'disallowed' && fsMig.state === 'universal_initialized') {
    try {
      const boot = bootstrapMigrationAnchorIfAbsent({
        state: 'universal_initialized',
        legacyFallbackAllowed: false,
        reason: 'r4_to_r5_migration_universal'
      }, options);
      if (!boot || !boot.anchor || boot.anchor.status === 'indeterminate') {
        return {
          status: 'indeterminate',
          invalidated: true,
          indeterminate: true,
          workerBlocked: true,
          blockReason: 'migration_anchor_indeterminate',
          allowPrimary: false,
          allowLegacyFallback: false,
          legacySuppressed: true,
          anchor: (boot && boot.anchor) || null,
          fsMigration: fsMig,
          invState,
          errorCode: (boot && boot.anchor && boot.anchor.errorCode) || 'MIGRATION_ANCHOR_INDETERMINATE',
          diagnostic: (boot && boot.anchor && boot.anchor.diagnostic) || 'R4-to-R5 universal anchor migration returned indeterminate state.'
        };
      }
      if (boot.anchor.state === 'disconnected') {
        // Concurrent disconnect won the mutex — honor disconnected fail-closed!
        return {
          status: 'disconnected',
          invalidated: true,
          indeterminate: false,
          workerBlocked: true,
          blockReason: 'migration_anchor_disconnected',
          allowPrimary: false,
          allowLegacyFallback: false,
          legacySuppressed: true,
          anchor: boot.anchor,
          fsMigration: fsMig,
          invState,
          errorCode: null,
          diagnostic: 'Concurrent disconnect established disconnected anchor during R4-to-R5 migration.'
        };
      }
      if (boot.anchor.state !== 'universal_initialized') {
        return {
          status: 'contradictory',
          invalidated: true,
          indeterminate: true,
          workerBlocked: true,
          blockReason: 'migration_state_contradictory',
          allowPrimary: false,
          allowLegacyFallback: false,
          legacySuppressed: true,
          anchor: boot.anchor,
          fsMigration: fsMig,
          invState,
          errorCode: 'MIGRATION_STATE_CONTRADICTORY',
          diagnostic: 'Existing independent anchor contradicts R4 universal_initialized state; failing closed.'
        };
      }
      return {
        status: 'universal_initialized',
        invalidated: false,
        indeterminate: false,
        workerBlocked: false,
        blockReason: null,
        allowPrimary: true,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: boot.anchor,
        fsMigration: fsMig,
        invState,
        errorCode: null,
        diagnostic: null
      };
    } catch (bootErr) {
      return {
        status: 'indeterminate',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_anchor_indeterminate',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: (bootErr && bootErr.code) || 'MIGRATION_ANCHOR_BOOTSTRAP_FAILED',
        diagnostic: bootErr && bootErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
          ? redactSensitiveError(bootErr.message)
          : `Failed to migrate active R4 state to independent Registry anchor (${(bootErr && bootErr.code) || 'ANCHOR_ERROR'}); failing closed.`
      };
    }
  }

  // Case C: Eligible legacy R4 (`legacy_fallback_eligible`) — ONLY when supporting evidence is valid:
  //  1. Universal non-isolated-dev product mode
  //  2. No primary vault file contradicts legacy fallback
  //  3. Untouched legacy DPAPI credential file exists AND passes full envelope/decryption/payload validation
  //  4. No disconnect/invalidation tombstone exists (verified above)
  if (fsMig.status === 'eligible' && fsMig.state === 'legacy_fallback_eligible' && fsMig.legacyFallbackAllowed === true) {
    if (isIsolatedBranchDev(env) || !isUniversalProduct(env)) {
      return {
        status: 'contradictory',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_state_contradictory',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: 'R4_LEGACY_MIGRATION_EVIDENCE_INVALID',
        diagnostic: 'R4 legacy_fallback_eligible state is incompatible with runtime mode; failing closed.'
      };
    }

    const primaryInspection = inspectPathPresence(primaryPath, 'primary_vault_file');
    if (primaryInspection.state === 'present') {
      return {
        status: 'contradictory',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_state_contradictory',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: 'R4_LEGACY_MIGRATION_EVIDENCE_INVALID',
        diagnostic: primaryInspection.isSymbolicLink
          ? 'Primary vault path contains a symbolic link (including dangling symlink); R4 legacy migration denied fail-closed.'
          : 'Existing primary vault entry contradicts R4 legacy_fallback_eligible state; failing closed.'
      };
    }
    if (primaryInspection.state !== 'absent') {
      return {
        status: 'indeterminate',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_anchor_indeterminate',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: primaryInspection.errorCode || 'PRIMARY_VAULT_INSPECTION_FAILED',
        diagnostic: primaryInspection.diagnostic || 'Unable to positively confirm absence of primary vault file; R4 legacy migration denied fail-closed.'
      };
    }

    const legacyDir = path.join(getLegacyLahoreProgramDataDir(env), 'vault');
    const legacyPath = path.join(legacyDir, VAULT_FILE_NAME);
    if (path.resolve(legacyPath).toLowerCase() === path.resolve(primaryPath).toLowerCase()) {
      return {
        status: 'contradictory',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_state_contradictory',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: 'R4_LEGACY_MIGRATION_EVIDENCE_INVALID',
        diagnostic: 'Legacy vault path collides with primary vault path; failing closed.'
      };
    }

    const legacyCheck = validateLegacyCredentialFileForMigration(legacyPath, env, options);
    if (!legacyCheck.valid) {
      return {
        status: 'indeterminate',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_anchor_missing',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: legacyCheck.errorCode || 'R4_LEGACY_MIGRATION_EVIDENCE_INVALID',
        diagnostic: legacyCheck.diagnostic || 'Supporting legacy credential file is missing or invalid; R4 legacy migration denied fail-closed.'
      };
    }

    try {
      const boot = bootstrapMigrationAnchorIfAbsent({
        state: 'legacy_fallback_eligible',
        legacyFallbackAllowed: true,
        reason: 'r4_to_r5_migration_legacy'
      }, options);
      if (!boot || !boot.anchor || boot.anchor.status === 'indeterminate') {
        return {
          status: 'indeterminate',
          invalidated: true,
          indeterminate: true,
          workerBlocked: true,
          blockReason: 'migration_anchor_indeterminate',
          allowPrimary: false,
          allowLegacyFallback: false,
          legacySuppressed: true,
          anchor: (boot && boot.anchor) || null,
          fsMigration: fsMig,
          invState,
          errorCode: (boot && boot.anchor && boot.anchor.errorCode) || 'MIGRATION_ANCHOR_INDETERMINATE',
          diagnostic: (boot && boot.anchor && boot.anchor.diagnostic) || 'R4-to-R5 legacy anchor migration returned indeterminate state.'
        };
      }
      if (boot.anchor.state !== 'legacy_fallback_eligible' || boot.anchor.legacyFallbackAllowed !== true) {
        // Concurrent disconnect or universal activation won the mutex — NEVER downgrade or overwrite!
        return {
          status: boot.anchor.state === 'disconnected' ? 'disconnected' : 'contradictory',
          invalidated: true,
          indeterminate: boot.anchor.state !== 'disconnected',
          workerBlocked: true,
          blockReason: boot.anchor.state === 'disconnected' ? 'migration_anchor_disconnected' : 'migration_state_contradictory',
          allowPrimary: false,
          allowLegacyFallback: false,
          legacySuppressed: true,
          anchor: boot.anchor,
          fsMigration: fsMig,
          invState,
          errorCode: boot.anchor.state === 'disconnected' ? null : 'MIGRATION_STATE_CONTRADICTORY',
          diagnostic: 'Concurrent state change established non-eligible independent anchor; legacy fallback denied fail-closed.'
        };
      }
      return {
        status: 'legacy_fallback_eligible',
        invalidated: false,
        indeterminate: false,
        workerBlocked: false,
        blockReason: null,
        allowPrimary: false,
        allowLegacyFallback: true,
        legacySuppressed: false,
        anchor: boot.anchor,
        fsMigration: fsMig,
        invState,
        errorCode: null,
        diagnostic: null
      };
    } catch (bootErr) {
      return {
        status: 'indeterminate',
        invalidated: true,
        indeterminate: true,
        workerBlocked: true,
        blockReason: 'migration_anchor_indeterminate',
        allowPrimary: false,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
        fsMigration: fsMig,
        invState,
        errorCode: (bootErr && bootErr.code) || 'MIGRATION_ANCHOR_BOOTSTRAP_FAILED',
        diagnostic: bootErr && bootErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
          ? redactSensitiveError(bootErr.message)
          : `Failed to migrate legacy R4 state to independent Registry anchor (${(bootErr && bootErr.code) || 'ANCHOR_ERROR'}); failing closed.`
      };
    }
  }

  // Case D: Missing `vault_migration_state.json` inside `sync-state/` (without valid tombstone) or unknown state -> FAIL CLOSED!
  return {
    status: 'missing_anchor',
    invalidated: true,
    indeterminate: true,
    workerBlocked: true,
    blockReason: 'migration_anchor_missing',
    allowPrimary: false,
    allowLegacyFallback: false,
    legacySuppressed: true,
    anchor: { status: 'absent', state: null, legacyFallbackAllowed: false },
    fsMigration: fsMig,
    invState,
    errorCode: 'MIGRATION_ANCHOR_MISSING',
    diagnostic: 'Universal sync-state exists without trustworthy R4 state or independent migration anchor; failing closed.'
  };
}

/**
 * Unified fail-closed evaluation of independent migration anchor + filesystem `sync-state/`
 * + vault invalidation tombstone.
 *
 * Guarantees (Phase 1A-R6):
 *  - Absence of `sync-state/` NEVER by itself establishes fresh-install or legacy eligibility.
 *  - Controlled one-time R4-to-R5 migration establishes the independent anchor from trustworthy
 *    existing R4 state while serialized on the Registry OS Mutex.
 *  - Explicit invalidation tombstones AND `disconnected` anchors ALWAYS set `workerBlocked: true`.
 *  - Missing, inaccessible, malformed, or contradictory anchor/state fails closed:
 *    blocks BOTH legacy fallback AND cloud workers.
 */
function evaluateMigrationSecurityState(env = process.env, options = {}) {
  const invState = inspectVaultInvalidationMarker();
  if (invState.invalidated && invState.indeterminate) {
    return {
      status: 'indeterminate',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'vault_invalidation_indeterminate',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor: null,
      fsMigration: null,
      invState,
      errorCode: invState.errorCode || 'VAULT_INVALIDATION_STATE_INDETERMINATE',
      diagnostic: invState.diagnostic || 'Vault invalidation tombstone state is indeterminate.'
    };
  }

  const anchor = inspectMigrationAnchor(env, options);
  const fsMig = inspectMigrationState();

  if (anchor.status === 'indeterminate') {
    return {
      status: 'indeterminate',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'migration_anchor_indeterminate',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor,
      fsMigration: fsMig,
      invState,
      errorCode: anchor.errorCode || 'MIGRATION_ANCHOR_INDETERMINATE',
      diagnostic: anchor.diagnostic || 'Independent migration anchor is inaccessible, incomplete, or corrupted; failing closed.'
    };
  }

  if (fsMig.status === 'indeterminate') {
    return {
      status: 'indeterminate',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'migration_state_indeterminate',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor,
      fsMigration: fsMig,
      invState,
      errorCode: fsMig.errorCode || 'MIGRATION_STATE_INDETERMINATE',
      diagnostic: fsMig.diagnostic || 'Filesystem migration state is inaccessible or corrupted; failing closed.'
    };
  }

  // Independent Registry anchor is positively `absent` while existing R4 state or tombstone exists:
  // perform controlled, serialized one-time R4-to-R5 anchor migration (or fail closed if untrustworthy).
  if (anchor.status === 'absent' && (invState.invalidated || fsMig.status !== 'absent_fresh')) {
    return attemptControlledR4ToR5AnchorMigration(env, options, { invState, fsMig });
  }

  // Explicit invalidation tombstone ALWAYS blocks both credentials AND cloud workers!
  if (invState.invalidated) {
    return {
      status: 'invalidated',
      invalidated: true,
      indeterminate: Boolean(invState.corrupted),
      workerBlocked: true,
      blockReason: 'vault_invalidated',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor,
      fsMigration: fsMig,
      invState,
      errorCode: invState.errorCode || null,
      diagnostic: invState.diagnostic || null
    };
  }

  // Anchor in `disconnected` state ALWAYS blocks both credentials AND cloud workers,
  // even when filesystem `sync-state/` is consistent `disconnected` OR deleted!
  if (anchor.state === 'disconnected') {
    const fsContradicts =
      fsMig.status === 'eligible' ||
      (fsMig.status === 'disallowed' && fsMig.state === 'universal_initialized');
    const fsMissing = fsMig.status === 'absent_fresh' || fsMig.status === 'missing_state';
    return {
      status: fsContradicts ? 'contradictory' : 'disconnected',
      invalidated: true,
      indeterminate: fsContradicts,
      workerBlocked: true,
      blockReason: fsContradicts ? 'migration_state_contradictory' : 'migration_anchor_disconnected',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor,
      fsMigration: fsMig,
      invState,
      errorCode: fsContradicts ? 'MIGRATION_STATE_CONTRADICTORY' : null,
      diagnostic: fsContradicts
        ? 'Independent migration anchor records disconnected while sync-state contradicts it; failing closed.'
        : (fsMissing ? 'Independent migration anchor records disconnected; sync-state absence cannot resurrect legacy credentials.' : null)
    };
  }

  // Anchor says `universal_initialized` -> legacy fallback permanently disabled; require consistent sync-state
  if (anchor.state === 'universal_initialized') {
    if (fsMig.status === 'disallowed' && fsMig.state === 'universal_initialized') {
      return {
        status: 'universal_initialized',
        invalidated: false,
        indeterminate: false,
        workerBlocked: false,
        blockReason: null,
        allowPrimary: true,
        allowLegacyFallback: false,
        legacySuppressed: true,
        anchor,
        fsMigration: fsMig,
        invState,
        errorCode: null,
        diagnostic: null
      };
    }
    return {
      status: 'contradictory',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'migration_state_contradictory',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor,
      fsMigration: fsMig,
      invState,
      errorCode: 'MIGRATION_STATE_CONTRADICTORY',
      diagnostic: 'Independent migration anchor records universal_initialized, but sync-state is missing or contradictory; failing closed.'
    };
  }

  // Anchor says `legacy_fallback_eligible` -> require consistent sync-state (`eligible`), never recreate silently!
  if (anchor.state === 'legacy_fallback_eligible') {
    if (fsMig.status === 'eligible' && fsMig.state === 'legacy_fallback_eligible') {
      return {
        status: 'legacy_fallback_eligible',
        invalidated: false,
        indeterminate: false,
        workerBlocked: false,
        blockReason: null,
        allowPrimary: false,
        allowLegacyFallback: true,
        legacySuppressed: false,
        anchor,
        fsMigration: fsMig,
        invState,
        errorCode: null,
        diagnostic: null
      };
    }
    return {
      status: 'contradictory',
      invalidated: true,
      indeterminate: true,
      workerBlocked: true,
      blockReason: 'migration_state_contradictory',
      allowPrimary: false,
      allowLegacyFallback: false,
      legacySuppressed: true,
      anchor,
      fsMigration: fsMig,
      invState,
      errorCode: 'MIGRATION_STATE_CONTRADICTORY',
      diagnostic: 'Independent migration anchor records legacy_fallback_eligible, but sync-state is missing or contradictory; failing closed without recreating eligibility.'
    };
  }

  // Both anchor AND sync-state/ are positively absent (uninitialized / pre-R4 upgrade candidate)
  return {
    status: 'fresh_unanchored',
    invalidated: false,
    indeterminate: false,
    workerBlocked: false,
    blockReason: null,
    allowPrimary: false,
    allowLegacyFallback: false,
    legacySuppressed: false,
    anchor,
    fsMigration: fsMig,
    invState,
    errorCode: null,
    diagnostic: null
  };
}

/**
 * Worker execution guard check used by HeadOfficeSyncPublisher and HeadOfficeFeedbackSyncWorker.
 * Returns `{ blocked: true, reason, errorCode, diagnostic }` whenever the independent migration
 * anchor or sync-state is missing, inaccessible, malformed, or contradictory.
 */
function inspectSecurityStateForWorkers(env = process.env, options = {}) {
  try {
    const evalState = evaluateMigrationSecurityState(env, options);
    if (evalState.workerBlocked) {
      return {
        blocked: true,
        reason: evalState.blockReason || 'migration_anchor_indeterminate',
        errorCode: evalState.errorCode || 'MIGRATION_ANCHOR_INDETERMINATE',
        diagnostic: evalState.diagnostic || 'Independent migration security state is invalid; cloud workers blocked fail-closed.'
      };
    }
    return {
      blocked: false,
      reason: null,
      errorCode: null,
      diagnostic: null
    };
  } catch (err) {
    return {
      blocked: true,
      reason: 'migration_anchor_indeterminate',
      errorCode: (err && err.code) || 'MIGRATION_ANCHOR_INDETERMINATE',
      diagnostic: 'Unable to verify independent migration security state; cloud workers blocked fail-closed.'
    };
  }
}

/**
 * Return true when an explicit disconnect or URL change has invalidated local vault credentials,
 * the independent migration anchor records `disconnected`, OR security state is indeterminate (fail closed).
 */
function isVaultInvalidated() {
  const evalState = evaluateMigrationSecurityState();
  return Boolean(evalState.invalidated);
}

function isLegacyFallbackSuppressed() {
  return isVaultInvalidated();
}

/**
 * Write a durable, ACL-protected invalidation tombstone OUTSIDE `vault/` (in `sync-state/`)
 * preventing BOTH old primary vault files and legacy fallback from resurrecting credentials
 * after disconnect, URL change, or subsequent vault-directory deletion.
 * Never touches or deletes the legacy vault file itself. Never swallows failures.
 */
function writeVaultInvalidationMarker(reason = 'disconnect', options = {}) {
  const stateDir = resolveSecurityStateDir(options);
  const markerPath = path.join(stateDir, LEGACY_FALLBACK_SUPPRESSION_FILE);
  const tmpPath = path.join(
    stateDir,
    `.${LEGACY_FALLBACK_SUPPRESSION_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const payload = JSON.stringify({
    version: 3,
    invalidated: true,
    suppressed: true,
    reason: String(reason || 'disconnect'),
    invalidatedAt: new Date().toISOString()
  }, null, 2);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, markerPath);
    hardenWindowsAcl(markerPath, options);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
    if (!err.code) err.code = 'VAULT_INVALIDATION_FAILED';
    throw err;
  }
  return true;
}

function suppressLegacyFallback(reason = 'disconnect', options = {}) {
  return writeVaultInvalidationMarker(reason, options);
}

/**
 * Clear the vault invalidation tombstone(s) strictly after a successful new activation/registration
 * has written AND validated new primary credentials.
 * Checks both canonical `sync-state/` and legacy pre-R4 `vault/` marker locations.
 * Never swallows errors so activation cannot report success while invalidation remains active.
 */
function clearLegacyFallbackSuppression(options = {}) {
  const stateMarkerPath = getLegacySuppressionMarkerPath();
  const inVaultMarkerPath = getLegacyInVaultInvalidationMarkerPath();
  const targets = [
    { path: stateMarkerPath, dir: getExpectedSecurityStateDir() }
  ];
  if (path.resolve(inVaultMarkerPath).toLowerCase() !== path.resolve(stateMarkerPath).toLowerCase()) {
    targets.push({ path: inVaultMarkerPath, dir: getExpectedVaultDir() });
  }

  let removedAny = false;
  for (const target of targets) {
    const inspection = inspectMarkerFile(target.path, 'vault_invalidation_marker');
    if (inspection.state === 'absent') continue;
    if (inspection.state === 'indeterminate') {
      const err = new Error(inspection.diagnostic || 'Vault invalidation tombstone state is indeterminate.');
      err.code = inspection.errorCode || 'VAULT_INVALIDATION_CLEAR_FAILED';
      throw err;
    }
    assertSystemVaultOwner({ ...options, vaultDir: target.dir });
    try {
      fs.unlinkSync(target.path);
      removedAny = true;
    } catch (err) {
      if (!err.code) err.code = 'VAULT_INVALIDATION_CLEAR_FAILED';
      throw err;
    }
  }
  return removedAny;
}

/**
 * Compute path to the durable, ACL-protected local fail-closed pause intent file
 * OUTSIDE the vault directory (`sync-state/sync_pause_intent.json`), so deleting `vault/`
 * never removes an active pause intent.
 */
function getPauseIntentPath() {
  return path.join(getExpectedSecurityStateDir(), PAUSE_INTENT_FILE);
}

function getLegacyInVaultPauseIntentPath() {
  return path.join(getExpectedVaultDir(), PAUSE_INTENT_FILE);
}

function readSinglePauseIntentPath(intentPath) {
  const inspection = inspectMarkerFile(intentPath, 'durable_pause_intent');
  if (inspection.state === 'absent') {
    return null;
  }

  if (inspection.state === 'indeterminate') {
    return {
      version: 1,
      active: true,
      indeterminate: true,
      corrupted: false,
      action: 'pause',
      reason: 'pause_intent_indeterminate',
      requestedAt: null,
      errorCode: inspection.errorCode,
      diagnostic: inspection.diagnostic
    };
  }

  try {
    const raw = fs.readFileSync(intentPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.active !== true) {
      return {
        version: 1,
        active: true,
        indeterminate: false,
        corrupted: true,
        action: 'pause',
        reason: 'corrupted_pause_intent',
        requestedAt: null,
        errorCode: 'PAUSE_INTENT_CORRUPTED',
        diagnostic: 'Durable pause intent file is malformed; publishing held fail-closed.'
      };
    }
    return {
      version: parsed.version || 1,
      active: true,
      indeterminate: false,
      corrupted: false,
      action: String(parsed.action || 'pause'),
      reason: String(parsed.reason || 'admin_paused'),
      requestedAt: parsed.requestedAt || null,
      metadata: parsed.metadata && typeof parsed.metadata === 'object' ? parsed.metadata : {},
      errorCode: null,
      diagnostic: null
    };
  } catch (err) {
    const isParseErr = err instanceof SyntaxError;
    const code = isParseErr ? 'PAUSE_INTENT_CORRUPTED' : ((err && err.code) || 'PAUSE_INTENT_READ_FAILED');
    return {
      version: 1,
      active: true,
      indeterminate: !isParseErr,
      corrupted: isParseErr,
      action: 'pause',
      reason: isParseErr ? 'corrupted_pause_intent' : 'pause_intent_indeterminate',
      requestedAt: null,
      errorCode: code,
      diagnostic: isParseErr
        ? 'Durable pause intent file contains invalid JSON; publishing held fail-closed.'
        : `Unable to read durable pause intent (${code}); publishing held fail-closed.`
    };
  }
}

/**
 * Read durable local fail-closed pause intent from `sync-state/sync_pause_intent.json`
 * (also inspecting any pre-R4 `vault/sync_pause_intent.json` fail-closed).
 * Returns null ONLY when positively confirmed absent at both locations.
 */
function readDurablePauseIntent() {
  let stateIntentPath;
  let inVaultIntentPath;
  try {
    stateIntentPath = getPauseIntentPath();
    inVaultIntentPath = getLegacyInVaultPauseIntentPath();
  } catch (pathErr) {
    const code = (pathErr && pathErr.code) || 'PAUSE_INTENT_PATH_ERROR';
    return {
      version: 1,
      active: true,
      indeterminate: true,
      corrupted: false,
      action: 'pause',
      reason: 'pause_intent_indeterminate',
      requestedAt: null,
      errorCode: code,
      diagnostic: `Unable to resolve durable pause intent location (${code}).`
    };
  }

  const primaryIntent = readSinglePauseIntentPath(stateIntentPath);
  if (primaryIntent && primaryIntent.active) {
    return primaryIntent;
  }

  if (path.resolve(inVaultIntentPath).toLowerCase() !== path.resolve(stateIntentPath).toLowerCase()) {
    const legacyIntent = readSinglePauseIntentPath(inVaultIntentPath);
    if (legacyIntent && legacyIntent.active) {
      return legacyIntent;
    }
  }

  return null;
}

function hasDurablePauseIntent() {
  const intent = readDurablePauseIntent();
  return Boolean(intent && intent.active);
}

/**
 * Atomically persist a durable, ACL-protected fail-closed pause intent in the separate
 * protected `sync-state/` directory (outside `vault/`).
 */
function writeDurablePauseIntent({ action = 'pause', reason = 'admin_paused', metadata = {} } = {}, options = {}) {
  // If a pre-R5 installation already has a primary Universal vault file on disk with neither
  // an independent anchor nor sync-state/ yet, establish `universal_initialized` atomically
  // BEFORE creating sync-state/ so pausing before the first read never creates an unanchored sync-state/.
  try {
    const preAnchor = inspectMigrationAnchor(process.env, options);
    const preFsMig = inspectMigrationState();
    const prePrimaryPath = path.join(getExpectedVaultDir(), VAULT_FILE_NAME);
    if (preAnchor.status === 'absent' && preFsMig.status === 'absent_fresh' && fs.existsSync(prePrimaryPath)) {
      const boot = bootstrapMigrationAnchorIfAbsent({
        state: 'universal_initialized',
        legacyFallbackAllowed: false,
        reason: 'pre_r5_primary_vault_before_pause'
      }, options);
      if (boot && boot.anchor && boot.anchor.state === 'universal_initialized') {
        writeMigrationState({
          state: 'universal_initialized',
          legacyFallbackAllowed: false,
          reason: 'pre_r5_primary_vault_before_pause'
        }, options);
      }
    }
  } catch (_) {
    // Non-blocking here: always proceed to write durable pause intent fail-closed.
  }

  const stateDir = resolveSecurityStateDir(options);
  const intentPath = path.join(stateDir, PAUSE_INTENT_FILE);
  const tmpPath = path.join(
    stateDir,
    `.${PAUSE_INTENT_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const payload = JSON.stringify({
    version: 1,
    active: true,
    action: String(action || 'pause'),
    reason: String(reason || 'admin_paused'),
    requestedAt: new Date().toISOString(),
    metadata: metadata && typeof metadata === 'object' ? metadata : {}
  }, null, 2);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, intentPath);
    hardenWindowsAcl(intentPath, options);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
    if (!err.code) err.code = 'PAUSE_INTENT_WRITE_FAILED';
    throw err;
  }
  return true;
}

/**
 * Clear durable pause intent file(s) strictly after PostgreSQL state has been reconciled
 * or while PostgreSQL remains paused prior to an enable commit.
 */
function clearDurablePauseIntent(options = {}) {
  const stateIntentPath = getPauseIntentPath();
  const inVaultIntentPath = getLegacyInVaultPauseIntentPath();
  const targets = [
    { path: stateIntentPath, dir: getExpectedSecurityStateDir() }
  ];
  if (path.resolve(inVaultIntentPath).toLowerCase() !== path.resolve(stateIntentPath).toLowerCase()) {
    targets.push({ path: inVaultIntentPath, dir: getExpectedVaultDir() });
  }

  let removedAny = false;
  for (const target of targets) {
    const inspection = inspectMarkerFile(target.path, 'durable_pause_intent');
    if (inspection.state === 'absent') continue;
    if (inspection.state === 'indeterminate') {
      const err = new Error(inspection.diagnostic || 'Durable pause intent state is indeterminate and cannot be cleared safely.');
      err.code = inspection.errorCode || 'PAUSE_INTENT_INDETERMINATE';
      throw err;
    }
    assertSystemVaultOwner({ ...options, vaultDir: target.dir });
    try {
      fs.unlinkSync(target.path);
      removedAny = true;
    } catch (err) {
      if (!err.code) err.code = 'PAUSE_INTENT_CLEAR_FAILED';
      throw err;
    }
  }
  return removedAny;
}

/**
 * Resolve the vault file location for read-only credential access.
 * Evaluates BOTH the independent machine-level migration anchor (Windows Registry) AND
 * filesystem `sync-state/` fail-closed FIRST.
 *
 * Security invariants (Phase 1A-R5):
 *  - Absence of `sync-state/` NEVER by itself establishes fresh-install or legacy eligibility.
 *  - Deleting `vault/` or deleting the entire `sync-state/` directory after disconnect or
 *    initialization NEVER resurrects legacy credentials because the independent anchor persists.
 *  - Missing, inaccessible, malformed, or contradictory anchor/state fails closed.
 *  - Legitimate one-time pre-R4 legacy migration persists BOTH the independent anchor (FIRST,
 *    under OS Mutex + explicit ACL) and `sync-state/vault_migration_state.json` before permitting fallback.
 *  - Never moves, copies, or deletes the legacy vault file.
 */
function resolveExistingVaultLocation(env = process.env, options = {}) {
  let primaryDir = null;
  let primaryPath = null;
  try {
    primaryDir = getExpectedVaultDir();
    primaryPath = path.join(primaryDir, VAULT_FILE_NAME);
  } catch (pathErr) {
    return {
      vaultDir: null,
      vaultPath: null,
      source: 'invalidation_indeterminate',
      invalidated: true,
      indeterminate: true,
      legacySuppressed: true,
      migrationState: 'indeterminate',
      errorCode: (pathErr && pathErr.code) || 'VAULT_PATH_RESOLUTION_FAILED',
      diagnostic: `Unable to resolve vault directory (${(pathErr && pathErr.code) || 'PATH_ERROR'}).`
    };
  }

  const secState = evaluateMigrationSecurityState(env, options);

  if (secState.invalidated) {
    return {
      vaultDir: primaryDir,
      vaultPath: primaryPath,
      source: secState.indeterminate ? 'invalidation_indeterminate' : 'invalidated',
      invalidated: true,
      indeterminate: Boolean(secState.indeterminate),
      legacySuppressed: true,
      migrationState: secState.status || (secState.indeterminate ? 'indeterminate' : 'invalidated'),
      errorCode: secState.errorCode || null,
      diagnostic: secState.diagnostic || null
    };
  }

  const primaryExists = fs.existsSync(primaryPath);

  if (secState.status === 'universal_initialized') {
    if (primaryExists) {
      return {
        vaultDir: primaryDir,
        vaultPath: primaryPath,
        source: 'primary',
        invalidated: false,
        indeterminate: false,
        legacySuppressed: true,
        migrationState: 'universal_initialized',
        errorCode: null,
        diagnostic: null
      };
    }
    // Anchor proves Universal was initialized; deleting vault/ can NEVER fall back to legacy!
    return {
      vaultDir: primaryDir,
      vaultPath: primaryPath,
      source: 'primary',
      invalidated: false,
      indeterminate: false,
      legacySuppressed: true,
      migrationState: 'universal_initialized',
      errorCode: null,
      diagnostic: null
    };
  }

  if (secState.status === 'legacy_fallback_eligible') {
    if (!isIsolatedBranchDev(env) && isUniversalProduct(env)) {
      const legacyDir = path.join(getLegacyLahoreProgramDataDir(env), 'vault');
      const legacyPath = path.join(legacyDir, VAULT_FILE_NAME);
      const hasLegacyFile =
        path.resolve(legacyPath).toLowerCase() !== path.resolve(primaryPath).toLowerCase() &&
        fs.existsSync(legacyPath);
      if (hasLegacyFile) {
        return {
          vaultDir: legacyDir,
          vaultPath: legacyPath,
          source: 'legacy_fallback',
          invalidated: false,
          indeterminate: false,
          legacySuppressed: false,
          migrationState: 'legacy_fallback_eligible',
          errorCode: null,
          diagnostic: null
        };
      }
    }
    return {
      vaultDir: primaryDir,
      vaultPath: primaryPath,
      source: 'primary',
      invalidated: false,
      indeterminate: false,
      legacySuppressed: false,
      migrationState: 'legacy_fallback_eligible',
      errorCode: null,
      diagnostic: null
    };
  }

  // secState.status === 'fresh_unanchored' (BOTH independent anchor AND sync-state/ positively absent)
  if (primaryExists) {
    // Legitimate pre-R5 Universal installation that already has a primary vault file:
    // establish universal_initialized in BOTH the independent anchor and sync-state/ atomically.
    try {
      const boot = bootstrapMigrationAnchorIfAbsent({
        state: 'universal_initialized',
        legacyFallbackAllowed: false,
        reason: 'pre_r5_primary_vault_detected'
      }, options);
      if (boot.anchor.status === 'indeterminate' || boot.anchor.state === 'disconnected') {
        return {
          vaultDir: primaryDir,
          vaultPath: primaryPath,
          source: boot.anchor.status === 'indeterminate' ? 'invalidation_indeterminate' : 'invalidated',
          invalidated: true,
          indeterminate: boot.anchor.status === 'indeterminate',
          legacySuppressed: true,
          migrationState: boot.anchor.state || 'indeterminate',
          errorCode: boot.anchor.errorCode || null,
          diagnostic: boot.anchor.diagnostic || null
        };
      }
      writeMigrationState({
        state: 'universal_initialized',
        legacyFallbackAllowed: false,
        reason: 'pre_r5_primary_vault_detected'
      }, options);
      return {
        vaultDir: primaryDir,
        vaultPath: primaryPath,
        source: 'primary',
        invalidated: false,
        indeterminate: false,
        legacySuppressed: true,
        migrationState: 'universal_initialized',
        errorCode: null,
        diagnostic: null
      };
    } catch (bootErr) {
      return {
        vaultDir: primaryDir,
        vaultPath: primaryPath,
        source: 'invalidation_indeterminate',
        invalidated: true,
        indeterminate: true,
        legacySuppressed: true,
        migrationState: 'indeterminate',
        errorCode: (bootErr && bootErr.code) || 'MIGRATION_ANCHOR_BOOTSTRAP_FAILED',
        diagnostic: bootErr && bootErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
          ? redactSensitiveError(bootErr.message)
          : `Unable to establish independent migration anchor (${(bootErr && bootErr.code) || 'ANCHOR_ERROR'}); failing closed.`
      };
    }
  }

  // Legitimate one-time pre-R4 legacy installation migration:
  // Requires ALL positive conditions:
  //  1. Independent anchor positively absent (verified above)
  //  2. sync-state/ positively absent (verified above)
  //  3. Universal vault/ directory is either positively absent, or is a real accessible
  //     directory containing ONLY zero entries (created by install-backend-service.ps1) or
  //     known non-Head-Office sibling vault files (jwt_secrets.dpapi, supervisor_override_key.dpapi,
  //     credential_vault.key) created during startup before cloud-sync evaluation.
  //     Any symlink, unreadable directory, branch vault artifact, or unknown entry fails closed.
  //  4. Valid untouched legacy vault file exists at HospitalQMS-IBCC-Lahore\vault\branch_installation.dpapi
  //  5. Atomic creation of independent anchor (under OS Mutex + ACL) succeeds FIRST, followed by sync-state/
  if (!isIsolatedBranchDev(env) && isUniversalProduct(env)) {
    const legacyDir = path.join(getLegacyLahoreProgramDataDir(env), 'vault');
    const legacyPath = path.join(legacyDir, VAULT_FILE_NAME);
    const hasLegacyFile =
      path.resolve(legacyPath).toLowerCase() !== path.resolve(primaryPath).toLowerCase() &&
      fs.existsSync(legacyPath);

    if (hasLegacyFile) {
      const primaryDirInspection = inspectPathPresence(primaryDir, 'primary_vault_dir');
      let primaryDirPreUpgradeClean = primaryDirInspection.state === 'absent';
      if (primaryDirInspection.state === 'present' && primaryDirInspection.isDirectory && !primaryDirInspection.isSymbolicLink) {
        try {
          const allowedSiblingVaultFile = /^(?:jwt_secrets\.dpapi(?:\.bak|\.pre-system-migration\.\d+\.bak)?|supervisor_override_key\.dpapi(?:\.pre-system-migration\.\d+\.bak)?|credential_vault\.key)$/i;
          const entries = fs.readdirSync(primaryDir);
          primaryDirPreUpgradeClean = entries.every((entryName) => {
            if (!allowedSiblingVaultFile.test(entryName)) return false;
            const entrySt = fs.lstatSync(path.join(primaryDir, entryName));
            return entrySt.isFile() && !entrySt.isSymbolicLink();
          });
        } catch (_) {
          primaryDirPreUpgradeClean = false;
        }
      }

      if (!primaryDirPreUpgradeClean) {
        // Universal vault directory is inaccessible, non-directory/symlink, or contains unexpected artifacts
        // without an independent anchor or sync-state -> do NOT assume fresh pre-upgrade!
        return {
          vaultDir: primaryDir,
          vaultPath: primaryPath,
          source: 'invalidation_indeterminate',
          invalidated: true,
          indeterminate: true,
          legacySuppressed: true,
          migrationState: 'missing_anchor',
          errorCode: 'MIGRATION_ANCHOR_MISSING',
          diagnostic: 'Universal vault directory exists with unexpected or unverified contents without an independent migration anchor; legacy fallback denied fail-closed.'
        };
      }

      try {
        const boot = bootstrapMigrationAnchorIfAbsent({
          state: 'legacy_fallback_eligible',
          legacyFallbackAllowed: true,
          reason: 'pre_upgrade_legacy_detected'
        }, options);

        // Concurrent initialization check: if another process already established a non-eligible or
        // corrupted anchor before we acquired the mutex, honor it fail-closed and NEVER overwrite!
        if (!boot || !boot.anchor || boot.anchor.status !== 'eligible' || boot.anchor.legacyFallbackAllowed !== true) {
          const indet = !boot || !boot.anchor || boot.anchor.status === 'indeterminate';
          return {
            vaultDir: primaryDir,
            vaultPath: primaryPath,
            source: indet ? 'invalidation_indeterminate' : 'invalidated',
            invalidated: true,
            indeterminate: indet,
            legacySuppressed: true,
            migrationState: (boot && boot.anchor && boot.anchor.state) || 'indeterminate',
            errorCode: (boot && boot.anchor && boot.anchor.errorCode) || null,
            diagnostic: (boot && boot.anchor && boot.anchor.diagnostic) || 'Concurrent initialization established non-eligible migration anchor.'
          };
        }

        writeMigrationState({
          state: 'legacy_fallback_eligible',
          legacyFallbackAllowed: true,
          reason: 'pre_upgrade_legacy_detected'
        }, options);

        return {
          vaultDir: legacyDir,
          vaultPath: legacyPath,
          source: 'legacy_fallback',
          invalidated: false,
          indeterminate: false,
          legacySuppressed: false,
          migrationState: 'legacy_fallback_eligible',
          errorCode: null,
          diagnostic: null
        };
      } catch (bootErr) {
        return {
          vaultDir: legacyDir,
          vaultPath: primaryPath,
          source: 'invalidation_indeterminate',
          invalidated: true,
          indeterminate: true,
          legacySuppressed: true,
          migrationState: 'indeterminate',
          errorCode: (bootErr && bootErr.code) || 'MIGRATION_ANCHOR_BOOTSTRAP_FAILED',
          diagnostic: bootErr && bootErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
            ? redactSensitiveError(bootErr.message)
            : `Unable to establish independent legacy migration anchor (${(bootErr && bootErr.code) || 'ANCHOR_ERROR'}); legacy fallback blocked fail-closed.`
        };
      }
    }
  }

  return {
    vaultDir: primaryDir,
    vaultPath: primaryPath,
    source: 'primary',
    invalidated: false,
    indeterminate: false,
    legacySuppressed: false,
    migrationState: 'unconfigured',
    errorCode: null,
    diagnostic: null
  };
}

/**
 * Resolve directory path for vault storage.
 * Isolated development mode stays strictly inside QMS_RUNTIME_ROOT and fails closed.
 * Production mode fails closed to the machine ProgramData vault dir rather than
 * silently diverting credentials to backend/data.
 */
function resolveVaultDir() {
  if (isIsolatedBranchDev(process.env)) {
    const isolatedVaultDir = path.join(getQmsDataDir(), 'vault');
    if (!fs.existsSync(isolatedVaultDir)) {
      fs.mkdirSync(isolatedVaultDir, { recursive: true, mode: 0o700 });
    }
    hardenWindowsAcl(isolatedVaultDir);
    return isolatedVaultDir;
  }

  const isProd = isProductionVaultContext(process.env);
  if (isProd) {
    const prodVaultDir = path.join(getQmsDataDir(), 'vault');
    assertSystemVaultOwner({ vaultDir: prodVaultDir });
    if (!fs.existsSync(prodVaultDir)) {
      fs.mkdirSync(prodVaultDir, { recursive: true, mode: 0o700 });
    }
    hardenWindowsAcl(prodVaultDir);
    return prodVaultDir;
  }

  const candidates = [
    path.join(getQmsDataDir(), 'vault'),
    path.join(getLahoreProgramDataDir(), 'vault'),
    path.join(__dirname, '..', 'data', 'vault')
  ];

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      hardenWindowsAcl(dir);
      return dir;
    } catch (_) {}
  }

  const devFallbackDir = path.join(__dirname, '..', 'data', 'vault');
  try {
    if (!fs.existsSync(devFallbackDir)) {
      fs.mkdirSync(devFallbackDir, { recursive: true, mode: 0o700 });
    }
    hardenWindowsAcl(devFallbackDir);
  } catch (_) {}
  return devFallbackDir;
}

function resolveVaultFilePath() {
  return path.join(resolveVaultDir(), VAULT_FILE_NAME);
}

/**
 * Windows DPAPI Protect wrapper via PowerShell.
 * Note: Retained with optional scope param for sibling services (e.g., jwtSecretService),
 * while Branch Vault itself strictly enforces CurrentUser under NT AUTHORITY\SYSTEM.
 */
function dpapiProtect(plaintextString, scope = 'CurrentUser') {
  if (plaintextString === null || plaintextString === undefined) {
    throw new Error('dpapiProtect requires a non-null payload');
  }
  const validScope = scope === 'LocalMachine' ? 'LocalMachine' : 'CurrentUser';
  const b64Input = Buffer.from(String(plaintextString), 'utf8').toString('base64');
  const b64Salt = Buffer.from(DPAPI_ENTROPY_SALT, 'utf8').toString('base64');

  const exe = getPowerShellExe();
  const inputPayload = JSON.stringify({
    data: b64Input,
    salt: b64Salt,
    scope: validScope
  });

  const result = execFileSync(
    exe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_PROTECT_SCRIPT],
    {
      env: getScrubbedChildEnv(),
      input: inputPayload,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
      maxBuffer: 10 * 1024 * 1024
    }
  );

  return result.trim();
}

/**
 * Check whether the current Windows process executes as NT AUTHORITY\SYSTEM (S-1-5-18).
 */
function isRunningAsSystem(options = {}) {
  if (process.platform !== 'win32') return false;
  try {
    const sid = getCurrentWindowsSid(options);
    return Boolean(sid && sid.toUpperCase() === SYSTEM_SID);
  } catch (_) {
    return false;
  }
}

/**
 * Windows DPAPI Unprotect wrapper via PowerShell.
 * Attempts the canonical universal entropy salt first, then transparently falls back
 * to legacy entropy salts so previously sealed SYSTEM vaults survive upgrades seamlessly.
 */
function dpapiUnprotect(b64Ciphertext, scope = 'CurrentUser') {
  if (!b64Ciphertext || typeof b64Ciphertext !== 'string') {
    throw new Error('dpapiUnprotect requires a non-empty base64 ciphertext string');
  }
  const validScope = scope === 'LocalMachine' ? 'LocalMachine' : 'CurrentUser';
  const exe = getPowerShellExe();
  const saltsToTry = [DPAPI_ENTROPY_SALT, ...LEGACY_DPAPI_ENTROPY_SALTS];
  let firstError = null;

  for (const salt of saltsToTry) {
    const b64Salt = Buffer.from(salt, 'utf8').toString('base64');
    const inputPayload = JSON.stringify({
      ciphertext: b64Ciphertext.trim(),
      salt: b64Salt,
      scope: validScope
    });
    try {
      const result = execFileSync(
        exe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_UNPROTECT_SCRIPT],
        {
          env: getScrubbedChildEnv(),
          input: inputPayload,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 10000,
          maxBuffer: 10 * 1024 * 1024
        }
      );
      return Buffer.from(result.trim(), 'base64').toString('utf8');
    } catch (err) {
      if (!firstError) firstError = err;
    }
  }

  throw firstError || new Error('DPAPI Unprotect failed');
}

/**
 * Obtain per-vault dynamic random key for non-Windows non-production test environments only.
 * Never uses static passphrases or hardcoded salts.
 */
function getOrCreateNonWinDevKey(vaultDir) {
  const keyPath = path.join(vaultDir, '.dev_vault_key.bin');
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath);
    if (raw.length === 32) return raw;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key, { mode: 0o600 });
  return key;
}

/**
 * Static fallback encryption is disabled permanently on Windows and production.
 * Non-Windows non-production dev/test uses dynamic CSPRNG per-vault keys only.
 */
function fallbackProtect(plaintextString, vaultDir = resolveVaultDir()) {
  if (process.platform === 'win32' || isProductionVaultContext(process.env, vaultDir)) {
    const err = new Error('Static fallback encryption is permanently disabled on Windows and production environments.');
    err.code = 'STATIC_FALLBACK_DISABLED';
    throw err;
  }
  const key = getOrCreateNonWinDevKey(vaultDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(VALID_ALGORITHM, key, iv, { authTagLength: 16 });
  let enc = cipher.update(plaintextString, 'utf8', 'hex');
  enc += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return `dev-vault:v2:${iv.toString('hex')}:${tag}:${enc}`;
}

function fallbackUnprotect(ciphertext, vaultDir = resolveVaultDir()) {
  if (process.platform === 'win32' || isProductionVaultContext(process.env, vaultDir)) {
    const err = new Error('Fallback ciphertext decryption is permanently disabled on Windows and production environments.');
    err.code = 'VAULT_DOWNGRADE_REJECTED';
    throw err;
  }
  const parts = String(ciphertext || '').split(':');
  if (parts.length !== 5 || parts[0] !== 'dev-vault' || parts[1] !== 'v2') {
    throw new Error('Invalid or retired fallback ciphertext envelope');
  }
  const keyPath = path.join(vaultDir, '.dev_vault_key.bin');
  if (!fs.existsSync(keyPath)) {
    throw new Error('Missing dynamic non-Windows dev vault key');
  }
  const key = fs.readFileSync(keyPath);
  const iv = Buffer.from(parts[2], 'hex');
  const tag = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv(VALID_ALGORITHM, key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  let dec = decipher.update(parts[4], 'hex', 'utf8');
  dec += decipher.final('utf8');
  return dec;
}

/**
 * Validate credential schema and destination URL before committing to vault.
 */
function validateCredentialPayload(creds, options = {}) {
  if (!creds || typeof creds !== 'object') {
    throw new Error('Credential payload must be a non-null object');
  }

  const { installationId, branchId, apiKey, endpoint } = creds;

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!installationId || !uuidRegex.test(String(installationId).trim())) {
    throw new Error('Invalid or missing installationId (must be a valid UUID)');
  }

  if (!branchId || !uuidRegex.test(String(branchId).trim())) {
    throw new Error('Invalid or missing branchId (must be a valid UUID)');
  }

  if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length < 32 || !apiKey.trim().startsWith('inst_live_')) {
    throw new Error('Invalid installation apiKey (must start with inst_live_ and be at least 32 characters)');
  }

  const urlOpts = {
    ...options,
    allowDiscoveredSupabaseHost: Boolean(options.allowDiscoveredSupabaseHost || creds.discoveredViaPortal)
  };
  validateHeadOfficeUrl(endpoint, urlOpts);
  if (creds.watermarksEndpoint) {
    validateHeadOfficeUrl(creds.watermarksEndpoint, urlOpts);
  }
  if (creds.feedbackSyncEndpoint) {
    validateHeadOfficeUrl(creds.feedbackSyncEndpoint, urlOpts);
  }
  if (creds.revokeEndpoint) {
    validateHeadOfficeUrl(creds.revokeEndpoint, urlOpts);
  }
}

/**
 * Hardens Windows NTFS Access Control List (ACL) on the vault file or directory.
 * Ensures BUILTIN\Users has no read, write, or creation access.
 * Fails closed in production contexts if icacls fails.
 */
function hardenWindowsAcl(targetPath) {
  if (process.platform !== 'win32') return;
  const absPath = path.resolve(targetPath);
  if (!fs.existsSync(absPath)) return;
  const isDir = fs.statSync(absPath).isDirectory();
  const targetFolder = isDir ? absPath : path.dirname(absPath);
  const isProd = isProductionVaultContext(process.env, targetFolder);
  try {
    const permSpec = isDir ? ':(OI)(CI)(F)' : ':(F)';
    const exe = getIcaclsExe();
    const grants = [`SYSTEM${permSpec}`, `Administrators${permSpec}`];
    if (!isProd) {
      const currentUser = process.env.USERNAME || process.env.USER;
      if (currentUser && currentUser.toUpperCase() !== 'SYSTEM') {
        grants.unshift(`${currentUser}${permSpec}`);
      }
    }
    execFileSync(exe, [absPath, '/inheritance:r', '/grant:r', ...grants], {
      env: getScrubbedChildEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000
    });
  } catch (aclErr) {
    if (isProd) {
      const err = new Error(`VAULT_ACL_HARDENING_FAILED: Unable to enforce NTFS ACL on production vault path (${aclErr.message}).`);
      err.code = 'VAULT_ACL_HARDENING_FAILED';
      throw err;
    }
  }
}

function atomicWriteVaultFile(vaultPath, content, options = {}) {
  const dir = path.dirname(vaultPath);
  const tmpPath = path.join(dir, `.${VAULT_FILE_NAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, vaultPath);
    hardenWindowsAcl(vaultPath, options);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
    throw err;
  }
}

/**
 * Save and encrypt branch installation credentials to vault.
 * Uses CurrentUser DPAPI exclusively under NT AUTHORITY\SYSTEM in production.
 *
 * @param {Object} creds
 * @param {Object} [options={}]
 * @returns {boolean}
 */
function saveCredentials(creds, options = {}) {
  const expectedVaultDir = getExpectedVaultDir();
  assertSystemVaultOwner({ ...options, vaultDir: expectedVaultDir });
  const vaultDir = resolveVaultDir();
  validateCredentialPayload(creds, options);

  const cleanCreds = {
    installationId: String(creds.installationId).trim(),
    branchId: String(creds.branchId).trim(),
    apiKey: String(creds.apiKey).trim(),
    endpoint: String(creds.endpoint).trim().replace(/\/$/, ''),
    ...(creds.portalUrl ? { portalUrl: String(creds.portalUrl).trim().replace(/\/$/, '') } : {}),
    ...(creds.watermarksEndpoint ? { watermarksEndpoint: String(creds.watermarksEndpoint).trim().replace(/\/$/, '') } : {}),
    ...(creds.feedbackSyncEndpoint ? { feedbackSyncEndpoint: String(creds.feedbackSyncEndpoint).trim().replace(/\/$/, '') } : {}),
    ...(creds.revokeEndpoint ? { revokeEndpoint: String(creds.revokeEndpoint).trim().replace(/\/$/, '') } : {}),
    ...(creds.publicTrackingBaseUrl ? { publicTrackingBaseUrl: String(creds.publicTrackingBaseUrl).trim().replace(/\/$/, '') } : {}),
    ...(creds.discoveredViaPortal ? { discoveredViaPortal: true } : {}),
    ...(creds.branchCode ? { branchCode: String(creds.branchCode).trim() } : {}),
    ...(creds.branchName ? { branchName: String(creds.branchName).trim() } : {}),
    ...(creds.installationCode ? { installationCode: String(creds.installationCode).trim() } : {}),
    ...(creds.installationName ? { installationName: String(creds.installationName).trim() } : {}),
    ...(creds.registeredAt ? { registeredAt: String(creds.registeredAt).trim() } : {}),
    ...(creds.rotatedAt ? { rotatedAt: String(creds.rotatedAt).trim() } : {}),
    updatedAt: new Date().toISOString()
  };

  const jsonStr = JSON.stringify(cleanCreds);
  const isWindows = process.platform === 'win32';
  const isProd = options.forceProduction === true || isProductionVaultContext(process.env, vaultDir);

  if (!isWindows && isProd) {
    const err = new Error('Production branch credential vault requires Windows DPAPI.');
    err.code = 'VAULT_DPAPI_REQUIRED';
    throw err;
  }

  let encryptedPayload;
  let protectionMode;
  try {
    if (isWindows) {
      encryptedPayload = dpapiProtect(jsonStr, 'CurrentUser');
      protectionMode = 'windows_dpapi';
    } else {
      encryptedPayload = fallbackProtect(jsonStr, vaultDir);
      protectionMode = 'dev_vault_aes256_gcm';
    }
  } catch (err) {
    throw new Error(`Failed to encrypt branch credentials via ${isWindows ? 'DPAPI' : 'dev-vault'}: ${err.message}`);
  }

  const envelope = {
    version: '1.0.0',
    mode: protectionMode,
    ...(isWindows ? { scope: 'CurrentUser' } : {}),
    ciphertext: encryptedPayload,
    savedAt: new Date().toISOString()
  };

  const vaultPath = path.join(vaultDir, VAULT_FILE_NAME);
  if (!fs.existsSync(vaultDir)) {
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  }

  atomicWriteVaultFile(vaultPath, JSON.stringify(envelope, null, 2), options);

  // Verify the newly written vault file decrypts and validates cleanly BEFORE updating
  // migration state or clearing the invalidation tombstone.
  try {
    const rawCheck = fs.readFileSync(vaultPath, 'utf8');
    const envCheck = JSON.parse(rawCheck);
    if (!envCheck || !envCheck.ciphertext || envCheck.mode !== protectionMode) {
      throw new Error('Written vault envelope failed structural verification.');
    }
    const decryptedCheck = isWindows
      ? dpapiUnprotect(envCheck.ciphertext, 'CurrentUser')
      : fallbackUnprotect(envCheck.ciphertext, vaultDir);
    const parsedCheck = JSON.parse(decryptedCheck);
    validateCredentialPayload(parsedCheck, options);
    if (
      parsedCheck.installationId !== cleanCreds.installationId ||
      parsedCheck.branchId !== cleanCreds.branchId ||
      parsedCheck.apiKey !== cleanCreds.apiKey ||
      parsedCheck.endpoint !== cleanCreds.endpoint
    ) {
      throw new Error('Decrypted credentials mismatch after vault write.');
    }
  } catch (verifyErr) {
    inMemoryCachedCredentials = null;
    const err = new Error(`Post-write vault validation failed before clearing invalidation tombstone: ${verifyErr.message}`);
    err.code = verifyErr.code || 'VAULT_POST_WRITE_VALIDATION_FAILED';
    throw err;
  }

  // Record explicit universal_initialized migration state in BOTH the independent
  // machine-level anchor (FIRST) and `sync-state/vault_migration_state.json`
  // (legacy fallback permanently disabled even if vault/ AND sync-state/ are later deleted).
  writeMigrationAnchor({
    state: 'universal_initialized',
    legacyFallbackAllowed: false,
    reason: 'credentials_saved'
  }, options);

  writeMigrationState({
    state: 'universal_initialized',
    legacyFallbackAllowed: false,
    reason: 'credentials_saved'
  }, options);

  // Only AFTER new credentials are written & validated, clear the invalidation tombstone.
  // Never swallow errors here: if invalidation remains on disk, fail closed rather than
  // reporting a successful activation that would fail to load after restart.
  try {
    clearLegacyFallbackSuppression(options);
  } catch (clearMarkerErr) {
    inMemoryCachedCredentials = null;
    if (!clearMarkerErr.code) clearMarkerErr.code = 'VAULT_INVALIDATION_CLEAR_FAILED';
    throw clearMarkerErr;
  }
  inMemoryCachedCredentials = cleanCreds;

  return true;
}

/**
 * Retrieve and decrypt branch installation credentials from vault.
 * Fails closed on Windows/production for non-CurrentUser DPAPI or fallback modes.
 * Also refuses to load both primary and legacy credentials whenever the durable
 * invalidation tombstone is present or indeterminate.
 *
 * @param {Object} [options={}]
 * @returns {Object}
 */
function getCredentials(options = {}) {
  const resolved = resolveExistingVaultLocation(process.env, options);
  const vaultDir = resolved.vaultDir;
  const vaultPath = resolved.vaultPath;
  if (vaultDir) {
    assertSystemVaultOwner({ ...options, vaultDir });
  }

  if (resolved.invalidated) {
    inMemoryCachedCredentials = null;
    if (resolved.indeterminate) {
      if (resolved.errorCode === 'DPAPI_SYSTEM_IDENTITY_REQUIRED') {
        const sidErr = new Error(resolved.diagnostic || 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
        sidErr.code = 'DPAPI_SYSTEM_IDENTITY_REQUIRED';
        throw sidErr;
      }
      const err = new Error(
        resolved.diagnostic || 'Vault invalidation state is indeterminate; refusing to load credentials fail-closed.'
      );
      err.code = 'VAULT_INVALIDATION_STATE_INDETERMINATE';
      err.causeCode = resolved.errorCode || null;
      err.vaultInvalidated = true;
      err.indeterminate = true;
      throw err;
    }
    const err = new Error('Branch installation credentials have been invalidated. Complete a new branch activation to reconnect.');
    err.code = 'CREDENTIALS_UNAVAILABLE';
    err.vaultInvalidated = true;
    throw err;
  }

  if (inMemoryCachedCredentials && !options.forceReload) {
    return inMemoryCachedCredentials;
  }

  if (!fs.existsSync(vaultPath)) {
    const err = new Error('Branch installation credentials not found. Device must be provisioned.');
    err.code = 'CREDENTIALS_UNAVAILABLE';
    throw err;
  }

  let envelope;
  try {
    const raw = fs.readFileSync(vaultPath, 'utf8');
    envelope = JSON.parse(raw);
  } catch (readErr) {
    const err = new Error(`Vault file corrupted or unreadable: ${readErr.message}`);
    err.code = 'VAULT_FILE_CORRUPTED';
    throw err;
  }

  if (!envelope || !envelope.ciphertext) {
    const err = new Error('Invalid vault envelope structure');
    err.code = 'INVALID_ENVELOPE';
    throw err;
  }

  const isWindows = process.platform === 'win32';
  const isProd = options.forceProduction === true || isProductionVaultContext(process.env, vaultDir);

  if ((isWindows || isProd) && envelope.mode !== 'windows_dpapi') {
    const err = new Error(
      `VAULT_DOWNGRADE_REJECTED: Rejected vault envelope mode "${envelope.mode}". Windows and production deployments strictly require Windows DPAPI CurrentUser protection.`
    );
    err.code = 'VAULT_DOWNGRADE_REJECTED';
    throw err;
  }

  if (envelope.scope && envelope.scope !== 'CurrentUser') {
    const err = new Error(
      `VAULT_SCOPE_VIOLATION: Rejected vault scope "${envelope.scope}". Branch vault strictly enforces CurrentUser scope.`
    );
    err.code = 'VAULT_SCOPE_VIOLATION';
    throw err;
  }

  let decryptedJson;
  try {
    if (envelope.mode === 'windows_dpapi') {
      decryptedJson = dpapiUnprotect(envelope.ciphertext, 'CurrentUser');
    } else if (envelope.mode === 'dev_vault_aes256_gcm' && !isWindows && !isProd) {
      decryptedJson = fallbackUnprotect(envelope.ciphertext, vaultDir);
    } else {
      throw new Error(`Unsupported vault protection mode: ${envelope.mode}`);
    }
  } catch (decErr) {
    const err = new Error(`Failed to decrypt branch credentials: ${decErr.message}. Ensure this process is running under NT AUTHORITY\\SYSTEM.`);
    err.code = decErr.code || 'DPAPI_DECRYPTION_FAILED';
    throw err;
  }

  let creds;
  try {
    creds = JSON.parse(decryptedJson);
    validateCredentialPayload(creds, options);
  } catch (parseErr) {
    const err = new Error(`Decrypted credentials payload invalid: ${parseErr.message}`);
    err.code = parseErr.code || 'INVALID_CREDENTIALS_SCHEMA';
    throw err;
  }

  inMemoryCachedCredentials = creds;
  return creds;
}

/**
 * Check if installation credentials are configured and accessible.
 */
function hasCredentials(options = {}) {
  try {
    const creds = getCredentials(options);
    return Boolean(creds && creds.apiKey);
  } catch (_) {
    return false;
  }
}

/**
 * Rotate installation API key without altering branch/installation identifiers.
 */
function rotateCredentials(newApiKey, options = {}) {
  const expectedVaultDir = getExpectedVaultDir();
  assertSystemVaultOwner({ ...options, vaultDir: expectedVaultDir });
  const current = getCredentials(options);
  return saveCredentials({
    ...current,
    apiKey: newApiKey,
    rotatedAt: new Date().toISOString()
  }, options);
}

/**
 * Fast, non-blocking read of already-decrypted portal URL in memory (zero disk/subprocess I/O).
 * Returns null if credentials have not been loaded into memory yet.
 */
function getCachedPortalUrl() {
  return (inMemoryCachedCredentials && typeof inMemoryCachedCredentials.portalUrl === 'string' && inMemoryCachedCredentials.portalUrl.trim())
    ? inMemoryCachedCredentials.portalUrl.trim()
    : null;
}

/**
 * Fast, non-blocking read of the in-memory public tracking base URL (the separate
 * Public Services site advertised by the Head Office Portal). Null if not loaded.
 */
function getCachedPublicTrackingBaseUrl() {
  const value = inMemoryCachedCredentials && inMemoryCachedCredentials.publicTrackingBaseUrl;
  return (typeof value === 'string' && value.trim()) ? value.trim() : null;
}

/**
 * Retrieve a secret-free summary of the DPAPI vault state for admin diagnostics and UI display.
 * SECURITY: Never returns plaintext apiKey or ciphertext.
 */
function getVaultSummary(options = {}) {
  const resolved = resolveExistingVaultLocation(process.env, options);
  const vaultPath = resolved.vaultPath;
  const vaultPathSource = resolved.source;
  const vaultInvalidated = Boolean(resolved.invalidated);
  const vaultInvalidationState = resolved.indeterminate
    ? 'indeterminate'
    : (vaultInvalidated ? 'present' : 'absent');
  const legacyFallbackSuppressed = Boolean(resolved.legacySuppressed);
  const rawVaultFileExists = Boolean(vaultPath && fs.existsSync(vaultPath));
  const vaultFileExists = !vaultInvalidated && rawVaultFileExists;
  const isWindows = process.platform === 'win32';

  let envelopeMeta = null;
  if (vaultFileExists) {
    try {
      const raw = fs.readFileSync(vaultPath, 'utf8');
      const parsed = JSON.parse(raw);
      envelopeMeta = {
        mode: parsed.mode || null,
        scope: parsed.scope || null,
        savedAt: parsed.savedAt || null
      };
    } catch (_) {
      envelopeMeta = null;
    }
  }

  try {
    const creds = getCredentials(options);
    return {
      configured: true,
      vaultFileExists: true,
      vaultPathSource,
      vaultInvalidated: false,
      vaultInvalidationState: 'absent',
      legacyFallbackSuppressed,
      protectionMode: envelopeMeta?.mode || (isWindows ? 'windows_dpapi' : 'dev_vault_aes256_gcm'),
      protectionScope: envelopeMeta?.scope || (isWindows ? 'CurrentUser' : 'local_dev'),
      installationId: creds.installationId,
      branchId: creds.branchId,
      branchCode: creds.branchCode || null,
      branchName: creds.branchName || null,
      installationCode: creds.installationCode || null,
      installationName: creds.installationName || null,
      portalUrl: creds.portalUrl || null,
      keyPrefix: creds.apiKey ? creds.apiKey.slice(0, 16) : null,
      maskedApiKey: maskSecret(creds.apiKey),
      endpointDisplay: redactEndpointForDisplay(creds.endpoint),
      registeredAt: creds.registeredAt || envelopeMeta?.savedAt || null,
      rotatedAt: creds.rotatedAt || null,
      updatedAt: creds.updatedAt || envelopeMeta?.savedAt || null,
      vaultErrorCode: null,
      vaultError: null
    };
  } catch (err) {
    return {
      configured: false,
      vaultFileExists,
      vaultPathSource,
      vaultInvalidated,
      vaultInvalidationState,
      legacyFallbackSuppressed,
      protectionMode: envelopeMeta?.mode || (isWindows ? 'windows_dpapi' : 'dev_vault_aes256_gcm'),
      protectionScope: envelopeMeta?.scope || (isWindows ? 'CurrentUser' : 'local_dev'),
      installationId: null,
      branchId: null,
      branchCode: null,
      branchName: null,
      installationCode: null,
      installationName: null,
      portalUrl: null,
      keyPrefix: null,
      maskedApiKey: null,
      endpointDisplay: null,
      registeredAt: null,
      rotatedAt: null,
      updatedAt: null,
      vaultErrorCode: err.code || 'CREDENTIALS_UNAVAILABLE',
      vaultError: err.code === 'CREDENTIALS_UNAVAILABLE'
        ? null
        : (resolved.diagnostic || redactSensitiveError(err.message))
    };
  }
}

/**
 * Invalidate and wipe credentials from in-memory cache and primary local vault file.
 *
 * CRITICAL ORDERING & INDEPENDENCE (Phase 1A-R6):
 *  1. Persist `disconnected` (`legacyFallbackAllowed: false`) into the INDEPENDENT machine-level
 *     migration anchor (Windows Registry) FIRST — outside both `vault/` and `sync-state/`.
 *  2. Independently attempt `sync-state/vault_migration_state.json` (`disconnected`), even if step 1 failed.
 *  3. Independently attempt `sync-state/legacy_fallback.disabled` tombstone, even if step 1 OR step 2 failed.
 *  4. Record each operation's success and error. Do NOT delete the primary credential file or report
 *     successful disconnect unless ALL required durable security-state operations succeeded.
 *  5. Delete the primary vault file (`branch_installation.dpapi`) only after all 3 durable stores succeed.
 *  6. Never delete or modify legacy `C:\ProgramData\HospitalQMS-IBCC-Lahore\vault\branch_installation.dpapi`.
 */
function clearCredentials(options = {}) {
  const expectedVaultDir = getExpectedVaultDir();
  const expectedStateDir = getExpectedSecurityStateDir();
  assertSystemVaultOwner({ ...options, vaultDir: expectedVaultDir });
  assertSystemVaultOwner({ ...options, vaultDir: expectedStateDir });
  inMemoryCachedCredentials = null;

  const operations = {
    anchorWritten: false,
    anchorError: null,
    migrationStateWritten: false,
    migrationStateError: null,
    invalidationMarkerWritten: false,
    invalidationMarkerError: null,
    primaryFileDeleted: false
  };
  let anchorErr = null;
  let migStateErr = null;
  let invMarkerErr = null;

  if (options.suppressLegacyFallback !== false) {
    const reason = options.reason || 'disconnect';

    // 1. Write `disconnected` to the INDEPENDENT machine-level anchor FIRST.
    try {
      writeMigrationAnchor({
        state: 'disconnected',
        legacyFallbackAllowed: false,
        reason
      }, options);
      operations.anchorWritten = true;
    } catch (err) {
      anchorErr = err;
      operations.anchorError = redactSensitiveError(err.message);
    }

    // 2. Independently attempt filesystem migration-state persistence (`disconnected`).
    try {
      writeMigrationState({
        state: 'disconnected',
        legacyFallbackAllowed: false,
        reason
      }, options);
      operations.migrationStateWritten = true;
    } catch (err) {
      migStateErr = err;
      operations.migrationStateError = redactSensitiveError(err.message);
    }

    // 3. Independently attempt filesystem invalidation-tombstone persistence, EVEN IF step 1 or step 2 failed!
    try {
      writeVaultInvalidationMarker(reason, options);
      operations.invalidationMarkerWritten = true;
    } catch (err) {
      invMarkerErr = err;
      operations.invalidationMarkerError = redactSensitiveError(err.message);
    }

    // 4. Do NOT delete primary credential file or report success unless ALL required durable operations succeeded.
    if (!operations.anchorWritten || !operations.migrationStateWritten || !operations.invalidationMarkerWritten) {
      const failedParts = [];
      if (!operations.anchorWritten) failedParts.push(`migration anchor (${operations.anchorError || 'failed'})`);
      if (!operations.migrationStateWritten) failedParts.push(`migration state (${operations.migrationStateError || 'failed'})`);
      if (!operations.invalidationMarkerWritten) failedParts.push(`invalidation tombstone (${operations.invalidationMarkerError || 'failed'})`);
      const primaryErr = anchorErr || migStateErr || invMarkerErr;
      const wrapped = new Error(`Disconnect durable security-state persistence incomplete: ${failedParts.join('; ')}.`);
      wrapped.code = (primaryErr && primaryErr.code) || (anchorErr ? 'MIGRATION_ANCHOR_WRITE_FAILED' : 'VAULT_INVALIDATION_FAILED');
      wrapped.anchorWritten = operations.anchorWritten;
      wrapped.migrationStateWritten = operations.migrationStateWritten;
      wrapped.invalidationMarkerWritten = operations.invalidationMarkerWritten;
      wrapped.operations = operations;
      wrapped.cause = primaryErr;
      throw wrapped;
    }
  }

  // 5. All durable security-state writes succeeded; explicitly inspect primary vault path
  //    so only positively confirmed ENOENT is treated as absent. Present entries (including
  //    dangling symlinks) are unlinked; indeterminate paths and deletion errors are surfaced.
  const vaultPath = path.join(expectedVaultDir, VAULT_FILE_NAME);
  const primaryInspection = inspectPathPresence(vaultPath, 'primary_vault_file');
  operations.primaryPathState = primaryInspection.state;

  if (primaryInspection.state === 'indeterminate') {
    const err = new Error(
      `Unable to inspect primary vault file during disconnect (${primaryInspection.errorCode || 'PATH_INSPECTION_FAILED'}): ${primaryInspection.diagnostic || 'primary vault path state is indeterminate.'}`
    );
    err.code = primaryInspection.errorCode === 'EACCES' || primaryInspection.errorCode === 'EPERM' || primaryInspection.errorCode === 'EBUSY'
      ? 'VAULT_DELETE_FAILED'
      : (primaryInspection.errorCode || 'VAULT_DELETE_FAILED');
    err.causeCode = primaryInspection.errorCode || null;
    err.anchorWritten = operations.anchorWritten;
    err.migrationStateWritten = operations.migrationStateWritten;
    err.invalidationMarkerWritten = operations.invalidationMarkerWritten;
    err.operations = operations;
    throw err;
  }

  if (primaryInspection.state === 'present') {
    try {
      fs.unlinkSync(vaultPath);
      operations.primaryFileDeleted = true;
    } catch (unlinkErr) {
      const err = new Error(`Failed to delete primary vault file after writing disconnected anchor, migration state, and invalidation tombstone: ${unlinkErr.message}`);
      err.code = unlinkErr.code === 'EPERM' || unlinkErr.code === 'EBUSY' || unlinkErr.code === 'EACCES'
        ? 'VAULT_DELETE_FAILED'
        : (unlinkErr.code || 'VAULT_DELETE_FAILED');
      err.causeCode = unlinkErr.code || null;
      err.anchorWritten = operations.anchorWritten;
      err.migrationStateWritten = operations.migrationStateWritten;
      err.invalidationMarkerWritten = operations.invalidationMarkerWritten;
      err.operations = operations;
      err.cause = unlinkErr;
      throw err;
    }
  }

  return operations;
}

function resetCache() {
  inMemoryCachedCredentials = null;
}

function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return '[NONE]';
  if (secret.length <= 16) return '***';
  return secret.slice(0, 16) + '...' + secret.slice(-4);
}

module.exports = {
  SYSTEM_SID,
  DPAPI_ENTROPY_SALT,
  LEGACY_DPAPI_ENTROPY_SALTS,
  saveCredentials,
  getCredentials,
  hasCredentials,
  getVaultSummary,
  getCachedPortalUrl,
  getCachedPublicTrackingBaseUrl,
  rotateCredentials,
  clearCredentials,
  resetCache,
  maskSecret,
  resolveVaultFilePath,
  resolveVaultDir,
  getExpectedVaultDir,
  getExpectedSecurityStateDir,
  resolveSecurityStateDir,
  resolveExistingVaultLocation,
  getLegacySuppressionMarkerPath,
  getVaultInvalidationMarkerPath,
  getMigrationStatePath,
  inspectPathPresence,
  inspectMarkerFile,
  inspectVaultInvalidationMarker,
  inspectMigrationState,
  writeMigrationState,
  getMigrationAnchorDescriptor,
  inspectMigrationAnchor,
  writeFileMigrationAnchor,
  writeMigrationAnchor,
  bootstrapMigrationAnchorIfAbsent,
  evaluateMigrationSecurityState,
  inspectSecurityStateForWorkers,
  validateParsedAnchorRecord,
  validateLegacyCredentialFileForMigration,
  deleteTestMigrationAnchorForTest,
  MIGRATION_ANCHOR_PROD_SUBKEY,
  isVaultInvalidated,
  isLegacyFallbackSuppressed,
  writeVaultInvalidationMarker,
  suppressLegacyFallback,
  clearLegacyFallbackSuppression,
  SECURITY_STATE_DIR_NAME,
  LEGACY_FALLBACK_SUPPRESSION_FILE,
  PAUSE_INTENT_FILE,
  MIGRATION_STATE_FILE,
  getPauseIntentPath,
  readDurablePauseIntent,
  hasDurablePauseIntent,
  writeDurablePauseIntent,
  clearDurablePauseIntent,
  hardenWindowsAcl,
  dpapiProtect,
  dpapiUnprotect,
  fallbackProtect,
  fallbackUnprotect,
  validateCredentialPayload,
  assertSystemVaultOwner,
  getCurrentWindowsSid,
  isRunningAsSystem,
  isProductionVaultContext,
  setSidResolverForTest
};
