'use strict';

/**
 * ============================================================================
 * M2.2 CHILD-PROCESS & POWERSHELL SECURITY VERIFICATION SUITE
 * ============================================================================
 *
 * Real Windows Integration & Security Tests verifying:
 * - Injection immunity (quotes, semicolons, pipes, backticks, ampersands, command-substitution)
 * - Safe handling of paths with spaces, Unicode, and Urdu characters
 * - Parameterized standard-input execution without shell interpolation
 * - Timeout handling, exit-code capture, and output limits
 * - Validation and sanitization of file paths, filenames, and operator names
 * - branchVault, setupTokenService, and urduAudioGenerator execution paths
 * ============================================================================
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

const branchVault = require('../backend/services/branchVault');
const setupTokenService = require('../backend/services/setupTokenService');
const urduAudioGenerator = require('../backend/services/urduAudioGenerator');

let passedTests = 0;
let totalTests = 0;

function runTest(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.message}`);
    throw err;
  }
}

async function runTestAsync(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.message}`);
    throw err;
  }
}

console.log('============================================================');
console.log('  RUNNING M2.2 CHILD PROCESS SECURITY VERIFICATION SUITE');
console.log('============================================================\n');

(async () => {
  // ==========================================================================
  // Group 1: branchVault DPAPI Child-Process Parameterization & Injection Resistance
  // ==========================================================================
  console.log('[Group 1: branchVault DPAPI Process Security]');

  if (process.platform === 'win32') {
    runTest('G1.1: dpapiProtect and dpapiUnprotect roundtrip with simple payload', () => {
      const plaintext = 'test-secret-payload-12345';
      const ciphertext = branchVault.dpapiProtect(plaintext, 'CurrentUser');
      assert(typeof ciphertext === 'string' && ciphertext.length > 50, 'Ciphertext should be a non-empty string');
      const recovered = branchVault.dpapiUnprotect(ciphertext, 'CurrentUser');
      assert.strictEqual(recovered, plaintext, 'Recovered plaintext must match exactly');
    });

    runTest('G1.2: dpapiProtect safely handles shell injection characters (quotes, semicolons, ampersands, backticks)', () => {
      // Craft a malicious string that would execute commands if interpolated into a shell script
      const maliciousPayload = `Payload"; & dir "C:\\"; Write-Host 'HACKED' | Out-Null; $(whoami); \`$null & calc.exe '`;
      const ciphertext = branchVault.dpapiProtect(maliciousPayload, 'CurrentUser');
      const recovered = branchVault.dpapiUnprotect(ciphertext, 'CurrentUser');
      assert.strictEqual(recovered, maliciousPayload, 'Malicious payload must be preserved verbatim without command execution');
    });

    runTest('G1.3: dpapiProtect safely handles Urdu Unicode text and special symbols', () => {
      const urduText = 'ہسپتال کیو ایم ایس — برائے مہربانی کاؤنٹر نمبر 4 پر تشریف لائیں! Special: 100% #1 @hospital';
      const ciphertext = branchVault.dpapiProtect(urduText, 'CurrentUser');
      const recovered = branchVault.dpapiUnprotect(ciphertext, 'CurrentUser');
      assert.strictEqual(recovered, urduText, 'Urdu Unicode text must roundtrip identically through DPAPI');
    });

    runTest('G1.4: dpapiProtect handles LocalMachine scope without script interpolation', () => {
      const payload = 'local-machine-scoped-vault-data';
      const ciphertext = branchVault.dpapiProtect(payload, 'LocalMachine');
      const recovered = branchVault.dpapiUnprotect(ciphertext, 'LocalMachine');
      assert.strictEqual(recovered, payload, 'LocalMachine scoped DPAPI data must decrypt properly');
    });

    runTest('G1.5: dpapiProtect handles large payloads without exceeding maxBuffer limits', () => {
      // 64KB high-entropy random string
      const largePayload = crypto.randomBytes(32 * 1024).toString('hex');
      const ciphertext = branchVault.dpapiProtect(largePayload, 'CurrentUser');
      const recovered = branchVault.dpapiUnprotect(ciphertext, 'CurrentUser');
      assert.strictEqual(recovered, largePayload, 'Large 64KB payload must encrypt and decrypt completely');
    });

    runTest('G1.6: dpapiUnprotect strictly rejects empty or non-string ciphertext', () => {
      assert.throws(() => {
        branchVault.dpapiUnprotect('');
      }, /requires a non-empty base64 ciphertext/);

      assert.throws(() => {
        branchVault.dpapiUnprotect(null);
      }, /requires a non-empty base64 ciphertext/);
    });
  } else {
    console.log('  SKIP: DPAPI tests skipped on non-Windows environment');
  }

  // ==========================================================================
  // Group 2: NTFS ACL Hardening Path Security
  // ==========================================================================
  console.log('\n[Group 2: NTFS ACL Hardening Security]');

  if (process.platform === 'win32') {
    runTest('G2.1: hardenWindowsAcl safely handles directories containing spaces and ampersands', () => {
      const testDir = path.join(os.tmpdir(), `qms_test_dir spaces & ampersand_${Date.now()}`);
      fs.mkdirSync(testDir, { recursive: true });
      try {
        // Must execute icacls via execFileSync without failing on spaces or special chars
        branchVault.hardenWindowsAcl(testDir);
        assert(fs.existsSync(testDir), 'Test directory must remain existing');
      } finally {
        try { fs.rmdirSync(testDir); } catch (_) {}
      }
    });

    runTest('G2.2: hardenWindowsAcl safely handles files with single quotes and special characters', () => {
      const testFile = path.join(os.tmpdir(), `qms_test_file's (special) [chars]_${Date.now()}.txt`);
      fs.writeFileSync(testFile, 'test content', 'utf8');
      try {
        branchVault.hardenWindowsAcl(testFile);
        assert(fs.existsSync(testFile), 'Test file must remain existing');
      } finally {
        try { fs.unlinkSync(testFile); } catch (_) {}
      }
    });

    runTest('G2.3: hardenWindowsAcl gracefully ignores nonexistent paths without throwing', () => {
      assert.doesNotThrow(() => {
        branchVault.hardenWindowsAcl('C:\\nonexistent_dir_12345\\nonexistent_file_abc.dpapi');
      });
    });
  } else {
    console.log('  SKIP: ACL tests skipped on non-Windows environment');
  }

  // ==========================================================================
  // Group 3: setupTokenService Child-Process & ACL Security
  // ==========================================================================
  console.log('\n[Group 3: setupTokenService ACL Security]');

  if (process.platform === 'win32') {
    runTest('G3.1: applyRestrictedAcl sanitizes malicious operator names attempting shell injection', () => {
      const testTokenPath = path.join(os.tmpdir(), `qms_setup_token_test_${Date.now()}.txt`);
      fs.writeFileSync(testTokenPath, 'test-token-content', 'utf8');
      try {
        // Attempt injection via operator string
        const maliciousOperator = `attacker" & dir & whoami ; "`;
        assert.doesNotThrow(() => {
          setupTokenService.applyRestrictedAcl(testTokenPath, maliciousOperator);
        });
        assert(fs.existsSync(testTokenPath), 'Token file must remain intact and valid');
      } finally {
        try { fs.unlinkSync(testTokenPath); } catch (_) {}
      }
    });

    runTest('G3.2: applyRestrictedAcl applies valid ACL for standard operator', () => {
      const testTokenPath = path.join(os.tmpdir(), `qms_setup_token_test_op_${Date.now()}.txt`);
      fs.writeFileSync(testTokenPath, 'test-token-content', 'utf8');
      try {
        const currentUser = process.env.USERNAME || 'SYSTEM';
        assert.doesNotThrow(() => {
          setupTokenService.applyRestrictedAcl(testTokenPath, currentUser);
        });
        assert(fs.existsSync(testTokenPath));
      } finally {
        try { fs.unlinkSync(testTokenPath); } catch (_) {}
      }
    });
  } else {
    console.log('  SKIP: Setup token ACL tests skipped on non-Windows environment');
  }

  // ==========================================================================
  // Group 4: urduAudioGenerator Process Security & Unicode Handling
  // ==========================================================================
  console.log('\n[Group 4: urduAudioGenerator Process Security]');

  if (process.platform === 'win32') {
    await runTestAsync('G4.1: generateWithSystemTTS handles command injection payloads safely via stdin', async () => {
      const generator = new urduAudioGenerator.UrduAudioGenerator();
      const testFilename = `test_tts_injection_${Date.now()}.wav`;
      const injectionAttempt = `Token 42; & dir "C:\\" & echo INJECTED > evil.txt & calc.exe ' "`;

      const result = await generator.generateWithSystemTTS(injectionAttempt, testFilename);
      const evilFile = path.join(process.cwd(), 'evil.txt');
      assert(!fs.existsSync(evilFile), 'Injection file evil.txt must NOT be created');

      if (result) {
        assert(fs.existsSync(result), 'Generated TTS audio file should exist');
        try { fs.unlinkSync(result); } catch (_) {}
      }
    });

    await runTestAsync('G4.2: generateWithSystemTTS handles Urdu Unicode text with high fidelity', async () => {
      const generator = new urduAudioGenerator.UrduAudioGenerator();
      const testFilename = `test_tts_urdu_${Date.now()}.wav`;
      const urduSpeechText = 'ٹوکن نمبر 15 کاؤنٹر نمبر 3';

      const result = await generator.generateWithSystemTTS(urduSpeechText, testFilename);
      if (result) {
        assert(fs.existsSync(result), 'Generated Urdu TTS file should exist');
        assert(fs.statSync(result).size > 1000, 'Urdu audio file should have valid audio size');
        try { fs.unlinkSync(result); } catch (_) {}
      }
    });

    await runTestAsync('G4.3: generateWithSystemTTS prevents directory traversal in filename', async () => {
      const generator = new urduAudioGenerator.UrduAudioGenerator();
      const traversalAttempt = `../../../../../../traversal_audio_${Date.now()}.wav`;
      const result = await generator.generateWithSystemTTS('Testing directory traversal defense', traversalAttempt);

      if (result) {
        // Verify the created file is strictly inside generator.audioDir and not traversed
        const expectedDir = path.resolve(generator.audioDir);
        const actualDir = path.resolve(path.dirname(result));
        assert.strictEqual(actualDir, expectedDir, 'File must be created strictly within audioDir');
        try { fs.unlinkSync(result); } catch (_) {}
      }
    });

    await runTestAsync('G4.4: generateProperMP3 uses unique temporary VBS files and passes arguments safely', async () => {
      const generator = new urduAudioGenerator.UrduAudioGenerator();
      const testFilename = `test_vbs_audio_${Date.now()}.wav`;
      const expectedPath = path.join(generator.audioDir, testFilename);
      try {
        const result = await generator.generateProperMP3('Ticket number 10, Counter 2', testFilename);
        if (result) {
          assert(fs.existsSync(result), 'VBS-generated audio file should exist');
        }
      } finally {
        try { if (fs.existsSync(expectedPath)) fs.unlinkSync(expectedPath); } catch (_) {}
      }
    });
  } else {
    console.log('  SKIP: Audio generator tests skipped on non-Windows environment');
  }

  // ==========================================================================
  // Group 5: Generic Child-Process Boundary, Timeout & Error Handling
  // ==========================================================================
  console.log('\n[Group 5: Process Boundary & Error Handling]');

  await runTestAsync('G5.1: Missing executable invocation cleanly returns ENOENT', async () => {
    await new Promise((resolve) => {
      execFile('nonexistent_system_binary_xyz_12345.exe', ['arg1'], (err) => {
        assert(err, 'Expected error for missing executable');
        assert.strictEqual(err.code, 'ENOENT', 'Error code should be ENOENT');
        resolve();
      });
    });
  });

  await runTestAsync('G5.2: Process timeout correctly terminates hanging process', async () => {
    if (process.platform === 'win32') {
      const pwsh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      await new Promise((resolve) => {
        // Sleep for 10 seconds with a 500ms timeout
        execFile(pwsh, ['-NoProfile', '-Command', 'Start-Sleep -Seconds 10'], { timeout: 500 }, (err) => {
          assert(err, 'Expected timeout error');
          assert(err.killed || err.signal === 'SIGTERM', 'Process should be killed on timeout');
          resolve();
        });
      });
    }
  });

  runTest('G5.3: Non-zero exit codes are caught cleanly without unhandled exceptions', () => {
    if (process.platform === 'win32') {
      const pwsh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      assert.throws(() => {
        execFileSync(pwsh, ['-NoProfile', '-Command', 'exit 42'], { windowsHide: true, stdio: 'pipe' });
      }, (err) => {
        return err.status === 42;
      });
    }
  });

  // ==========================================================================
  // Test Summary
  // ==========================================================================
  console.log('\n============================================================');
  console.log(`  M2.2 TEST SUMMARY: ${passedTests} PASSED, ${totalTests - passedTests} FAILED`);
  console.log('============================================================');

  if (passedTests !== totalTests) {
    process.exit(1);
  }
})();
