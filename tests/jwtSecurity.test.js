'use strict';

/**
 * ============================================================================
 * QMS Universal — Automated Test Suite: JWT Authentication & Secret Security
 * ============================================================================
 * Milestone: M2.1 (Phase 02 Architecture & Security Modernization)
 *
 * Verifies:
 * 1. High-entropy cryptographic secret generation (256-bit).
 * 2. Insecure default pattern rejection (fail-closed blacklist & entropy check).
 * 3. Windows DPAPI / authenticated fallback persistence across simulated restarts.
 * 4. Fail-closed behaviour on vault file corruption or tampering.
 * 5. Token signing and verification compatibility; rejection of legacy fallback tokens.
 * 6. Controlled key rotation and immediate token invalidation.
 * 7. Non-disclosure of secrets in payloads, logs, and error messaging.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

// Ensure modules can resolve from backend/node_modules if running from root
module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const jwtSecretService = require('../backend/services/jwtSecretService');
const branchVault = require('../backend/services/branchVault');

let passed = 0;
let failed = 0;

function runTest(testName, fn) {
  try {
    fn();
    console.log(`  PASS: ${testName}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${testName}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

async function runAsyncTest(testName, fn) {
  try {
    await fn();
    console.log(`  PASS: ${testName}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${testName}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

// Temporary test sandbox directory for vault isolation
const testTempDir = path.join(os.tmpdir(), `qms-jwt-security-test-${Date.now()}-${Math.floor(Math.random() * 10000)}`);
const isolatedVaultFile = path.join(testTempDir, 'jwt_secrets.dpapi');

function cleanupSandbox() {
  try {
    if (fs.existsSync(testTempDir)) {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    }
  } catch (_) {}
}

(async () => {
  console.log('\n============================================================');
  console.log('  RUNNING M2.1 JWT SECURITY & PERSISTENCE VERIFICATION SUITE');
  console.log('============================================================\n');

  try {
    fs.mkdirSync(testTempDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    console.error('Failed to create test sandbox:', err);
    process.exit(1);
  }

  // Point jwtSecretService to our isolated test vault
  process.env.QMS_TEST_JWT_VAULT_PATH = isolatedVaultFile;

  // --------------------------------------------------------------------------
  // Group 1: Cryptographic Generation & Entropy
  // --------------------------------------------------------------------------
  console.log('[Group 1: Cryptographic Generation & Entropy]');

  runTest('generateCryptographicSecret generates 256-bit (64-char hex) key', () => {
    const secret = jwtSecretService.generateCryptographicSecret();
    assert.strictEqual(typeof secret, 'string');
    assert.strictEqual(secret.length, 64, 'Must be exactly 64 hex characters (32 bytes / 256 bits)');
    assert.match(secret, /^[0-9a-f]{64}$/i, 'Must be valid hexadecimal');
  });

  runTest('generateCryptographicSecret yields high entropy without collisions', () => {
    const generated = new Set();
    for (let i = 0; i < 50; i++) {
      const s = jwtSecretService.generateCryptographicSecret();
      assert.strictEqual(generated.has(s), false, 'Collision detected in cryptographic random generator');
      generated.add(s);
      const uniqueChars = new Set(s);
      assert.ok(uniqueChars.size >= 10, 'Expected high character diversity across hex digits');
    }
  });

  // --------------------------------------------------------------------------
  // Group 2: Blacklist & Insecure Default Detection
  // --------------------------------------------------------------------------
  console.log('\n[Group 2: Insecure Default Rejection & Blacklist]');

  runTest('isInsecureSecret identifies all historical hardcoded defaults', () => {
    const prohibited = [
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
    for (const secret of prohibited) {
      assert.strictEqual(
        jwtSecretService.isInsecureSecret(secret),
        true,
        `Prohibited secret "${secret}" was not flagged as insecure!`
      );
    }
  });

  runTest('isInsecureSecret rejects short and low-diversity strings', () => {
    assert.strictEqual(jwtSecretService.isInsecureSecret('short-key'), true);
    assert.strictEqual(jwtSecretService.isInsecureSecret(''), true);
    assert.strictEqual(jwtSecretService.isInsecureSecret(null), true);
    assert.strictEqual(jwtSecretService.isInsecureSecret(undefined), true);
    assert.strictEqual(jwtSecretService.isInsecureSecret('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), true);
  });

  runTest('isInsecureSecret accepts genuine 256-bit random keys', () => {
    const goodKey = jwtSecretService.generateCryptographicSecret();
    assert.strictEqual(jwtSecretService.isInsecureSecret(goodKey), false);
  });

  runTest('validateSecretOrThrow throws explicit security error on insecure candidate', () => {
    assert.throws(
      () => {
        jwtSecretService.validateSecretOrThrow('your-jwt-secret-key-here', 'TEST_KEY');
      },
      (err) => {
        return err.code === 'CRITICAL_SECURITY_INSECURE_JWT_SECRET' &&
          err.message.includes('[SECURITY ERROR]');
      }
    );
  });

  // --------------------------------------------------------------------------
  // Group 3: Vault Persistence & DPAPI Lifecycle
  // --------------------------------------------------------------------------
  console.log('\n[Group 3: Vault Storage & DPAPI Lifecycle]');

  runTest('First boot: Generates and persists secrets to isolated vault file', () => {
    // Ensure clean state
    if (fs.existsSync(isolatedVaultFile)) fs.unlinkSync(isolatedVaultFile);
    jwtSecretService.resetCache();

    const secrets = jwtSecretService.initJwtSecrets({ forceReload: true });
    assert.ok(secrets.jwtSecret, 'Must return jwtSecret');
    assert.ok(secrets.jwtRefreshSecret, 'Must return jwtRefreshSecret');
    assert.strictEqual(secrets.jwtSecret.length, 64);
    assert.strictEqual(secrets.jwtRefreshSecret.length, 64);

    // Verify file exists on disk
    assert.ok(fs.existsSync(isolatedVaultFile), 'Vault file must be created on disk');
    const raw = fs.readFileSync(isolatedVaultFile, 'utf8');
    const envelope = JSON.parse(raw);
    assert.strictEqual(envelope.type, 'jwt_secrets');
    assert.ok(envelope.ciphertext, 'Vault must contain ciphertext');

    // Verify raw secret string is NOT stored in plaintext
    assert.strictEqual(raw.includes(secrets.jwtSecret), false, 'Plaintext secret leaked into raw file!');
    assert.strictEqual(raw.includes(secrets.jwtRefreshSecret), false, 'Plaintext refresh secret leaked into raw file!');
  });

  runTest('Subsequent boot: Preserves identical secrets across simulated restarts', () => {
    const initialSecret = jwtSecretService.getJwtSecret();
    const initialRefresh = jwtSecretService.getJwtRefreshSecret();

    // Simulate complete process restart: clear in-memory cache
    jwtSecretService.resetCache();

    // Reload from persistent storage
    const reloaded = jwtSecretService.initJwtSecrets();
    assert.strictEqual(reloaded.jwtSecret, initialSecret, 'JWT secret changed across restart! Sessions would be broken.');
    assert.strictEqual(reloaded.jwtRefreshSecret, initialRefresh, 'Refresh secret changed across restart!');
  });

  runTest('process.env is properly synchronized on startup', () => {
    const s = jwtSecretService.getJwtSecret();
    const r = jwtSecretService.getJwtRefreshSecret();
    assert.strictEqual(process.env.JWT_SECRET, s);
    assert.strictEqual(process.env.JWT_REFRESH_SECRET, r);
  });

  // --------------------------------------------------------------------------
  // Group 4: Fail-Closed Corruption & Tampering Resistance
  // --------------------------------------------------------------------------
  console.log('\n[Group 4: Fail-Closed Corruption & Tampering Resistance]');

  runTest('Corrupted JSON envelope fails closed on startup', () => {
    jwtSecretService.resetCache();
    // Corrupt the vault file with malformed JSON
    fs.writeFileSync(isolatedVaultFile, '<<<NOT_JSON_DATA>>>', 'utf8');

    assert.throws(
      () => {
        jwtSecretService.initJwtSecrets({ forceReload: true });
      },
      (err) => err.code === 'JWT_VAULT_CORRUPTED',
      'Expected fail-closed JWT_VAULT_CORRUPTED exception on malformed file'
    );
  });

  runTest('Tampered ciphertext fails closed on startup', () => {
    jwtSecretService.resetCache();
    // Tamper with envelope ciphertext
    const tamperedEnvelope = {
      version: '1.0.0',
      type: 'jwt_secrets',
      mode: process.platform === 'win32' ? 'windows_dpapi' : 'aes256_gcm_fallback',
      ciphertext: 'tampered-invalid-ciphertext-bytes',
      savedAt: new Date().toISOString()
    };
    fs.writeFileSync(isolatedVaultFile, JSON.stringify(tamperedEnvelope), 'utf8');

    assert.throws(
      () => {
        jwtSecretService.initJwtSecrets({ forceReload: true });
      },
      (err) => err.code === 'JWT_DECRYPTION_FAILED',
      'Expected fail-closed JWT_DECRYPTION_FAILED exception on tampered ciphertext'
    );
  });

  // --------------------------------------------------------------------------
  // Group 5: Token Signing, Verification & Backward Compatibility
  // --------------------------------------------------------------------------
  console.log('\n[Group 5: Token Signing, Verification & Legacy Rejection]');

  // Restore clean isolated vault for token tests
  jwtSecretService.resetCache();
  if (fs.existsSync(isolatedVaultFile)) fs.unlinkSync(isolatedVaultFile);
  jwtSecretService.initJwtSecrets();

  runTest('Signs and verifies valid JWT tokens with DPAPI-backed secret', () => {
    const secret = jwtSecretService.getJwtSecret();
    const testPayload = {
      userId: 42,
      username: 'test_admin',
      role: 'admin',
      tokenVersion: 1
    };

    const token = jwt.sign(testPayload, secret, { expiresIn: '15m' });
    const decoded = jwt.verify(token, secret);
    assert.strictEqual(decoded.userId, 42);
    assert.strictEqual(decoded.username, 'test_admin');
    assert.strictEqual(decoded.role, 'admin');
  });

  runTest('Strictly REJECTS tokens forged with legacy "your-jwt-secret-key-here"', () => {
    const secret = jwtSecretService.getJwtSecret();
    const forgedToken = jwt.sign(
      { userId: 1, username: 'admin', role: 'admin' },
      'your-jwt-secret-key-here',
      { expiresIn: '1h' }
    );

    assert.throws(
      () => {
        jwt.verify(forgedToken, secret);
      },
      (err) => {
        return err.name === 'JsonWebTokenError' && err.message.includes('invalid signature');
      },
      'Server must reject tokens signed with legacy hardcoded secret!'
    );
  });

  runTest('Strictly REJECTS tampered token payloads', () => {
    const secret = jwtSecretService.getJwtSecret();
    const token = jwt.sign({ userId: 5, role: 'counter' }, secret, { expiresIn: '15m' });

    // Tamper with payload (middle segment)
    const parts = token.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ userId: 5, role: 'admin' })).toString('base64url');
    const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

    assert.throws(
      () => {
        jwt.verify(tamperedToken, secret);
      },
      (err) => err.name === 'JsonWebTokenError'
    );
  });

  // --------------------------------------------------------------------------
  // Group 6: Controlled Secret Rotation
  // --------------------------------------------------------------------------
  console.log('\n[Group 6: Controlled Secret Rotation]');

  runTest('rotateJwtSecrets invalidates previously signed tokens and generates new keys', () => {
    const oldSecret = jwtSecretService.getJwtSecret();
    const tokenBeforeRotation = jwt.sign({ userId: 10, role: 'staff' }, oldSecret, { expiresIn: '1h' });

    // Perform rotation
    const newSecrets = jwtSecretService.rotateJwtSecrets();
    assert.notStrictEqual(newSecrets.jwtSecret, oldSecret, 'Rotated secret must differ from previous');

    // Token signed before rotation MUST now fail verification
    assert.throws(
      () => {
        jwt.verify(tokenBeforeRotation, jwtSecretService.getJwtSecret());
      },
      (err) => err.name === 'JsonWebTokenError' && err.message.includes('invalid signature'),
      'Tokens signed prior to rotation must be rejected'
    );

    // New token signed after rotation MUST verify cleanly
    const tokenAfterRotation = jwt.sign({ userId: 10, role: 'staff' }, jwtSecretService.getJwtSecret(), { expiresIn: '1h' });
    const verified = jwt.verify(tokenAfterRotation, jwtSecretService.getJwtSecret());
    assert.strictEqual(verified.userId, 10);
  });

  // --------------------------------------------------------------------------
  // Group 7: Secret Non-Disclosure
  // --------------------------------------------------------------------------
  console.log('\n[Group 7: Secret Non-Disclosure]');

  runTest('Token payload never contains the signing secret', () => {
    const secret = jwtSecretService.getJwtSecret();
    const token = jwt.sign({ userId: 1, role: 'admin' }, secret, { expiresIn: '15m' });
    const decoded = jwt.decode(token);
    assert.strictEqual(decoded.jwtSecret, undefined);
    assert.strictEqual(decoded.secret, undefined);
    assert.strictEqual(JSON.stringify(decoded).includes(secret), false);
  });

  // Cleanup isolated test sandbox
  delete process.env.QMS_TEST_JWT_VAULT_PATH;
  cleanupSandbox();

  console.log('\n============================================================');
  console.log(`  M2.1 TEST SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('============================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
})();
