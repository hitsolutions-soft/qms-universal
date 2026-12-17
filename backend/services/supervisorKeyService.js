'use strict';

/**
 * ============================================================================
 * Supervisor Override Key Service — Privileged Cryptographic Authorization
 * ============================================================================
 * 
 * Milestone: M2.3-H2 — Privileged Authorization & Cryptographic Trust Hardening
 *
 * ARCHITECTURAL REQUIREMENTS:
 * 1. Hardware/OS Protection via Windows DPAPI:
 *    On Windows installations, HMAC signing keys are encrypted at rest using the
 *    Windows Data Protection API (DPAPI) bound to the local machine and current user.
 * 2. Unambiguous Canonical Payload Serialization:
 *    Binds administrator ID, department ID, request ID, confirmation phrase,
 *    SHA-256 of reason, issuance timestamp, expiration timestamp, and unique nonce.
 * 3. Constant-Time Verification:
 *    Avoids timing side-channel attacks on signature verification.
 * 4. Zero Key Leakage:
 *    Signing keys never enter SQL parameters, ordinary DB sessions, or logs.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const branchVault = require('./branchVault');

const KEY_FILE_NAME = 'supervisor_override_key.dpapi';
const PROTOCOL_VERSION = 'QMS-SUPERVISOR-AUTH-V1';

let inMemoryActiveKey = null;

function resolveKeyVaultFilePath() {
  const vaultDir = branchVault.resolveVaultDir();
  return path.join(vaultDir, KEY_FILE_NAME);
}

/**
 * Generate a cryptographically secure 256-bit random key.
 */
function generateKeySecret() {
  return crypto.randomBytes(32);
}

/**
 * Generate a unique key identifier.
 */
function generateKeyId() {
  return `ovr_key_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Saves and encrypts an override signing key envelope into the DPAPI vault.
 *
 * @param {Object} keyData
 * @param {string} keyData.keyId - Key identifier
 * @param {string} keyData.keySecretHex - Hex-encoded 32-byte secret
 * @param {string} keyData.status - 'active' | 'retired'
 */
function saveKeyToVault(keyData) {
  if (!keyData || !keyData.keyId || !keyData.keySecretHex) {
    throw new Error('Invalid keyData payload for supervisor override vault');
  }

  const payload = {
    keyId: String(keyData.keyId).trim(),
    keySecretHex: String(keyData.keySecretHex).trim(),
    status: keyData.status || 'active',
    createdAt: keyData.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const jsonStr = JSON.stringify(payload);
  const isWindows = process.platform === 'win32';

  let encryptedPayload;
  let protectionMode;

  if (isWindows) {
    encryptedPayload = branchVault.dpapiProtect(jsonStr);
    protectionMode = 'windows_dpapi';
  } else {
    encryptedPayload = branchVault.fallbackProtect(jsonStr);
    protectionMode = 'aes256_gcm_fallback';
  }

  let ownerSid = null;
  if (isWindows) {
    try { ownerSid = branchVault.getCurrentWindowsSid(); } catch (_) { ownerSid = null; }
  }

  const envelope = {
    version: '1.0.0',
    mode: protectionMode,
    ...(ownerSid ? { ownerSid } : {}),
    ciphertext: encryptedPayload,
    savedAt: new Date().toISOString()
  };

  const filePath = resolveKeyVaultFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  fs.writeFileSync(filePath, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });
  branchVault.hardenWindowsAcl(filePath);

  inMemoryActiveKey = {
    keyId: payload.keyId,
    keySecret: Buffer.from(payload.keySecretHex, 'hex'),
    status: payload.status,
    createdAt: payload.createdAt
  };

  return inMemoryActiveKey;
}

/**
 * Loads the active override signing key from the DPAPI vault.
 * Returns null if the file does not exist.
 */
function loadKeyFromVault() {
  if (inMemoryActiveKey) {
    return inMemoryActiveKey;
  }

  const filePath = resolveKeyVaultFilePath();
  if (!fs.existsSync(filePath)) {
    return null;
  }

  let envelope;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    envelope = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Supervisor key vault corrupted or unreadable: ${err.message}`);
  }

  if (!envelope || !envelope.ciphertext) {
    throw new Error('Invalid supervisor key vault envelope structure');
  }

  let decryptedJson;
  if (envelope.mode === 'windows_dpapi') {
    try {
      decryptedJson = branchVault.dpapiUnprotect(envelope.ciphertext);
    } catch (decErr) {
      const msg = String(decErr && decErr.message || '');
      const isPrincipalMismatch =
        process.platform === 'win32' &&
        typeof branchVault.isRunningAsSystem === 'function' &&
        branchVault.isRunningAsSystem() &&
        !(envelope.ownerSid && String(envelope.ownerSid).toUpperCase() === branchVault.SYSTEM_SID) &&
        /CryptographicException|cannot find the path specified|Key not valid for use in specified state|Data is invalid|The parameter is incorrect/i.test(msg);
      if (isPrincipalMismatch) {
        const archivePath = `${filePath}.pre-system-migration.${Date.now()}.bak`;
        fs.renameSync(filePath, archivePath);
        branchVault.hardenWindowsAcl(archivePath);
        console.warn(
          `⚠️ [SupervisorKeyService] Archived legacy non-SYSTEM supervisor_override_key.dpapi to ${archivePath}; a fresh SYSTEM-sealed key will be generated.`
        );
        return null;
      }
      throw decErr;
    }
  } else if (envelope.mode === 'aes256_gcm_fallback') {
    decryptedJson = branchVault.fallbackUnprotect(envelope.ciphertext);
  } else {
    throw new Error(`Unsupported supervisor key protection mode: ${envelope.mode}`);
  }

  const payload = JSON.parse(decryptedJson);
  inMemoryActiveKey = {
    keyId: payload.keyId,
    keySecret: Buffer.from(payload.keySecretHex, 'hex'),
    status: payload.status || 'active',
    createdAt: payload.createdAt
  };

  return inMemoryActiveKey;
}

/**
 * Retrieves the active signing key from the DPAPI vault, generating and saving
 * a new one if none exists.
 */
function getOrGenerateSigningKey() {
  const existing = loadKeyFromVault();
  if (existing && existing.status === 'active') {
    return existing;
  }

  const newKeySecret = generateKeySecret();
  const newKeyId = generateKeyId();

  return saveKeyToVault({
    keyId: newKeyId,
    keySecretHex: newKeySecret.toString('hex'),
    status: 'active',
    createdAt: new Date().toISOString()
  });
}

/**
 * Rotate override signing key. Generates a new active key and returns rotation details.
 */
function rotateSigningKey() {
  const oldKey = loadKeyFromVault();
  const newKeySecret = generateKeySecret();
  const newKeyId = generateKeyId();

  const newActive = saveKeyToVault({
    keyId: newKeyId,
    keySecretHex: newKeySecret.toString('hex'),
    status: 'active',
    createdAt: new Date().toISOString()
  });

  return {
    oldKeyId: oldKey ? oldKey.keyId : null,
    newKeyId: newActive.keyId,
    newKeySecret: newActive.keySecret
  };
}

/**
 * Invalidate in-memory cache forcing reload on next access.
 */
function resetKeyCache() {
  inMemoryActiveKey = null;
}

/**
 * Builds the canonical unambiguous authorization payload string.
 *
 * Payload format:
 * QMS-SUPERVISOR-AUTH-V1
 * admin_id:<uuid>
 * department_id:<uuid>
 * request_id:<uuid>
 * confirmation:<phrase>
 * reason_sha256:<hex_sha256>
 * issued_at:<epoch_seconds>
 * expires_at:<epoch_seconds>
 * nonce:<uuid>
 *
 * @param {Object} params
 * @param {string} params.adminId
 * @param {string} params.departmentId
 * @param {string} params.requestId
 * @param {string} params.confirmation
 * @param {string} params.reason
 * @param {number} params.issuedAt
 * @param {number} params.expiresAt
 * @param {string} params.nonce
 * @returns {string}
 */
function buildCanonicalPayload(params) {
  const {
    adminId,
    departmentId,
    requestId,
    confirmation,
    reason,
    issuedAt,
    expiresAt,
    nonce
  } = params;

  if (!adminId || !departmentId || !requestId || !confirmation || !reason || !issuedAt || !expiresAt || !nonce) {
    throw new Error('All parameters are required to construct canonical supervisor authorization payload');
  }

  const reasonHash = crypto
    .createHash('sha256')
    .update(String(reason).trim(), 'utf8')
    .digest('hex');

  return [
    PROTOCOL_VERSION,
    `admin_id:${String(adminId).trim().toLowerCase()}`,
    `department_id:${String(departmentId).trim().toLowerCase()}`,
    `request_id:${String(requestId).trim().toLowerCase()}`,
    `confirmation:${String(confirmation).trim()}`,
    `reason_sha256:${reasonHash}`,
    `issued_at:${parseInt(issuedAt, 10)}`,
    `expires_at:${parseInt(expiresAt, 10)}`,
    `nonce:${String(nonce).trim().toLowerCase()}`
  ].join('\n');
}

/**
 * Computes HMAC-SHA256 signature for canonical payload using secret key.
 *
 * @param {Buffer|string} keySecret
 * @param {string} canonicalPayload
 * @returns {string} Hex-encoded 64-character HMAC signature
 */
function signPayload(keySecret, canonicalPayload) {
  const secretBuf = Buffer.isBuffer(keySecret) ? keySecret : Buffer.from(String(keySecret), 'hex');
  return crypto
    .createHmac('sha256', secretBuf)
    .update(canonicalPayload, 'utf8')
    .digest('hex');
}

/**
 * Constant-time verification of HMAC signature against canonical payload.
 *
 * @param {Buffer|string} keySecret
 * @param {string} canonicalPayload
 * @param {string} providedSignature
 * @returns {boolean}
 */
function verifyPayloadSignature(keySecret, canonicalPayload, providedSignature) {
  if (!providedSignature || typeof providedSignature !== 'string' || providedSignature.length !== 64) {
    return false;
  }
  const expectedSignature = signPayload(keySecret, canonicalPayload);
  const expectedBuf = Buffer.from(expectedSignature, 'hex');
  const providedBuf = Buffer.from(providedSignature, 'hex');

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

module.exports = {
  PROTOCOL_VERSION,
  KEY_FILE_NAME,
  resolveKeyVaultFilePath,
  getOrGenerateSigningKey,
  loadKeyFromVault,
  saveKeyToVault,
  rotateSigningKey,
  resetKeyCache,
  buildCanonicalPayload,
  signPayload,
  verifyPayloadSignature
};
