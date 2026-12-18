const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getQmsDataDir, getUniversalProgramDataDir } = require('../config/qmsRuntimePaths');
const branchVault = require('../services/branchVault');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits for GCM
const KEY_LENGTH = 32; // 256 bits for AES-256
const ENVELOPE_PREFIX = 'enc:v1:';

let cachedKey = null;

/**
 * Resolves or derives the protected server-side key for authenticated encryption.
 * Priority:
 * 1. Environment variable CREDENTIAL_VAULT_KEY or MASTER_ENCRYPTION_KEY
 * 2. Protected keyfile in ProgramData/HitzQMS/vault/credential_vault.key
 * 3. Independent deterministic key derivation via scrypt (decoupled from JWT secrets)
 */
function getVaultKey() {
  if (cachedKey) return cachedKey;

  // 1. Explicit env var
  const envKey = process.env.CREDENTIAL_VAULT_KEY || process.env.MASTER_ENCRYPTION_KEY;
  if (envKey) {
    if (envKey.length === 64 && /^[0-9a-fA-F]+$/.test(envKey)) {
      cachedKey = Buffer.from(envKey, 'hex');
      return cachedKey;
    }
    cachedKey = crypto.scryptSync(envKey, 'hospital-qms-vault-env-salt', KEY_LENGTH);
    return cachedKey;
  }

  // 2. Protected file system location
  const candidates = [
    path.join(branchVault.resolveVaultDir(), 'credential_vault.key'),
    path.join(getUniversalProgramDataDir(), 'vault.key'),
    path.join(getQmsDataDir(), 'vault.key'),
    path.join(__dirname, '..', 'data', 'vault.key')
  ];

  for (const keyPath of candidates) {
    try {
      if (fs.existsSync(keyPath)) {
        const raw = fs.readFileSync(keyPath, 'utf8').trim();
        if (raw.length === 64 && /^[0-9a-fA-F]+$/.test(raw)) {
          cachedKey = Buffer.from(raw, 'hex');
          return cachedKey;
        }
      }
    } catch (_) {}
  }

  // Generate new key and save to the first writable candidate
  const newKey = crypto.randomBytes(KEY_LENGTH);
  const newKeyHex = newKey.toString('hex');
  for (const keyPath of candidates) {
    try {
      const dir = path.dirname(keyPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      branchVault.hardenWindowsAcl(dir);
      fs.writeFileSync(keyPath, newKeyHex, { encoding: 'utf8', mode: 0o600 });
      branchVault.hardenWindowsAcl(keyPath);
      cachedKey = newKey;
      return cachedKey;
    } catch (_) {}
  }

  // 3. Independent deterministic fallback derivation (F-06: completely decoupled from JWT secrets)
  const fallbackSeed = process.env.CREDENTIAL_VAULT_FALLBACK_SEED || 'hospital-qms-decoupled-credential-vault-seed-v1';
  cachedKey = crypto.scryptSync(fallbackSeed, 'hospital-qms-vault-independent-salt', KEY_LENGTH);
  return cachedKey;
}

/**
 * Resets cached key in memory (useful for testing key isolation or reload).
 */
function resetVaultKeyCache() {
  cachedKey = null;
}

/**
 * Encrypts a plaintext string using AES-256-GCM authenticated encryption.
 * Returns formatted envelope: enc:v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>
 *
 * @param {string} plaintext
 * @returns {string|null}
 */
function encrypt(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') {
    return null;
  }

  const text = String(plaintext);
  const key = getVaultKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: 16 });

  let ciphertext = cipher.update(text, 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const authTag = cipher.getAuthTag();

  return `${ENVELOPE_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext}`;
}

/**
 * Decrypts an authenticated encryption envelope string.
 * Verifies the authentication tag; throws if tampered, corrupted, or incorrect key.
 *
 * @param {string} envelope
 * @returns {string|null}
 */
function decrypt(envelope) {
  if (!envelope || typeof envelope !== 'string') {
    return null;
  }

  if (!isEncrypted(envelope)) {
    throw new Error('Invalid or unauthenticated credential envelope format');
  }

  const parts = envelope.split(':');
  // Expected: ['enc', 'v1', ivHex, authTagHex, cipherHex]
  if (parts.length !== 5) {
    throw new Error('Malformed credential envelope parts');
  }

  const iv = Buffer.from(parts[2], 'hex');
  const authTag = Buffer.from(parts[3], 'hex');
  const ciphertext = parts[4];
  const key = getVaultKey();

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: 16 });
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  } catch (decErr) {
    // Backward compatibility: If decrypted with legacy fallback key
    if (process.env.JWT_SECRET) {
      try {
        const legacyKey = crypto.scryptSync(process.env.JWT_SECRET, 'hospital-qms-vault-fallback-salt', KEY_LENGTH);
        const legDec = crypto.createDecipheriv(ALGORITHM, legacyKey, iv, { authTagLength: 16 });
        legDec.setAuthTag(authTag);
        let legDecrypted = legDec.update(ciphertext, 'hex', 'utf8');
        legDecrypted += legDec.final('utf8');
        return legDecrypted;
      } catch (_) {}
    }
    throw decErr;
  }
}

/**
 * Checks whether a given string is an authenticated encryption envelope.
 *
 * @param {*} val
 * @returns {boolean}
 */
function isEncrypted(val) {
  if (typeof val !== 'string') return false;
  return val.startsWith(ENVELOPE_PREFIX) && val.split(':').length === 5;
}

/**
 * Checks whether a given string is a bcrypt hash.
 *
 * @param {*} val
 * @returns {boolean}
 */
function isBcryptHash(val) {
  if (typeof val !== 'string') return false;
  return /^\$2[aby]\$\d{2}\$/.test(val);
}

/**
 * Migrates any legacy plaintext credentials in dispensers/counters to authenticated encryption.
 * Hash-only records (bcrypt starting with $2) and null/empty records are left strictly untouched.
 *
 * @param {import('pg').Pool} pool
 */
async function migratePlaintextSecrets(pool) {
  if (!pool || typeof pool.query !== 'function') return;
  try {
    // Check dispensers for plaintext password
    const { rows: dispRows } = await pool.query(
      `SELECT id, password FROM dispensers
       WHERE password IS NOT NULL
         AND btrim(password) != ''
         AND password NOT LIKE 'enc:v1:%'
         AND password NOT LIKE '$2%'`
    );
    for (const row of dispRows) {
      const encrypted = encrypt(row.password);
      await pool.query('UPDATE dispensers SET password = $1 WHERE id = $2', [encrypted, row.id]);
    }

    // Check counters for plaintext password
    const { rows: cntRows } = await pool.query(
      `SELECT id, password FROM counters
       WHERE password IS NOT NULL
         AND btrim(password) != ''
         AND password NOT LIKE 'enc:v1:%'
         AND password NOT LIKE '$2%'`
    );
    for (const row of cntRows) {
      const encrypted = encrypt(row.password);
      await pool.query('UPDATE counters SET password = $1 WHERE id = $2', [encrypted, row.id]);
    }
  } catch (err) {
    console.warn('⚠️ Could not complete plaintext credential vault migration:', err.message);
  }
}

module.exports = {
  encrypt,
  decrypt,
  isEncrypted,
  isBcryptHash,
  getVaultKey,
  resetVaultKeyCache,
  migratePlaintextSecrets,
  ALGORITHM
};
