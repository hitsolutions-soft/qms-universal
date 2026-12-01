'use strict';

/**
 * ============================================================================
 * Branch Credential Vault — Windows DPAPI Protected Store
 * ============================================================================
 *
 * Target: Hospital-QMS IBCC Lahore Installation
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
  getLahoreProgramDataDir,
  getBranch1ProgramDataDir,
  isLahoreDev,
  isPeshawarDev
} = require('../config/qmsRuntimePaths');
const { validateHeadOfficeUrl, redactEndpointForDisplay, redactSensitiveError } = require('../utils/headOfficeUrlValidator');

const VAULT_FILE_NAME = 'branch_installation.dpapi';
const DPAPI_ENTROPY_SALT = 'hitzqms-ibcc-lahore-branch-vault-v1';
const SYSTEM_SID = 'S-1-5-18';
const VALID_ALGORITHM = 'aes-256-gcm';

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

  const exe = getPowerShellExe();
  const out = execFileSync(
    exe,
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SID_SCRIPT],
    {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000
    }
  );
  return String(out || '').trim();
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
    const lahoreProdDir = path.resolve(getLahoreProgramDataDir(env)).toLowerCase();
    const branch1ProdDir = path.resolve(getBranch1ProgramDataDir(env)).toLowerCase();
    const underMachineProgramData =
      normalizedTarget === lahoreProdDir ||
      normalizedTarget.startsWith(lahoreProdDir + path.sep) ||
      normalizedTarget === branch1ProdDir ||
      normalizedTarget.startsWith(branch1ProdDir + path.sep);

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
 * Compute expected vault directory path without creating directories or modifying ACLs.
 */
function getExpectedVaultDir() {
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
 * Resolve directory path for vault storage.
 * Production mode fails closed to the machine ProgramData vault dir rather than
 * silently diverting credentials to backend/data.
 */
function resolveVaultDir() {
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
 * Windows DPAPI Unprotect wrapper via PowerShell.
 */
function dpapiUnprotect(b64Ciphertext, scope = 'CurrentUser') {
  if (!b64Ciphertext || typeof b64Ciphertext !== 'string') {
    throw new Error('dpapiUnprotect requires a non-empty base64 ciphertext string');
  }
  const validScope = scope === 'LocalMachine' ? 'LocalMachine' : 'CurrentUser';
  const b64Salt = Buffer.from(DPAPI_ENTROPY_SALT, 'utf8').toString('base64');

  const exe = getPowerShellExe();
  const inputPayload = JSON.stringify({
    ciphertext: b64Ciphertext.trim(),
    salt: b64Salt,
    scope: validScope
  });

  const result = execFileSync(
    exe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_UNPROTECT_SCRIPT],
    {
      input: inputPayload,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
      maxBuffer: 10 * 1024 * 1024
    }
  );

  return Buffer.from(result.trim(), 'base64').toString('utf8');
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

  validateHeadOfficeUrl(endpoint, options);
}

/**
 * Hardens Windows NTFS Access Control List (ACL) on the vault file or directory.
 * Ensures BUILTIN\Users has no read, write, or creation access.
 */
function hardenWindowsAcl(targetPath) {
  if (process.platform !== 'win32') return;
  try {
    const absPath = path.resolve(targetPath);
    if (!fs.existsSync(absPath)) return;
    const isDir = fs.statSync(absPath).isDirectory();
    const permSpec = isDir ? ':(OI)(CI)(F)' : ':(F)';
    const exe = getIcaclsExe();
    const targetFolder = isDir ? absPath : path.dirname(absPath);
    const grants = [`SYSTEM${permSpec}`, `Administrators${permSpec}`];
    if (!isProductionVaultContext(process.env, targetFolder)) {
      const currentUser = process.env.USERNAME || process.env.USER;
      if (currentUser && currentUser.toUpperCase() !== 'SYSTEM') {
        grants.unshift(`${currentUser}${permSpec}`);
      }
    }
    execFileSync(exe, [absPath, '/inheritance:r', '/grant:r', ...grants], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000
    });
  } catch (_) {}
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

  fs.writeFileSync(vaultPath, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });
  hardenWindowsAcl(vaultPath);
  inMemoryCachedCredentials = cleanCreds;

  return true;
}

/**
 * Retrieve and decrypt branch installation credentials from vault.
 * Fails closed on Windows/production for non-CurrentUser DPAPI or fallback modes.
 *
 * @param {Object} [options={}]
 * @returns {Object}
 */
function getCredentials(options = {}) {
  const expectedVaultDir = getExpectedVaultDir();
  assertSystemVaultOwner({ ...options, vaultDir: expectedVaultDir });

  if (inMemoryCachedCredentials && !options.forceReload) {
    return inMemoryCachedCredentials;
  }

  const vaultDir = expectedVaultDir;
  const vaultPath = path.join(vaultDir, VAULT_FILE_NAME);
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
 * Retrieve a secret-free summary of the DPAPI vault state for admin diagnostics and UI display.
 * SECURITY: Never returns plaintext apiKey or ciphertext.
 */
function getVaultSummary(options = {}) {
  const expectedVaultDir = getExpectedVaultDir();
  const vaultPath = path.join(expectedVaultDir, VAULT_FILE_NAME);
  const vaultFileExists = fs.existsSync(vaultPath);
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
      vaultError: err.code === 'CREDENTIALS_UNAVAILABLE' ? null : redactSensitiveError(err.message)
    };
  }
}

/**
 * Wipe credentials from in-memory cache and local vault file.
 */
function clearCredentials(options = {}) {
  const expectedVaultDir = getExpectedVaultDir();
  assertSystemVaultOwner({ ...options, vaultDir: expectedVaultDir });
  inMemoryCachedCredentials = null;
  const vaultPath = path.join(expectedVaultDir, VAULT_FILE_NAME);
  if (fs.existsSync(vaultPath)) {
    fs.unlinkSync(vaultPath);
  }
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
  saveCredentials,
  getCredentials,
  hasCredentials,
  getVaultSummary,
  rotateCredentials,
  clearCredentials,
  resetCache,
  maskSecret,
  resolveVaultFilePath,
  resolveVaultDir,
  hardenWindowsAcl,
  dpapiProtect,
  dpapiUnprotect,
  fallbackProtect,
  fallbackUnprotect,
  validateCredentialPayload,
  assertSystemVaultOwner,
  getCurrentWindowsSid,
  isProductionVaultContext,
  setSidResolverForTest
};
