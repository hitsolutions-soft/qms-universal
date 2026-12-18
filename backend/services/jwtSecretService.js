'use strict';

/**
 * ============================================================================
 * JWT Secret Service — Secure Persistent Key Management for QMS Universal
 * ============================================================================
 *
 * Security Level: Critical
 * Milestone: M2.1 (Phase 02 Architecture & Security Modernization)
 *
 * ARCHITECTURAL REQUIREMENTS:
 * 1. Cryptographically Secure Generation:
 *    Generates 256-bit high-entropy keys using Node.js `crypto.randomBytes(32)`.
 *    Zero use of static strings, Math.random(), timestamps, or predictable seeds.
 * 2. Hardware / OS Protection via Windows DPAPI:
 *    On Windows operating systems, signing keys are encrypted at rest using
 *    Windows DPAPI (Data Protection API) with CurrentUser scope and entropy salt,
 *    tied to the machine and local Windows service account.
 * 3. Lifecycle Stability Across Restarts:
 *    Existing signing keys are safely decrypted and reused across application
 *    restarts, preserving valid counter, staff, and kiosk authentication sessions.
 * 4. Zero Insecure Fallback (Fail-Closed):
 *    Hardcoded defaults (such as 'your-jwt-secret-key-here') are strictly rejected.
 *    If keys cannot be safely retrieved or decrypted, startup fails closed immediately.
 * 5. Secret Non-Disclosure:
 *    Signing secrets are NEVER returned via API endpoints, logs, or renderer IPC.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const branchVault = require('./branchVault');

const JWT_VAULT_FILE_NAME = 'jwt_secrets.dpapi';
const MIN_SECRET_ENTROPY_BYTES = 32; // 256 bits
const MIN_SECRET_HEX_LENGTH = 64;    // 32 bytes in hex = 64 chars

/**
 * Insecure strings, predictable placeholders, and historical defaults that
 * must NEVER be accepted as JWT signing secrets.
 */
const INSECURE_DEFAULT_PATTERNS = [
  'your-jwt-secret-key-here',
  'your-refresh-secret-key-here',
  'hospital-qms-vault-protected-default-seed',
  'super-secret-jwt-key-for-local-testing-only-do-not-use-in-production',
  'default-secret',
  'jwt-secret',
  'changeme',
  'secret123',
  '12345678',
  'test-secret'
];

let inMemorySecrets = null;

/**
 * Determine the file path for persistent JWT secret storage.
 * Places the vault file inside the established QMS vault directory.
 *
 * @returns {string} Absolute path to jwt_secrets.dpapi
 */
function resolveJwtVaultFilePath() {
  if (process.env.QMS_TEST_JWT_VAULT_PATH) {
    const testDir = path.dirname(process.env.QMS_TEST_JWT_VAULT_PATH);
    if (!fs.existsSync(testDir)) {
      try { fs.mkdirSync(testDir, { recursive: true, mode: 0o700 }); } catch (_) {}
    }
    return process.env.QMS_TEST_JWT_VAULT_PATH;
  }
  return path.join(branchVault.resolveVaultDir(), JWT_VAULT_FILE_NAME);
}

/**
 * Evaluates whether a candidate string is an insecure default or lacks sufficient entropy.
 *
 * @param {string} secretCandidate
 * @returns {boolean} True if candidate is considered insecure
 */
function isInsecureSecret(secretCandidate) {
  if (!secretCandidate || typeof secretCandidate !== 'string') {
    return true;
  }
  const trimmed = secretCandidate.trim();
  if (trimmed.length < MIN_SECRET_ENTROPY_BYTES) {
    return true;
  }

  const normalized = trimmed.toLowerCase();
  for (const pattern of INSECURE_DEFAULT_PATTERNS) {
    if (normalized === pattern.toLowerCase() || normalized.includes(pattern.toLowerCase())) {
      return true;
    }
  }

  // Reject strings with minimal character diversity (e.g. repeated single characters)
  const uniqueChars = new Set(trimmed);
  if (uniqueChars.size < 8) {
    return true;
  }

  return false;
}

/**
 * Validates a secret string, throwing an explicit security exception if invalid.
 *
 * @param {string} secret
 * @param {string} secretType - Label for diagnostic messaging ('JWT_SECRET' or 'JWT_REFRESH_SECRET')
 * @returns {string} Trimmed valid secret
 */
function validateSecretOrThrow(secret, secretType = 'JWT_SECRET') {
  if (isInsecureSecret(secret)) {
    const err = new Error(
      `[SECURITY ERROR] ${secretType} is missing, insecure, or matches a prohibited default string. ` +
      `QMS Universal requires a cryptographically secure key of at least 256 bits.`
    );
    err.code = 'CRITICAL_SECURITY_INSECURE_JWT_SECRET';
    throw err;
  }
  return secret.trim();
}

/**
 * Generates a cryptographically strong 256-bit random hexadecimal secret.
 *
 * @returns {string} 64-character hexadecimal string
 */
function generateCryptographicSecret() {
  return crypto.randomBytes(MIN_SECRET_ENTROPY_BYTES).toString('hex');
}

/**
 * Encrypts and persists JWT secrets to disk using DPAPI or authenticated fallback.
 *
 * @param {Object} secretBundle
 * @param {string} secretBundle.jwtSecret
 * @param {string} secretBundle.jwtRefreshSecret
 * @returns {boolean}
 */
function persistJwtSecrets(secretBundle) {
  const filePath = resolveJwtVaultFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  branchVault.hardenWindowsAcl(dir);

  const payload = {
    jwtSecret: validateSecretOrThrow(secretBundle.jwtSecret, 'JWT_SECRET'),
    jwtRefreshSecret: validateSecretOrThrow(secretBundle.jwtRefreshSecret, 'JWT_REFRESH_SECRET'),
    createdAt: new Date().toISOString(),
    version: 1
  };

  const jsonStr = JSON.stringify(payload);
  const isWindows = process.platform === 'win32';
  let encryptedPayload;
  let mode;
  let scope = null;

  try {
    if (isWindows) {
      scope = process.env.QMS_DPAPI_SCOPE || 'CurrentUser';
      encryptedPayload = branchVault.dpapiProtect(jsonStr, scope);
      mode = 'windows_dpapi';
    } else {
      encryptedPayload = branchVault.fallbackProtect(jsonStr);
      mode = 'aes256_gcm_fallback';
    }
  } catch (encErr) {
    const err = new Error(`Failed to encrypt JWT secrets via ${isWindows ? 'DPAPI' : 'fallback'}: ${encErr.message}`);
    err.code = 'ENCRYPTION_FAILED';
    throw err;
  }

  let ownerSid = null;
  if (isWindows) {
    try {
      ownerSid = branchVault.getCurrentWindowsSid();
    } catch (_) {
      ownerSid = null;
    }
  }

  const envelope = {
    version: '1.0.0',
    type: 'jwt_secrets',
    mode,
    ...(scope ? { scope } : {}),
    ...(ownerSid ? { ownerSid } : {}),
    ciphertext: encryptedPayload,
    savedAt: new Date().toISOString()
  };

  // F-05: Atomic and crash-safe vault persistence
  const tempFilePath = `${filePath}.tmp.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const backupFilePath = `${filePath}.bak`;
  const serialized = JSON.stringify(envelope, null, 2);

  // 1. Write to temporary file with restrictive permissions and sync to physical storage
  const fd = fs.openSync(tempFilePath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // 2. Verify temporary file integrity and decryptability before committing
  try {
    const tempRaw = fs.readFileSync(tempFilePath, 'utf8');
    const tempEnvelope = JSON.parse(tempRaw);
    if (!tempEnvelope || !tempEnvelope.ciphertext) {
      throw new Error('Temporary vault envelope verification failed: missing ciphertext');
    }
    let tempDecrypted;
    if (tempEnvelope.mode === 'windows_dpapi') {
      tempDecrypted = branchVault.dpapiUnprotect(tempEnvelope.ciphertext, tempEnvelope.scope || scope || 'CurrentUser');
    } else {
      tempDecrypted = branchVault.fallbackUnprotect(tempEnvelope.ciphertext);
    }
    const tempParsed = JSON.parse(tempDecrypted);
    if (tempParsed.jwtSecret !== payload.jwtSecret || tempParsed.jwtRefreshSecret !== payload.jwtRefreshSecret) {
      throw new Error('Temporary vault payload verification failed: secret mismatch');
    }
  } catch (verifyErr) {
    try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch (_) {}
    const err = new Error(`Vault verification prior to commit failed: ${verifyErr.message}`);
    err.code = 'VAULT_VERIFICATION_FAILED';
    throw err;
  }

  // 3. Apply restrictive ACLs to temporary file
  branchVault.hardenWindowsAcl(tempFilePath);

  // 4. Preserve backup and atomically replace target vault file
  if (fs.existsSync(filePath)) {
    try { fs.copyFileSync(filePath, backupFilePath); } catch (_) {}
  }

  try {
    try {
      fs.renameSync(tempFilePath, filePath);
    } catch (renameErr) {
      // Fallback on Windows if direct rename is momentarily locked by file watchers
      fs.copyFileSync(tempFilePath, filePath);
      try { fs.unlinkSync(tempFilePath); } catch (_) {}
    }
    branchVault.hardenWindowsAcl(filePath);
    try { if (fs.existsSync(backupFilePath)) fs.unlinkSync(backupFilePath); } catch (_) {}
  } catch (replaceErr) {
    if (fs.existsSync(backupFilePath) && !fs.existsSync(filePath)) {
      try { fs.copyFileSync(backupFilePath, filePath); } catch (_) {}
    }
    try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch (_) {}
    const err = new Error(`Failed to atomically replace JWT vault file: ${replaceErr.message}`);
    err.code = 'VAULT_PERSISTENCE_FAILED';
    throw err;
  }

  return true;
}

/**
 * Reads and decrypts stored JWT secrets from the DPAPI-protected file.
 *
 * @returns {Object|null} Decrypted payload or null if file does not exist
 */
function loadPersistedJwtSecrets() {
  const filePath = resolveJwtVaultFilePath();
  if (!fs.existsSync(filePath)) {
    return null;
  }

  let envelope;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    envelope = JSON.parse(raw);
  } catch (readErr) {
    const err = new Error(`JWT vault file corrupted or unreadable: ${readErr.message}`);
    err.code = 'JWT_VAULT_CORRUPTED';
    throw err;
  }

  if (!envelope || !envelope.ciphertext) {
    const err = new Error('Invalid JWT vault envelope structure');
    err.code = 'INVALID_JWT_ENVELOPE';
    throw err;
  }

  const isWindows = process.platform === 'win32';

  // F-01: Windows production mode downgrade prevention
  if (isWindows && envelope.mode !== 'windows_dpapi') {
    const isExplicitNonProdTest =
      process.env.NODE_ENV === 'test' &&
      process.env.QMS_ALLOW_INSECURE_TEST_FALLBACK === '1';

    if (!isExplicitNonProdTest) {
      const err = new Error(
        `[SECURITY CRITICAL] Rejected vault envelope mode "${envelope.mode}". ` +
        `Windows production deployments strictly require genuine Windows DPAPI protection (windows_dpapi). ` +
        `AES-GCM fallback envelopes are strictly rejected on Windows.`
      );
      err.code = 'JWT_SECURITY_DOWNGRADE_REJECTED';
      throw err;
    }
  }

  let decryptedJson;
  try {
    if (envelope.mode === 'windows_dpapi') {
      const scope = envelope.scope || process.env.QMS_DPAPI_SCOPE || 'CurrentUser';
      decryptedJson = branchVault.dpapiUnprotect(envelope.ciphertext, scope);
    } else if (envelope.mode === 'aes256_gcm_fallback') {
      decryptedJson = branchVault.fallbackUnprotect(envelope.ciphertext);
    } else {
      throw new Error(`Unsupported protection mode: ${envelope.mode}`);
    }
  } catch (decErr) {
    const err = new Error(`Failed to decrypt JWT secrets: ${decErr.message}`);
    err.code = 'JWT_DECRYPTION_FAILED';
    throw err;
  }

  let payload;
  try {
    payload = JSON.parse(decryptedJson);
  } catch (jsonErr) {
    const err = new Error('Decrypted JWT payload is malformed JSON');
    err.code = 'JWT_PAYLOAD_MALFORMED';
    throw err;
  }

  if (!payload || !payload.jwtSecret || !payload.jwtRefreshSecret) {
    const err = new Error('Decrypted JWT payload missing required secret keys');
    err.code = 'JWT_INCOMPLETE_PAYLOAD';
    throw err;
  }

  // Validate that stored secrets have not been tampered with or replaced with defaults
  validateSecretOrThrow(payload.jwtSecret, 'Stored JWT_SECRET');
  validateSecretOrThrow(payload.jwtRefreshSecret, 'Stored JWT_REFRESH_SECRET');

  return payload;
}

/**
 * Determines whether a DPAPI decryption error under NT AUTHORITY\SYSTEM reflects
 * an unreadable pre-SYSTEM / foreign-user-profile DPAPI envelope (e.g., sealed by
 * an interactive user prior to migrating the backend service to SYSTEM).
 */
function isRecoverableSystemDpapiMismatch(loadErr, filePath) {
  if (process.platform !== 'win32') return false;
  if (!loadErr || loadErr.code !== 'JWT_DECRYPTION_FAILED') return false;
  if (typeof branchVault.isRunningAsSystem !== 'function' || !branchVault.isRunningAsSystem()) {
    return false;
  }
  const msg = String(loadErr.message || '');
  const looksLikeDpapiPrincipalError =
    /CryptographicException|cannot find the path specified|Key not valid for use in specified state|Data is invalid|The parameter is incorrect/i.test(msg);
  if (!looksLikeDpapiPrincipalError) return false;
  try {
    if (!fs.existsSync(filePath)) return false;
    const envObj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!envObj || envObj.mode !== 'windows_dpapi' || !envObj.ciphertext) return false;
    // If envelope was already sealed by SYSTEM (S-1-5-18), do not silently mask tampering.
    if (envObj.ownerSid && String(envObj.ownerSid).toUpperCase() === branchVault.SYSTEM_SID) {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Initializes and retrieves the authoritative JWT secrets for the running application.
 *
 * LIFECYCLE:
 * 1. Checks in-memory cache.
 * 2. Checks explicit high-entropy test environment injection (e.g. CI runs).
 * 3. Reads existing DPAPI-encrypted secrets from disk (ensuring persistence across restarts).
 * 4. If running as NT AUTHORITY\SYSTEM and a legacy pre-SYSTEM DPAPI file cannot be decrypted,
 *    archives the legacy file safely and generates fresh SYSTEM-sealed 256-bit keys.
 * 5. If missing (first run), generates 256-bit cryptographic keys and encrypts via DPAPI.
 * 6. Synchronizes process.env.JWT_SECRET and process.env.JWT_REFRESH_SECRET.
 * 7. Fails closed if secrets are tampered/corrupted/downgraded or if default strings are detected.
 *
 * @param {Object} [options]
 * @param {boolean} [options.forceReload=false]
 * @returns {{ jwtSecret: string, jwtRefreshSecret: string }}
 */
function initJwtSecrets(options = {}) {
  if (inMemorySecrets && !options.forceReload) {
    return inMemorySecrets;
  }

  // Allow explicit non-default test environment keys when running automated tests
  const envAccessSecret = process.env.JWT_SECRET;
  const envRefreshSecret = process.env.JWT_REFRESH_SECRET;
  const isExplicitValidEnv =
    envAccessSecret &&
    !isInsecureSecret(envAccessSecret) &&
    envRefreshSecret &&
    !isInsecureSecret(envRefreshSecret);

  // If explicit secure keys are already provided in environment (e.g., container / test runner),
  // and no vault file exists, honor them.
  if (isExplicitValidEnv && !fs.existsSync(resolveJwtVaultFilePath())) {
    inMemorySecrets = {
      jwtSecret: envAccessSecret.trim(),
      jwtRefreshSecret: envRefreshSecret.trim()
    };
    persistJwtSecrets(inMemorySecrets);
    return inMemorySecrets;
  }

  // Attempt to load existing persistent secret
  let storedSecrets = null;
  const jwtVaultPath = resolveJwtVaultFilePath();
  try {
    storedSecrets = loadPersistedJwtSecrets();
  } catch (loadErr) {
    if (isRecoverableSystemDpapiMismatch(loadErr, jwtVaultPath)) {
      const archivePath = `${jwtVaultPath}.pre-system-migration.${Date.now()}.bak`;
      try {
        fs.renameSync(jwtVaultPath, archivePath);
        branchVault.hardenWindowsAcl(archivePath);
        console.warn(
          `⚠️ [JWT Security] Existing jwt_secrets.dpapi was sealed under a non-SYSTEM Windows account and cannot be decrypted by NT AUTHORITY\\SYSTEM. ` +
          `Archived legacy file to ${archivePath} and regenerating SYSTEM-sealed 256-bit JWT signing keys (existing browser sessions will sign in again; database records are untouched).`
        );
        storedSecrets = null;
      } catch (archiveErr) {
        console.error(`🛑 [JWT Security] Failed to archive legacy jwt_secrets.dpapi: ${archiveErr.message}`);
        throw loadErr;
      }
    } else {
      // If vault file is corrupted, tampered, downgraded, or caller is non-SYSTEM in production, fail closed
      console.error(`🛑 [JWT Security] Failed to load persisted JWT secrets: ${loadErr.message}`);
      throw loadErr;
    }
  }

  if (storedSecrets) {
    inMemorySecrets = {
      jwtSecret: storedSecrets.jwtSecret,
      jwtRefreshSecret: storedSecrets.jwtRefreshSecret
    };
  } else {
    // First-time setup: generate new cryptographically secure keys
    console.log('🔐 [JWT Security] First-time setup: Generating cryptographically secure 256-bit JWT signing keys...');
    const newAccess = generateCryptographicSecret();
    const newRefresh = generateCryptographicSecret();

    inMemorySecrets = {
      jwtSecret: newAccess,
      jwtRefreshSecret: newRefresh
    };

    persistJwtSecrets(inMemorySecrets);
    console.log('🔒 [JWT Security] Successfully encrypted and persisted JWT keys via DPAPI.');
  }

  // Synchronize process.env for standard libraries
  process.env.JWT_SECRET = inMemorySecrets.jwtSecret;
  process.env.JWT_REFRESH_SECRET = inMemorySecrets.jwtRefreshSecret;

  return inMemorySecrets;
}

/**
 * Returns the authoritative JWT access token signing secret.
 * Guaranteed to be a high-entropy secret; never returns an insecure default.
 *
 * @returns {string} 256-bit signing secret
 */
function getJwtSecret() {
  if (!inMemorySecrets) {
    initJwtSecrets();
  }
  return inMemorySecrets.jwtSecret;
}

/**
 * Returns the authoritative JWT refresh token signing secret.
 * Guaranteed to be a high-entropy secret; never returns an insecure default.
 *
 * @returns {string} 256-bit refresh secret
 */
function getJwtRefreshSecret() {
  if (!inMemorySecrets) {
    initJwtSecrets();
  }
  return inMemorySecrets.jwtRefreshSecret;
}

/**
 * Rotates JWT signing secrets.
 * Immediately invalidates all existing active access and refresh tokens.
 *
 * @returns {{ jwtSecret: string, jwtRefreshSecret: string }}
 */
function rotateJwtSecrets() {
  console.log('🔄 [JWT Security] Rotating JWT signing keys. All active user sessions will be invalidated.');
  const newAccess = generateCryptographicSecret();
  const newRefresh = generateCryptographicSecret();

  const newBundle = {
    jwtSecret: newAccess,
    jwtRefreshSecret: newRefresh
  };

  persistJwtSecrets(newBundle);
  inMemorySecrets = newBundle;

  process.env.JWT_SECRET = newBundle.jwtSecret;
  process.env.JWT_REFRESH_SECRET = newBundle.jwtRefreshSecret;

  return inMemorySecrets;
}

/**
 * Resets in-memory cache (for testing cache reloads).
 */
function resetCache() {
  inMemorySecrets = null;
}

/**
 * Checks if a persisted JWT vault file exists on disk.
 *
 * @returns {boolean}
 */
function hasPersistedSecrets() {
  return fs.existsSync(resolveJwtVaultFilePath());
}

module.exports = {
  initJwtSecrets,
  getJwtSecret,
  getJwtRefreshSecret,
  rotateJwtSecrets,
  isInsecureSecret,
  validateSecretOrThrow,
  resetCache,
  hasPersistedSecrets,
  resolveJwtVaultFilePath,
  generateCryptographicSecret,
  MIN_SECRET_ENTROPY_BYTES,
  MIN_SECRET_HEX_LENGTH
};
