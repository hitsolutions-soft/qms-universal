'use strict';

/**
 * ============================================================================
 * QMS Universal — Phase 1A Windows Security & Upgrade Verification Suite
 * ============================================================================
 *
 * Strictly isolated, disposable Windows sandbox verification (temp directories,
 * HKCU\Software\HitzQMS-Test\* Registry keys, real Windows DPAPI, real icacls,
 * real RegistrySecurity ACLs, real backend/server.js & backup-before-upgrade.ps1).
 *
 * Zero modifications to real C:\ProgramData\HitzQMS, C:\ProgramData\HospitalQMS*,
 * HKLM, live services/tasks, or production databases.
 *
 * Covers reproducible local checks for Scenarios 1-5 and regression proofs for
 * the two Phase 1A in-place upgrade defects discovered during audit:
 *  - Defect 1 (branchVault.js): legacy IBCC Lahore -> Universal upgrade blocked
 *    when install-backend-service.ps1 or jwtSecretService creates HitzQMS\vault\.
 *  - Defect 2 (server.js): startup AUTO_UPDATE_FRONTEND_ENV append mutating
 *    read-only legacy HospitalQMS-IBCC-Lahore\.env fallback file.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
const jwtSecretService = require(path.join(ROOT, 'backend', 'services', 'jwtSecretService'));
const supervisorKeyService = require(path.join(ROOT, 'backend', 'services', 'supervisorKeyService'));
const headOfficeSyncPublisher = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
const headOfficeFeedbackSyncWorker = require(path.join(ROOT, 'backend', 'services', 'headOfficeFeedbackSyncWorker'));

const PS_EXE = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);
const ICACLS_EXE = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'icacls.exe'
);

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name} (${Date.now() - t0}ms)`);
    console.error(`        ${err.stack || err.message}`);
  }
}

function protectWithDpapi(plaintext, salt) {
  const b64Plain = Buffer.from(plaintext, 'utf8').toString('base64');
  const b64Salt = Buffer.from(salt, 'utf8').toString('base64');
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json`,
    `$c = [System.Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($raw.p), [Convert]::FromBase64String($raw.s), [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Convert]::ToBase64String($c)'
  ].join('; ');
  return execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify({ p: b64Plain, s: b64Salt }),
    encoding: 'utf8',
    windowsHide: true
  }).trim();
}

function makeCreds(tag = 'IBCC-AUDIT') {
  return {
    installationId: crypto.randomUUID(),
    branchId: crypto.randomUUID(),
    apiKey: `inst_live_${crypto.randomBytes(24).toString('hex')}`,
    endpoint: 'https://mock-headoffice.hitzqms.test/functions/v1/branch-sync-ingest',
    branchCode: tag,
    branchName: `Branch ${tag}`
  };
}

function setRealDenyAclOnSubKey(subKey, denyRights) {
  const script = `
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$k = $base.OpenSubKey('${subKey.replace(/'/g, "''")}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]::ChangePermissions)
$sec = New-Object System.Security.AccessControl.RegistrySecurity
$sec.SetAccessRuleProtection($true, $false)
$curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::ChangePermissions, [System.Security.AccessControl.AccessControlType]::Allow)))
$sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::${denyRights}, [System.Security.AccessControl.AccessControlType]::Deny)))
$k.SetAccessControl($sec)
$k.Close(); $base.Close()
`.trim();
  execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
}

function restoreFullAclOnSubKey(subKey) {
  const script = `
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$k = $base.OpenSubKey('${subKey.replace(/'/g, "''")}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]::ChangePermissions)
if ($null -ne $k) {
  $sec = New-Object System.Security.AccessControl.RegistrySecurity
  $curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $sec.AddAccessRule((New-Object System.Security.AccessControl.RegistryAccessRule($curSid, [System.Security.AccessControl.RegistryRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  $k.SetAccessControl($sec)
  $k.Close()
}
$base.Close()
`.trim();
  execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('Skipping Windows-specific Phase 1A security audit on non-Windows host.');
    process.exit(0);
  }

  console.log('========================================================================');
  console.log('  QMS Universal — Phase 1A Windows Security & Upgrade Audit Suite');
  console.log('========================================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-p1a-audit-'));

  try {
    // ------------------------------------------------------------------------
    // SCENARIO 1: Windows Service / NT AUTHORITY\SYSTEM Contract & SID Guard
    // ------------------------------------------------------------------------
    await runTest('S1.1: Service registration & launcher contracts enforce NT AUTHORITY\\SYSTEM and preserve sync config', () => {
      const installSvc = fs.readFileSync(path.join(ROOT, 'installer', 'backend', 'install-backend-service.ps1'), 'utf8');
      assert.ok(installSvc.includes('-UserId "NT AUTHORITY\\SYSTEM" -LogonType ServiceAccount -RunLevel Highest'));
      assert.ok(installSvc.includes('New-ScheduledTaskTrigger -AtStartup'));
      assert.ok(installSvc.includes('-ExecutionTimeLimit ([TimeSpan]::Zero)'));
      assert.ok(installSvc.includes('-MultipleInstances IgnoreNew'));
      assert.ok(installSvc.includes('/inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "BUILTIN\\Administrators:(OI)(CI)(F)"'));

      const startBat = fs.readFileSync(path.join(ROOT, 'installer', 'backend', 'start-backend-service.bat'), 'utf8');
      assert.ok(startBat.includes('set "ELECTRON_RUN_AS_NODE=1"'));
      assert.ok(startBat.includes('set "NODE_ENV=production"'));
      assert.ok(startBat.includes('set "QMS_UNIVERSAL_PRODUCT=1"'));
      assert.strictEqual(/^\s*set\s+"?QMS_DISABLE_CLOUD_SYNC\s*=/im.test(startBat), false, 'start-backend-service.bat must never override QMS_DISABLE_CLOUD_SYNC');
    });

    await runTest('S1.2: Real OS SID check rejects non-SYSTEM identity under NODE_ENV=production across vault & anchor writes', () => {
      const probeScript = [
        "const bv = require('./backend/services/branchVault');",
        "const results = {};",
        "const sid = bv.getCurrentWindowsSid({ sidResolver: () => 'S-1-5-18' });",
        "results.realSid = sid;",
        "results.isSystem = sid === 'S-1-5-18';",
        "try { bv.setSidResolverForTest(() => 'S-1-5-18'); results.overrideAllowed = true; } catch (e) { results.overrideAllowed = false; }",
        "try { bv.saveCredentials({ installationId: '11111111-1111-4111-8111-111111111111', branchId: '22222222-2222-4222-8222-222222222222', apiKey: 'inst_live_' + 'a'.repeat(40), endpoint: 'https://portal.example.com/functions/v1/branch-sync-ingest' }, { sidResolver: () => 'S-1-5-18' }); results.saveCode = 'ALLOWED'; } catch (e) { results.saveCode = e.code; }",
        "try { bv.clearCredentials({ sidResolver: () => 'S-1-5-18' }); results.clearCode = 'ALLOWED'; } catch (e) { results.clearCode = e.code; }",
        "try { bv.writeMigrationAnchor({ state: 'disconnected', legacyFallbackAllowed: false, reason: 'test' }, { sidResolver: () => 'S-1-5-18' }); results.anchorCode = 'ALLOWED'; } catch (e) { results.anchorCode = e.code; }",
        "console.log(JSON.stringify(results));"
      ].join(' ');
      const fakePd = path.join(tmpRoot, 's1-prod-pd');
      fs.mkdirSync(fakePd, { recursive: true });
      const out = execFileSync(process.execPath, ['-e', probeScript], {
        cwd: ROOT,
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          USERNAME: process.env.USERNAME,
          USERPROFILE: process.env.USERPROFILE,
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
          NODE_ENV: 'production',
          QMS_UNIVERSAL_PRODUCT: '1',
          PROGRAMDATA: fakePd,
          ALLUSERSPROFILE: fakePd
        },
        encoding: 'utf8',
        windowsHide: true
      }).trim();
      const res = JSON.parse(out.split(/\r?\n/).pop());
      assert.strictEqual(res.overrideAllowed, false, 'setSidResolverForTest must throw in NODE_ENV=production');
      if (!res.isSystem) {
        assert.ok(res.realSid && res.realSid.startsWith('S-1-5-'), `Expected real Windows SID, got ${res.realSid}`);
        assert.strictEqual(res.saveCode, 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
        assert.strictEqual(res.clearCode, 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
        assert.strictEqual(res.anchorCode, 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
      }
    });

    // ------------------------------------------------------------------------
    // SCENARIO 2: Production Registry Hive, 64-Bit View & Real ACL Enforcement
    // ------------------------------------------------------------------------
    await runTest('S2.1: Production Registry descriptor targets HKLM 64-bit view, Global mutex, and ignores test path overrides', () => {
      const desc = branchVault.getMigrationAnchorDescriptor({
        NODE_ENV: 'production',
        QMS_UNIVERSAL_PRODUCT: '1',
        QMS_TEST_ANCHOR_REG_PATH: 'HKCU\\Software\\HitzQMS-Test\\Spoofed\\MigrationAnchor',
        PROGRAMDATA: 'C:\\ProgramData',
        ALLUSERSPROFILE: 'C:\\ProgramData'
      }, { anchorRegistryPath: 'HKCU\\Software\\HitzQMS-Test\\Spoofed2\\MigrationAnchor' });

      assert.strictEqual(desc.backend, 'windows_registry');
      assert.strictEqual(desc.hive, 'LocalMachine');
      assert.strictEqual(desc.regExeHive, 'HKLM');
      assert.strictEqual(desc.subKey, 'SOFTWARE\\HitzQMS\\Universal\\MigrationAnchor');
      assert.strictEqual(desc.fullPath, 'HKLM\\SOFTWARE\\HitzQMS\\Universal\\MigrationAnchor');
      assert.strictEqual(desc.isProductionAnchor, true);
      assert.strictEqual(desc.mutexName, 'Global\\HitzQMS-MigrationAnchor-Universal');

      const bvSrc = fs.readFileSync(path.join(ROOT, 'backend', 'services', 'branchVault.js'), 'utf8');
      assert.ok(bvSrc.includes("'/reg:64'"), 'Fast reg.exe read must force 64-bit registry view');
      assert.ok(bvSrc.includes('[Microsoft.Win32.RegistryView]::Registry64'), '.NET Registry access must force Registry64');
    });

    await runTest('S2.2: Real Windows Registry64 anchor enforces protected ACL (SYSTEM+Admins, no Users) and fails closed on Deny ReadKey/SetValue', () => {
      const savedEnv = { ...process.env };
      const pd = path.join(tmpRoot, 's2-reg-pd');
      fs.mkdirSync(pd, { recursive: true });
      const testAnchor = `HKCU\\Software\\HitzQMS-Test\\AuditS2-${crypto.randomBytes(4).toString('hex')}\\MigrationAnchor`;
      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.PROGRAMDATA = pd;
        process.env.ALLUSERSPROFILE = pd;
        process.env.QMS_TEST_ANCHOR_REG_PATH = testAnchor;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');

        const w1 = branchVault.writeMigrationAnchor({ state: 'universal_initialized', legacyFallbackAllowed: false, reason: 's2_init' }, { forceProduction: true });
        assert.strictEqual(w1.written, true);
        assert.strictEqual(w1.sequence, 1);

        const desc = branchVault.getMigrationAnchorDescriptor();
        const aclScript = `
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$k = $base.OpenSubKey('${desc.subKey.replace(/'/g, "''")}', $false)
$acl = $k.GetAccessControl()
$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { "$($_.IdentityReference.Value):$($_.RegistryRights):$($_.AccessControlType)" })
$k.Close(); $base.Close()
@{ protected = $acl.AreAccessRulesProtected; rules = $rules } | ConvertTo-Json -Compress
`.trim();
        const acl = JSON.parse(execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', aclScript], { encoding: 'utf8', windowsHide: true }).trim());
        assert.strictEqual(acl.protected, true, 'Anchor key must disable ACL inheritance');
        assert.ok(acl.rules.some((r) => r.startsWith('S-1-5-18:FullControl:Allow')));
        assert.ok(acl.rules.some((r) => r.startsWith('S-1-5-32-544:FullControl:Allow')));
        assert.strictEqual(acl.rules.some((r) => r.startsWith('S-1-5-32-545:')), false, 'BUILTIN\\Users must have zero access');

        try {
          setRealDenyAclOnSubKey(desc.subKey, 'ReadKey');
          const denied = branchVault.inspectMigrationAnchor();
          assert.strictEqual(denied.status, 'indeterminate');
          assert.strictEqual(denied.errorCode, 'EACCES');
        } finally {
          restoreFullAclOnSubKey(desc.subKey);
        }

        try {
          setRealDenyAclOnSubKey(desc.subKey, 'SetValue');
          assert.throws(
            () => branchVault.writeMigrationAnchor({ state: 'disconnected', legacyFallbackAllowed: false, reason: 's2_deny_write' }, { forceProduction: true }),
            (err) => err && err.code === 'EACCES'
          );
        } finally {
          restoreFullAclOnSubKey(desc.subKey);
        }
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // SCENARIO 3: DPAPI Credential Encryption, Decryption & Vault ACLs
    // ------------------------------------------------------------------------
    await runTest('S3.1: Real Windows DPAPI CurrentUser roundtrip for branchVault, jwtSecretService, and supervisorKeyService with hardened ACLs', () => {
      const savedEnv = { ...process.env };
      const pd = path.join(tmpRoot, 's3-dpapi-pd');
      fs.mkdirSync(pd, { recursive: true });
      const testAnchor = `HKCU\\Software\\HitzQMS-Test\\AuditS3-${crypto.randomBytes(4).toString('hex')}\\MigrationAnchor`;
      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        delete process.env.QMS_TEST_JWT_VAULT_PATH;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.PROGRAMDATA = pd;
        process.env.ALLUSERSPROFILE = pd;
        process.env.QMS_TEST_ANCHOR_REG_PATH = testAnchor;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();
        jwtSecretService.resetCache();
        supervisorKeyService.resetKeyCache();

        const creds = makeCreds('IBCC-S3');
        branchVault.saveCredentials(creds, { forceProduction: true });
        const vaultFile = path.join(pd, 'HitzQMS', 'vault', 'branch_installation.dpapi');
        const rawVault = fs.readFileSync(vaultFile, 'utf8');
        assert.strictEqual(rawVault.includes(creds.apiKey), false, 'Plaintext API key must never appear on disk');
        const envObj = JSON.parse(rawVault);
        assert.strictEqual(envObj.mode, 'windows_dpapi');
        assert.strictEqual(envObj.scope, 'CurrentUser');

        branchVault.resetCache();
        const dec = branchVault.getCredentials({ forceProduction: true, forceReload: true });
        assert.strictEqual(dec.apiKey, creds.apiKey);
        assert.strictEqual(dec.installationId, creds.installationId);

        // Verify JWT & Supervisor DPAPI vaults also seal/unseal cleanly
        const jwtSecrets = jwtSecretService.initJwtSecrets({ forceReload: true });
        jwtSecretService.resetCache();
        const jwtReloaded = jwtSecretService.initJwtSecrets({ forceReload: true });
        assert.strictEqual(jwtReloaded.jwtSecret, jwtSecrets.jwtSecret);

        const supKey = supervisorKeyService.getOrGenerateSigningKey();
        supervisorKeyService.resetKeyCache();
        const supReloaded = supervisorKeyService.getOrGenerateSigningKey();
        assert.strictEqual(supReloaded.keyId, supKey.keyId);

        // Verify icacls on vault file excludes BUILTIN\Users
        const aclOut = execFileSync(ICACLS_EXE, [vaultFile], { encoding: 'utf8', windowsHide: true });
        assert.ok(/NT AUTHORITY\\SYSTEM:/i.test(aclOut), 'Vault file must grant SYSTEM');
        assert.ok(/BUILTIN\\Administrators:/i.test(aclOut), 'Vault file must grant Administrators');
        assert.strictEqual(/BUILTIN\\Users:/i.test(aclOut), false, 'Vault file must exclude BUILTIN\\Users');
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        jwtSecretService.resetCache();
        supervisorKeyService.resetKeyCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // SCENARIO 4: Cold Restart & Security-State Recovery
    // ------------------------------------------------------------------------
    await runTest('S4.1: Disconnected anchor and durable pause intent survive cold Node restart and sync-state deletion fail-closed', async () => {
      const savedEnv = { ...process.env };
      const pd = path.join(tmpRoot, 's4-cold-pd');
      const uStateDir = path.join(pd, 'HitzQMS', 'sync-state');
      const testAnchor = `HKCU\\Software\\HitzQMS-Test\\AuditS4-${crypto.randomBytes(4).toString('hex')}\\MigrationAnchor`;
      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.PROGRAMDATA = pd;
        process.env.ALLUSERSPROFILE = pd;
        process.env.QMS_TEST_ANCHOR_REG_PATH = testAnchor;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();

        const creds = makeCreds('IBCC-S4');
        branchVault.saveCredentials(creds, { forceProduction: true });
        branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'pre_reboot_pause' }, { forceProduction: true });

        // Cold Node process reads active durable pause intent & blocks startup policy
        const coldPauseScript = [
          "const bv = require('./backend/services/branchVault');",
          "const pub = require('./backend/services/headOfficeSyncPublisher');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          "const intent = bv.readDurablePauseIntent();",
          "const pol = pub.evaluateCloudSyncStartupPolicy({ osDisableFlag: undefined, dotenvDisableFlag: '0', headOfficeConfig: { pairingStatus: 'registered', enabled: true, autoSyncEnabled: true }, hasCredentials: true });",
          "console.log(JSON.stringify({ intentActive: Boolean(intent && intent.active), intentReason: intent && intent.reason, shouldStart: pol.shouldStart, pauseReason: pol.pauseReason }));"
        ].join(' ');
        const pauseOut = execFileSync(process.execPath, ['-e', coldPauseScript], {
          cwd: ROOT,
          env: { ...process.env },
          encoding: 'utf8',
          windowsHide: true
        }).trim();
        const pauseRes = JSON.parse(pauseOut.split(/\r?\n/).pop());
        assert.strictEqual(pauseRes.intentActive, true);
        assert.strictEqual(pauseRes.intentReason, 'pre_reboot_pause');
        assert.strictEqual(pauseRes.shouldStart, false);
        assert.strictEqual(pauseRes.pauseReason, 'pending_pause_reconciliation');

        // Now disconnect, wipe sync-state/, and verify cold process still blocks workers via independent Registry anchor
        branchVault.clearCredentials({ forceProduction: true, reason: 's4_disconnect' });
        fs.rmSync(uStateDir, { recursive: true, force: true });

        const coldDiscScript = [
          "(async () => {",
          "const bv = require('./backend/services/branchVault');",
          "const pub = require('./backend/services/headOfficeSyncPublisher');",
          "const fb = require('./backend/services/headOfficeFeedbackSyncWorker');",
          "bv.setSidResolverForTest(() => 'S-1-5-18');",
          `const fake = ${JSON.stringify(creds)};`,
          "const s = await pub.syncOnce(25, fake, null, { forceRetry: true });",
          "const f = await fb.pullOnce({ force: true, credsOverride: fake });",
          "console.log(JSON.stringify({ hasCreds: bv.hasCredentials({ forceProduction: true, forceReload: true }), anchorState: bv.inspectMigrationAnchor().state, sStatus: s.status, fStatus: f.status }));",
          "})().catch(e => { console.error(e); process.exit(1); });"
        ].join(' ');
        const discOut = execFileSync(process.execPath, ['-e', coldDiscScript], {
          cwd: ROOT,
          env: { ...process.env },
          encoding: 'utf8',
          windowsHide: true
        }).trim();
        const discRes = JSON.parse(discOut.split(/\r?\n/).pop());
        assert.strictEqual(discRes.hasCreds, false);
        assert.strictEqual(discRes.anchorState, 'disconnected');
        assert.strictEqual(discRes.sStatus, 'paused');
        assert.strictEqual(discRes.fStatus, 'paused');
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });

    // ------------------------------------------------------------------------
    // SCENARIO 5: In-Place Upgrade Preservation (Including Proven Defect Fixes)
    // ------------------------------------------------------------------------
    await runTest('S5.1 (Fix #1): Legacy IBCC Lahore -> Universal upgrade preserves credentials when HitzQMS\\vault is pre-created empty OR populated with jwt/supervisor/credential vault files', () => {
      const savedEnv = { ...process.env };
      const runLegacyUpgradeCase = (caseName, populateUniversalVaultFn, expectSuccess) => {
        const pd = fs.mkdtempSync(path.join(tmpRoot, `s5-leg-${caseName}-`));
        const legacyVaultDir = path.join(pd, 'HospitalQMS-IBCC-Lahore', 'vault');
        const universalVaultDir = path.join(pd, 'HitzQMS', 'vault');
        const testAnchor = `HKCU\\Software\\HitzQMS-Test\\AuditS5-${caseName}-${crypto.randomBytes(4).toString('hex')}\\MigrationAnchor`;
        fs.mkdirSync(legacyVaultDir, { recursive: true });
        fs.mkdirSync(universalVaultDir, { recursive: true });

        const legacyCreds = makeCreds(`IBCC-LEG-${caseName}`);
        const legacyCipher = protectWithDpapi(JSON.stringify(legacyCreds), 'hitzqms-ibcc-lahore-branch-vault-v1');
        const legacyVaultFile = path.join(legacyVaultDir, 'branch_installation.dpapi');
        const legacyRaw = JSON.stringify({
          version: '1.0.0',
          mode: 'windows_dpapi',
          scope: 'CurrentUser',
          ciphertext: legacyCipher,
          savedAt: new Date().toISOString()
        }, null, 2);
        fs.writeFileSync(legacyVaultFile, legacyRaw, 'utf8');

        populateUniversalVaultFn(universalVaultDir);

        try {
          process.env.NODE_ENV = 'test';
          delete process.env.QMS_DEV;
          delete process.env.QMS_LAHORE_DEV;
          delete process.env.QMS_RUNTIME_ROOT;
          process.env.QMS_UNIVERSAL_PRODUCT = '1';
          process.env.QMS_BRANCH_KEY = 'qms-universal';
          process.env.PROGRAMDATA = pd;
          process.env.ALLUSERSPROFILE = pd;
          process.env.QMS_TEST_ANCHOR_REG_PATH = testAnchor;
          branchVault.setSidResolverForTest(() => 'S-1-5-18');
          branchVault.resetCache();

          const loc = branchVault.resolveExistingVaultLocation(process.env, { forceProduction: true });
          if (expectSuccess) {
            assert.strictEqual(loc.invalidated, false, `${caseName}: expected valid legacy migration, got ${JSON.stringify(loc)}`);
            assert.strictEqual(loc.source, 'legacy_fallback', `${caseName}: expected legacy_fallback`);
            assert.strictEqual(loc.migrationState, 'legacy_fallback_eligible');
            const creds = branchVault.getCredentials({ forceProduction: true, forceReload: true });
            assert.strictEqual(creds.installationId, legacyCreds.installationId);
            assert.strictEqual(creds.apiKey, legacyCreds.apiKey);
            const anchor = branchVault.inspectMigrationAnchor();
            assert.strictEqual(anchor.status, 'eligible');
            assert.strictEqual(anchor.state, 'legacy_fallback_eligible');
            assert.strictEqual(fs.readFileSync(legacyVaultFile, 'utf8'), legacyRaw, `${caseName}: legacy vault must remain untouched`);
          } else {
            assert.strictEqual(loc.invalidated, true, `${caseName}: unexpected vault contents must fail closed`);
            assert.strictEqual(loc.indeterminate, true);
            assert.strictEqual(loc.errorCode, 'MIGRATION_ANCHOR_MISSING');
            assert.strictEqual(branchVault.inspectMigrationAnchor().status, 'absent', `${caseName}: must not bootstrap anchor on suspicious vault contents`);
          }
        } finally {
          try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
          try { branchVault.setSidResolverForTest(null); } catch (_) {}
          branchVault.resetCache();
          for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
          Object.assign(process.env, savedEnv);
        }
      };

      // Case 1: Empty HitzQMS\vault pre-created by install-backend-service.ps1:459
      runLegacyUpgradeCase('empty-vault', () => {}, true);

      // Case 2: HitzQMS\vault already holds sibling startup vault files (server.js:192 jwt_secrets.dpapi, supervisor key, credential_vault.key)
      runLegacyUpgradeCase('sibling-vault-files', (vDir) => {
        fs.writeFileSync(path.join(vDir, 'jwt_secrets.dpapi'), '{"mode":"windows_dpapi","ciphertext":"stub"}', 'utf8');
        fs.writeFileSync(path.join(vDir, 'supervisor_override_key.dpapi'), '{"mode":"windows_dpapi","ciphertext":"stub"}', 'utf8');
        fs.writeFileSync(path.join(vDir, 'credential_vault.key'), 'a'.repeat(64), 'utf8');
      }, true);

      // Case 3 (Fail-closed security guard): Unexpected/unknown file inside HitzQMS\vault MUST still fail closed!
      runLegacyUpgradeCase('unknown-artifact', (vDir) => {
        fs.writeFileSync(path.join(vDir, 'jwt_secrets.dpapi'), '{"mode":"windows_dpapi","ciphertext":"stub"}', 'utf8');
        fs.writeFileSync(path.join(vDir, 'unexpected_branch_marker.json'), '{"tampered":true}', 'utf8');
      }, false);

      // Case 4 (Fail-closed security guard): Interrupted branch_installation temp file MUST still fail closed!
      runLegacyUpgradeCase('interrupted-tmp', (vDir) => {
        fs.writeFileSync(path.join(vDir, '.branch_installation.dpapi.1234.abcdef.tmp'), '{}', 'utf8');
      }, false);
    });

    await runTest('S5.2 (Fix #2): Real backend/server.js startup falling back to legacy HospitalQMS-IBCC-Lahore\\.env leaves legacy .env byte-for-byte untouched', async () => {
      const pd = fs.mkdtempSync(path.join(tmpRoot, 's5-env-ro-'));
      const jwtTmp = fs.mkdtempSync(path.join(tmpRoot, 's5-jwt-tmp-'));
      const legacyDir = path.join(pd, 'HospitalQMS-IBCC-Lahore');
      fs.mkdirSync(legacyDir, { recursive: true });
      const legacyEnvPath = path.join(legacyDir, '.env');
      const legacyEnvOriginal = 'QMS_DISABLE_CLOUD_SYNC=0\nLEGACY_UPGRADE_ONLY=preserved\n';
      fs.writeFileSync(legacyEnvPath, legacyEnvOriginal, 'utf8');

      const child = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
        cwd: path.join(ROOT, 'backend'),
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          USERNAME: process.env.USERNAME,
          USERPROFILE: process.env.USERPROFILE,
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
          NODE_ENV: 'development',
          QMS_UNIVERSAL_PRODUCT: '1',
          QMS_BRANCH_KEY: 'qms-universal',
          PROGRAMDATA: pd,
          ALLUSERSPROFILE: pd,
          PORT: '59234',
          QMS_TEST_JWT_VAULT_PATH: path.join(jwtTmp, 'jwt_secrets.dpapi')
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      try {
        await new Promise((resolve) => setTimeout(resolve, 3500));
      } finally {
        try { child.kill(); } catch (_) {}
      }

      const legacyEnvAfter = fs.readFileSync(legacyEnvPath, 'utf8');
      assert.strictEqual(
        legacyEnvAfter,
        legacyEnvOriginal,
        `server.js must NEVER mutate read-only legacy HospitalQMS-IBCC-Lahore\\.env! Got:\n${legacyEnvAfter}`
      );
      assert.ok(
        stdout.includes('Loaded environment file from:') && stdout.includes('HospitalQMS-IBCC-Lahore'),
        `Expected server.js to load legacy .env; stdout was:\n${stdout}`
      );
    });

    await runTest('S5.3: In-place R5+ upgrade preserves vault, Registry anchor, pause intent, and backup-before-upgrade + Ensure-StandardUserAcl never leak Users ACL into vault/sync-state', () => {
      const savedEnv = { ...process.env };
      const pd = fs.mkdtempSync(path.join(tmpRoot, 's5-r5-upg-'));
      const universalDir = path.join(pd, 'HitzQMS');
      const vaultDir = path.join(universalDir, 'vault');
      const stateDir = path.join(universalDir, 'sync-state');
      const testAnchor = `HKCU\\Software\\HitzQMS-Test\\AuditS5R5-${crypto.randomBytes(4).toString('hex')}\\MigrationAnchor`;

      try {
        process.env.NODE_ENV = 'test';
        delete process.env.QMS_DEV;
        delete process.env.QMS_LAHORE_DEV;
        delete process.env.QMS_RUNTIME_ROOT;
        delete process.env.QMS_TEST_JWT_VAULT_PATH;
        process.env.QMS_UNIVERSAL_PRODUCT = '1';
        process.env.PROGRAMDATA = pd;
        process.env.ALLUSERSPROFILE = pd;
        process.env.QMS_TEST_ANCHOR_REG_PATH = testAnchor;
        branchVault.setSidResolverForTest(() => 'S-1-5-18');
        branchVault.resetCache();
        jwtSecretService.resetCache();

        const creds = makeCreds('IBCC-R5-UPG');
        branchVault.saveCredentials(creds, { forceProduction: true });
        const jwtBefore = jwtSecretService.initJwtSecrets({ forceReload: true });
        branchVault.writeDurablePauseIntent({ action: 'pause', reason: 'admin_upgrade_pause' }, { forceProduction: true });
        fs.writeFileSync(path.join(universalDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');
        fs.writeFileSync(path.join(universalDir, 'qms-runtime.json'), '{"role":"server","serverPort":5200}\n', 'utf8');

        const anchorBefore = branchVault.inspectMigrationAnchor();
        assert.strictEqual(anchorBefore.state, 'universal_initialized');

        // 1. Run real installer/postgresql/backup-before-upgrade.ps1 -SkipPgDump against isolated ProgramDataDir
        const backupScript = path.join(ROOT, 'installer', 'postgresql', 'backup-before-upgrade.ps1');
        const backupOut = execFileSync(PS_EXE, [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', backupScript,
          '-ProgramDataDir', universalDir,
          '-InstallerVersion', '2.0.0-audit',
          '-SkipPgDump'
        ], { encoding: 'utf8', windowsHide: true });
        assert.ok(backupOut.includes('BACKUP_OK'), `backup-before-upgrade.ps1 failed:\n${backupOut}`);

        // 2. Simulate install-orchestrator.ps1 Ensure-StandardUserAcl on parent HitzQMS dir
        execFileSync(ICACLS_EXE, [universalDir, '/grant', 'BUILTIN\\Users:(OI)(CI)(RX)'], { encoding: 'utf8', windowsHide: true });

        // 3. Verify vault/ and sync-state/ did NOT inherit BUILTIN\Users
        for (const p of [
          vaultDir,
          path.join(vaultDir, 'branch_installation.dpapi'),
          path.join(vaultDir, 'jwt_secrets.dpapi'),
          stateDir,
          path.join(stateDir, 'vault_migration_state.json'),
          path.join(stateDir, 'sync_pause_intent.json')
        ]) {
          const acl = execFileSync(ICACLS_EXE, [p], { encoding: 'utf8', windowsHide: true });
          assert.strictEqual(/BUILTIN\\Users:/i.test(acl), false, `Ensure-StandardUserAcl leaked BUILTIN\\Users onto ${p}:\n${acl}`);
        }

        // 4. Verify credentials, JWT keys, migration anchor, and pause intent are 100% preserved
        branchVault.resetCache();
        jwtSecretService.resetCache();
        const credsAfter = branchVault.getCredentials({ forceProduction: true, forceReload: true });
        assert.strictEqual(credsAfter.installationId, creds.installationId);
        assert.strictEqual(credsAfter.apiKey, creds.apiKey);
        const jwtAfter = jwtSecretService.initJwtSecrets({ forceReload: true });
        assert.strictEqual(jwtAfter.jwtSecret, jwtBefore.jwtSecret);
        const anchorAfter = branchVault.inspectMigrationAnchor();
        assert.strictEqual(anchorAfter.state, 'universal_initialized');
        assert.strictEqual(anchorAfter.sequence, anchorBefore.sequence);
        const pauseAfter = branchVault.readDurablePauseIntent();
        assert.ok(pauseAfter && pauseAfter.active && pauseAfter.reason === 'admin_upgrade_pause');
        assert.strictEqual(fs.readFileSync(path.join(universalDir, '.env'), 'utf8'), 'QMS_DISABLE_CLOUD_SYNC=1\n');
      } finally {
        try { branchVault.deleteTestMigrationAnchorForTest(); } catch (_) {}
        try { branchVault.setSidResolverForTest(null); } catch (_) {}
        branchVault.resetCache();
        jwtSecretService.resetCache();
        for (const k of Object.keys(process.env)) { if (!(k in savedEnv)) delete process.env[k]; }
        Object.assign(process.env, savedEnv);
      }
    });
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n========================================================================');
  console.log(`  Phase 1A Windows Security Audit Summary: ${passed} passed, ${failed} failed`);
  console.log('========================================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal audit suite error:', err);
  process.exit(1);
});
