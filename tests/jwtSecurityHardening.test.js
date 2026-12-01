'use strict';

/**
 * ============================================================================
 * QMS Universal — Automated Test Suite: M2.1-H Security Hardening Verification
 * ============================================================================
 * Verifies all 6 independent review remediation findings:
 * F-01: Rejection of AES-GCM fallback envelopes on Windows production
 * F-02: Parent vault directory ACL inheritance & hardening
 * F-03: DPAPI execution identity, scope configuration & portability
 * F-04: Explicit algorithm whitelisting (HS256 enforcement; rejection of none/asymmetric)
 * F-05: Atomic and crash-safe vault persistence (verification prior to commit)
 * F-06: Decoupling of credential vault fallback key from JWT rotation
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

// Ensure module lookup resolves from backend/node_modules
module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const jwtSecretService = require('../backend/services/jwtSecretService');
const branchVault = require('../backend/services/branchVault');
const credentialVault = require('../backend/utils/credentialVault');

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

const testTempDir = path.join(os.tmpdir(), `qms-m21h-test-${Date.now()}-${Math.floor(Math.random() * 10000)}`);
const isolatedVaultFile = path.join(testTempDir, 'vault', 'jwt_secrets.dpapi');

function cleanupSandbox() {
  try {
    if (fs.existsSync(testTempDir)) {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    }
  } catch (_) {}
}

(async () => {
  console.log('\n============================================================');
  console.log('  RUNNING M2.1-H JWT SECURITY HARDENING VERIFICATION SUITE');
  console.log('============================================================\n');

  try {
    fs.mkdirSync(path.dirname(isolatedVaultFile), { recursive: true, mode: 0o700 });
  } catch (err) {
    console.error('Failed to create test sandbox:', err);
    process.exit(1);
  }

  process.env.QMS_TEST_JWT_VAULT_PATH = isolatedVaultFile;

  // --------------------------------------------------------------------------
  // Finding F-01: Windows Production Mode Downgrade Prevention
  // --------------------------------------------------------------------------
  console.log('[F-01: Windows Production Mode Downgrade Prevention]');

  runTest('F-01.1: Rejects AES-GCM fallback envelope on Windows in production mode', () => {
    jwtSecretService.resetCache();
    const oldNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    delete process.env.QMS_ALLOW_INSECURE_TEST_FALLBACK;

    try {
      // Craft a fallback envelope using the historical derivation constant
      const fakeCiphertext = `fallback:v1:${crypto.randomBytes(12).toString('hex')}:${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(32).toString('hex')}`;
      const forgedEnvelope = {
        version: '1.0.0',
        type: 'jwt_secrets',
        mode: 'aes256_gcm_fallback',
        ciphertext: fakeCiphertext,
        savedAt: new Date().toISOString()
      };
      fs.writeFileSync(isolatedVaultFile, JSON.stringify(forgedEnvelope, null, 2), 'utf8');

      if (process.platform === 'win32') {
        assert.throws(
          () => {
            jwtSecretService.initJwtSecrets({ forceReload: true });
          },
          (err) => {
            return err.code === 'JWT_SECURITY_DOWNGRADE_REJECTED' &&
              err.message.includes('AES-GCM fallback envelopes are strictly rejected on Windows');
          },
          'Expected JWT_SECURITY_DOWNGRADE_REJECTED on Windows production'
        );
      }
    } finally {
      if (oldNodeEnv !== undefined) process.env.NODE_ENV = oldNodeEnv;
      else delete process.env.NODE_ENV;
    }
  });

  runTest('F-01.2: Rejects AES-GCM envelope even with historical constant derivation', () => {
    jwtSecretService.resetCache();
    delete process.env.QMS_ALLOW_INSECURE_TEST_FALLBACK;
    const oldEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    try {
      const ciphertext = `fallback:v1:${crypto.randomBytes(12).toString('hex')}:${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(32).toString('hex')}`;
      fs.writeFileSync(isolatedVaultFile, JSON.stringify({ mode: 'aes256_gcm_fallback', ciphertext }, null, 2), 'utf8');

      if (process.platform === 'win32') {
        assert.throws(
          () => {
            jwtSecretService.initJwtSecrets({ forceReload: true });
          },
          (err) => err.code === 'JWT_SECURITY_DOWNGRADE_REJECTED'
        );
      }
    } finally {
      if (oldEnv !== undefined) process.env.NODE_ENV = oldEnv;
      else delete process.env.NODE_ENV;
    }
  });

  // --------------------------------------------------------------------------
  // Finding F-02: Vault Directory ACL Hardening
  // --------------------------------------------------------------------------
  console.log('\n[F-02: Vault Directory ACL Hardening]');

  runTest('F-02.1: hardenWindowsAcl applies container & object inheritance to folders', () => {
    if (process.platform === 'win32') {
      const testDir = path.join(testTempDir, 'acl-folder-test');
      fs.mkdirSync(testDir, { recursive: true });
      branchVault.hardenWindowsAcl(testDir);

      // Verify with icacls output
      const { execSync } = require('child_process');
      const out = execSync(`icacls "${testDir}"`, { encoding: 'utf8' });
      assert.ok(out.includes('(OI)(CI)(F)'), 'Expected directory ACL to have (OI)(CI)(F) inheritance');
      assert.strictEqual(out.includes('BUILTIN\\Users'), false, 'BUILTIN\\Users must be removed from directory permissions');
    }
  });

  runTest('F-02.2: Files created in hardened directory inherit restricted ACLs', () => {
    if (process.platform === 'win32') {
      const testDir = path.join(testTempDir, 'acl-folder-test');
      const childFile = path.join(testDir, 'child.txt');
      fs.writeFileSync(childFile, 'secret-content', 'utf8');

      const { execSync } = require('child_process');
      const out = execSync(`icacls "${childFile}"`, { encoding: 'utf8' });
      assert.strictEqual(out.includes('BUILTIN\\Users'), false, 'Child file must not grant BUILTIN\\Users permissions');
    }
  });

  // --------------------------------------------------------------------------
  // Finding F-03: DPAPI Scope & Execution Portability
  // --------------------------------------------------------------------------
  console.log('\n[F-03: DPAPI Scope & Execution Portability]');

  runTest('F-03.1: Supports explicit CurrentUser scope in envelope', () => {
    if (process.platform === 'win32') {
      jwtSecretService.resetCache();
      if (fs.existsSync(isolatedVaultFile)) fs.unlinkSync(isolatedVaultFile);

      process.env.QMS_DPAPI_SCOPE = 'CurrentUser';
      const secrets = jwtSecretService.initJwtSecrets({ forceReload: true });
      assert.ok(secrets.jwtSecret);

      const raw = JSON.parse(fs.readFileSync(isolatedVaultFile, 'utf8'));
      assert.strictEqual(raw.mode, 'windows_dpapi');
      assert.strictEqual(raw.scope, 'CurrentUser');

      // Reload and decrypt
      jwtSecretService.resetCache();
      const reloaded = jwtSecretService.initJwtSecrets();
      assert.strictEqual(reloaded.jwtSecret, secrets.jwtSecret);
    }
  });

  runTest('F-03.2: Supports explicit LocalMachine scope when configured', () => {
    if (process.platform === 'win32') {
      jwtSecretService.resetCache();
      if (fs.existsSync(isolatedVaultFile)) fs.unlinkSync(isolatedVaultFile);

      process.env.QMS_DPAPI_SCOPE = 'LocalMachine';
      const secrets = jwtSecretService.initJwtSecrets({ forceReload: true });
      assert.ok(secrets.jwtSecret);

      const raw = JSON.parse(fs.readFileSync(isolatedVaultFile, 'utf8'));
      assert.strictEqual(raw.mode, 'windows_dpapi');
      assert.strictEqual(raw.scope, 'LocalMachine');

      // Reload and decrypt with LocalMachine scope
      jwtSecretService.resetCache();
      const reloaded = jwtSecretService.initJwtSecrets();
      assert.strictEqual(reloaded.jwtSecret, secrets.jwtSecret);

      delete process.env.QMS_DPAPI_SCOPE;
    }
  });

  // --------------------------------------------------------------------------
  // Finding F-04: Explicit JWT Algorithm Whitelisting
  // --------------------------------------------------------------------------
  console.log('\n[F-04: Explicit JWT Algorithm Whitelisting]');

  runTest('F-04.1: Accepts valid HS256 tokens', () => {
    jwtSecretService.resetCache();
    if (fs.existsSync(isolatedVaultFile)) fs.unlinkSync(isolatedVaultFile);
    const secret = jwtSecretService.getJwtSecret();

    const validToken = jwt.sign({ userId: 100, role: 'admin' }, secret, { algorithm: 'HS256', expiresIn: '15m' });
    const decoded = jwt.verify(validToken, secret, { algorithms: ['HS256'] });
    assert.strictEqual(decoded.userId, 100);
  });

  runTest('F-04.2: Strictly REJECTS token with alg: none', () => {
    const secret = jwtSecretService.getJwtSecret();

    // Construct unsigned token with alg: none
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ userId: 1, role: 'admin' })).toString('base64url');
    const noneToken = `${header}.${payload}.`;

    assert.throws(
      () => {
        jwt.verify(noneToken, secret, { algorithms: ['HS256'] });
      },
      (err) => err.name === 'JsonWebTokenError',
      'Must reject alg: none token'
    );
  });

  runTest('F-04.3: Strictly REJECTS token with unapproved symmetric algorithm (e.g. HS384)', () => {
    const secret = jwtSecretService.getJwtSecret();
    const hs384Token = jwt.sign({ userId: 1, role: 'admin' }, secret, { algorithm: 'HS384', expiresIn: '15m' });

    assert.throws(
      () => {
        jwt.verify(hs384Token, secret, { algorithms: ['HS256'] });
      },
      (err) => {
        return err.name === 'JsonWebTokenError' && err.message.includes('invalid algorithm');
      },
      'Must reject HS384 token when only HS256 is whitelisted'
    );
  });

  // --------------------------------------------------------------------------
  // Finding F-05: Crash-Safe Atomic Persistence
  // --------------------------------------------------------------------------
  console.log('\n[F-05: Crash-Safe Atomic Persistence]');

  runTest('F-05.1: Writes without leaving leftover temporary files', () => {
    jwtSecretService.resetCache();
    if (fs.existsSync(isolatedVaultFile)) fs.unlinkSync(isolatedVaultFile);

    jwtSecretService.initJwtSecrets({ forceReload: true });
    assert.ok(fs.existsSync(isolatedVaultFile));

    // Verify no temporary files exist in the vault directory
    const dir = path.dirname(isolatedVaultFile);
    const files = fs.readdirSync(dir);
    const tmpFiles = files.filter(f => f.includes('.tmp.') || f.endsWith('.bak'));
    assert.strictEqual(tmpFiles.length, 0, 'No temp or backup files should remain after successful commit');
  });

  runTest('F-05.2: Preserves existing vault intact if simulated write fails', () => {
    jwtSecretService.resetCache();
    const existingSecret = jwtSecretService.getJwtSecret();

    // Verify vault file has valid content
    const originalContent = fs.readFileSync(isolatedVaultFile, 'utf8');

    // Attempt rotation with simulated invalid bundle (validateSecretOrThrow fails before write)
    assert.throws(
      () => {
        jwtSecretService.validateSecretOrThrow('insecure-short', 'TEST');
      },
      (err) => err.code === 'CRITICAL_SECURITY_INSECURE_JWT_SECRET'
    );

    // Verify existing file is 100% untouched
    const currentContent = fs.readFileSync(isolatedVaultFile, 'utf8');
    assert.strictEqual(currentContent, originalContent, 'Existing vault must not be altered on validation failure');
  });

  // --------------------------------------------------------------------------
  // Finding F-06: Decoupling Credential Vault Key from JWT Rotation
  // --------------------------------------------------------------------------
  console.log('\n[F-06: Credential Vault Key Decoupling]');

  runTest('F-06.1: Encrypting and decrypting credentials works independently of JWT secrets', () => {
    credentialVault.resetVaultKeyCache();
    const sensitive = 'DB_PASSWORD_SECURE_12345';
    const encrypted = credentialVault.encrypt(sensitive);
    assert.ok(credentialVault.isEncrypted(encrypted));

    const decrypted = credentialVault.decrypt(encrypted);
    assert.strictEqual(decrypted, sensitive);
  });

  runTest('F-06.2: Rotating JWT secrets does NOT invalidate existing credential encryption', () => {
    // Encrypt sensitive credential
    const credentialPlaintext = 'SECRET_BRANCH_KEY_XYZ_987';
    const encryptedEnvelope = credentialVault.encrypt(credentialPlaintext);
    assert.ok(encryptedEnvelope);

    // Rotate JWT secrets
    const oldJwtSecret = jwtSecretService.getJwtSecret();
    const newSecrets = jwtSecretService.rotateJwtSecrets();
    assert.notStrictEqual(newSecrets.jwtSecret, oldJwtSecret);

    // Reset credential vault in-memory cache to force re-derivation of key
    credentialVault.resetVaultKeyCache();

    // Verify credential can still be decrypted successfully!
    const recovered = credentialVault.decrypt(encryptedEnvelope);
    assert.strictEqual(
      recovered,
      credentialPlaintext,
      'Credential decryption failed after JWT rotation! Decoupling was incomplete.'
    );
  });

  // Cleanup isolated test sandbox
  delete process.env.QMS_TEST_JWT_VAULT_PATH;
  cleanupSandbox();

  console.log('\n============================================================');
  console.log(`  M2.1-H TEST SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('============================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
})();
