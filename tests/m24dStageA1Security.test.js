'use strict';

/**
 * ============================================================================
 * QMS Universal — M2.4-D Stage A1 Security, Identity & Transport Verification
 * ============================================================================
 * Covers:
 * 1. SYSTEM (S-1-5-18) DPAPI CurrentUser ownership + non-SYSTEM rejection +
 *    absence of static fallback encryption.
 * 2. Packaged Electron interactive-user backend fallback prevention (main.js & db-error.html).
 * 3. IPv4, IPv6, IPv4-mapped IPv6, userinfo, redirect, DNS rebinding, multi-record DNS,
 *    TLS certificate validation, and test-only HTTP exception isolation.
 * 4. 401/403 endpoint auth, authenticated Mode A configuration + rotation,
 *    Mode C SUPABASE_SERVICE_ROLE_KEY elimination, and /api/health secret inspection.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const assert = require('assert');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

async function runAsyncTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

/**
 * Minimal pure-Node ASN.1 DER generator for ephemeral self-signed X.509 v3
 * certificates with SAN DNS entries so TLS verification tests require zero
 * external binaries or Windows certificate-store mutations.
 */
function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derWrap(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}
function derSeq(...items) {
  return derWrap(0x30, Buffer.concat(items));
}
function derSet(...items) {
  return derWrap(0x31, Buffer.concat(items));
}
function derInt(val) {
  let buf = Buffer.isBuffer(val) ? val : Buffer.from(val);
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) buf = buf.slice(1);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derWrap(0x02, buf);
}
function derOid(dotStr) {
  const parts = dotStr.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derWrap(0x06, Buffer.from(out));
}
function derUtf8(str) {
  return derWrap(0x0c, Buffer.from(str, 'utf8'));
}
function derUtcTime(date) {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const s = iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z';
  return derWrap(0x17, Buffer.from(s, 'ascii'));
}
function derBitString(buf) {
  return derWrap(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}
function generateSelfSignedCert(commonName, sanDnsNames = [commonName]) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  const sigAlg = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])); // sha256WithRSAEncryption
  const cnRdn = derSet(derSeq(derOid('2.5.4.3'), derUtf8(commonName)));
  const name = derSeq(cnRdn);

  const now = new Date();
  const later = new Date(now.getTime() + 24 * 3600 * 1000);
  const validity = derSeq(derUtcTime(now), derUtcTime(later));

  const sanEntries = sanDnsNames.map((dnsName) => derWrap(0x82, Buffer.from(dnsName, 'ascii')));
  const sanExtValue = derWrap(0x04, derSeq(...sanEntries));
  const sanExt = derSeq(derOid('2.5.29.17'), Buffer.from([0x01, 0x01, 0x00]), sanExtValue);
  const exts = derWrap(0xa3, derSeq(sanExt));

  const tbs = derSeq(
    derWrap(0xa0, derInt(Buffer.from([0x02]))), // v3
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    publicKey,
    exts
  );

  const signer = crypto.createSign('sha256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    key: privateKey,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`
  };
}

function makeHttpRequest(app, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: { 'Content-Type': 'application/json', ...headers }
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          srv.close();
          let parsed = raw;
          try { parsed = JSON.parse(raw); } catch (_) { }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      });
      req.on('error', (err) => { srv.close(); reject(err); });
      if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
  });
}

async function main() {
  console.log('\n====================================================================');
  console.log('  M2.4-D STAGE A1: SECURITY, IDENTITY & TRANSPORT HARDENING TESTS');
  console.log('====================================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-m24d-stage-a1-'));
  const savedEnv = { ...process.env };

  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_RUNTIME_ROOT = tmpRoot;
  process.env.NODE_ENV = 'test';
  fs.writeFileSync(path.join(tmpRoot, '.env'), 'PORT=5200\nNODE_ENV=test\nQMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');

  const validator = require('../backend/utils/headOfficeUrlValidator');
  const branchVault = require('../backend/services/branchVault');
  const publisherModule = require('../backend/services/headOfficeSyncPublisher');
  const dal = require('../backend/config/dal');
  const jwtSecretService = require('../backend/services/jwtSecretService');

  // --------------------------------------------------------------------------
  // Group 1: SYSTEM DPAPI Ownership & No Static Fallback
  // --------------------------------------------------------------------------
  console.log('[Group 1: SYSTEM DPAPI Vault Ownership & No Static Fallback]');

  runTest('G1.1: branchVault contains zero static fallback-salt scrypt keys', () => {
    const src = fs.readFileSync(path.join(ROOT, 'backend', 'services', 'branchVault.js'), 'utf8');
    assert.strictEqual(src.includes("'fallback-salt'"), false, 'Must not contain static fallback-salt');
    assert.strictEqual(/scryptSync\(/.test(src), false, 'Must not derive static scrypt keys');
  });

  runTest('G1.2: fallbackProtect and fallbackUnprotect throw on Windows/production', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.throws(() => branchVault.fallbackProtect('secret', tmpRoot), (e) => e.code === 'STATIC_FALLBACK_DISABLED');
      assert.throws(() => branchVault.fallbackUnprotect('fallback:v1:00:00:00', tmpRoot), (e) => e.code === 'VAULT_DOWNGRADE_REJECTED');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  if (process.platform === 'win32') {
    runTest('G1.3: Non-SYSTEM Windows user in production mode fails closed (real OS SID check)', () => {
      const actualSid = branchVault.getCurrentWindowsSid();
      assert.ok(actualSid && actualSid.startsWith('S-1-'), `Expected valid Windows SID, got ${actualSid}`);

      if (actualSid.toUpperCase() !== branchVault.SYSTEM_SID) {
        const prevNodeEnv = process.env.NODE_ENV;
        const prevDev = process.env.QMS_LAHORE_DEV;
        try {
          process.env.NODE_ENV = 'production';
          delete process.env.QMS_LAHORE_DEV;

          assert.throws(
            () => branchVault.assertSystemVaultOwner(),
            (err) => err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
          );
          assert.throws(
            () => branchVault.saveCredentials({
              installationId: '11111111-1111-4111-8111-111111111111',
              branchId: '22222222-2222-4222-8222-222222222222',
              apiKey: 'inst_live_' + 'a'.repeat(32),
              endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
            }),
            (err) => err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
          );
          assert.throws(() => branchVault.getCredentials(), (e) => e.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
          assert.throws(() => branchVault.rotateCredentials('inst_live_' + 'b'.repeat(32)), (e) => e.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
          assert.throws(() => branchVault.clearCredentials(), (e) => e.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
        } finally {
          process.env.NODE_ENV = prevNodeEnv;
          process.env.QMS_LAHORE_DEV = prevDev;
        }
      }
    });

    runTest('G1.4: Production SID guard rejects spoofed non-SYSTEM and allows S-1-5-18 CurrentUser DPAPI roundtrip', () => {
      branchVault.resetCache();
      // Reject non-SYSTEM when forceProduction=true under NODE_ENV=test
      assert.throws(
        () => branchVault.saveCredentials({
          installationId: '11111111-1111-4111-8111-111111111111',
          branchId: '22222222-2222-4222-8222-222222222222',
          apiKey: 'inst_live_' + 'a'.repeat(32),
          endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
        }, {
          forceProduction: true,
          sidResolver: () => 'S-1-5-21-999-1001'
        }),
        (err) => err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED'
      );

      // Authorize SYSTEM SID (S-1-5-18) -> encrypt & decrypt with CurrentUser DPAPI
      const sysOpts = {
        forceProduction: true,
        sidResolver: () => branchVault.SYSTEM_SID
      };
      const initialKey = 'inst_live_' + 'c'.repeat(32);
      const rotatedKey = 'inst_live_' + 'd'.repeat(32);

      branchVault.saveCredentials({
        installationId: '11111111-1111-4111-8111-111111111111',
        branchId: '22222222-2222-4222-8222-222222222222',
        apiKey: initialKey,
        endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
      }, sysOpts);

      const vaultFile = branchVault.resolveVaultFilePath();
      const rawEnvelope = JSON.parse(fs.readFileSync(vaultFile, 'utf8'));
      assert.strictEqual(rawEnvelope.mode, 'windows_dpapi');
      assert.strictEqual(rawEnvelope.scope, 'CurrentUser');
      assert.strictEqual(fs.readFileSync(vaultFile, 'utf8').includes(initialKey), false);

      branchVault.resetCache();
      const loaded = branchVault.getCredentials(sysOpts);
      assert.strictEqual(loaded.apiKey, initialKey);

      branchVault.rotateCredentials(rotatedKey, sysOpts);
      branchVault.resetCache();
      const loadedAfterRotate = branchVault.getCredentials(sysOpts);
      assert.strictEqual(loadedAfterRotate.apiKey, rotatedKey);

      // Reject forged LocalMachine scope or fallback downgrade envelope
      fs.writeFileSync(vaultFile, JSON.stringify({ ...rawEnvelope, scope: 'LocalMachine' }), 'utf8');
      branchVault.resetCache();
      assert.throws(() => branchVault.getCredentials(sysOpts), (e) => e.code === 'VAULT_SCOPE_VIOLATION');

      fs.writeFileSync(vaultFile, JSON.stringify({ ...rawEnvelope, mode: 'aes256_gcm_fallback' }), 'utf8');
      branchVault.resetCache();
      assert.throws(() => branchVault.getCredentials(sysOpts), (e) => e.code === 'VAULT_DOWNGRADE_REJECTED');

      branchVault.clearCredentials(sysOpts);
    });

    runTest('G1.5: NODE_ENV=production ignores spoofed sidResolver and forbids setSidResolverForTest', () => {
      const prevNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        assert.throws(() => branchVault.setSidResolverForTest(() => branchVault.SYSTEM_SID));
        const actualSid = branchVault.getCurrentWindowsSid({ sidResolver: () => branchVault.SYSTEM_SID });
        assert.ok(actualSid && actualSid.startsWith('S-1-'));
        if (process.env.USERNAME && process.env.USERNAME.toUpperCase() !== 'SYSTEM') {
          assert.notStrictEqual(actualSid.toUpperCase(), branchVault.SYSTEM_SID);
        }
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }

      // Verify hardened sandbox dir excludes BUILTIN\Users via real icacls
      const { execFileSync } = require('child_process');
      const aclDir = path.join(tmpRoot, 'acl-check');
      fs.mkdirSync(aclDir, { recursive: true });
      branchVault.hardenWindowsAcl(aclDir);
      const out = execFileSync('icacls.exe', [aclDir], { encoding: 'utf8', windowsHide: true });
      assert.strictEqual(out.includes('BUILTIN\\Users'), false, 'Hardened vault dir must exclude BUILTIN\\Users');
    });
  }

  // --------------------------------------------------------------------------
  // Group 2: Packaged Electron Backend Fallback Prevention
  // --------------------------------------------------------------------------
  console.log('\n[Group 2: Packaged Electron Backend Fallback Prevention]');

  await runAsyncTest('G2.1: Packaged Lahore main.js refuses interactive startBackend fallback and serves SYSTEM recovery UI', async () => {
    const mainPath = path.join(ROOT, 'main.js');
    const mainSrc = fs.readFileSync(mainPath, 'utf8');
    assert.ok(mainSrc.includes('isPackagedSystemBackendRequired'), 'main.js must define isPackagedSystemBackendRequired');
    assert.ok(mainSrc.includes("serviceUnavailable = '1'"), 'main.js must flag serviceUnavailable on recovery screen');
    assert.ok(mainSrc.includes('UNIVERSAL_BACKEND_TASK') || mainSrc.includes('HitzQMS-Backend'), 'main.js must pass SYSTEM task name to recovery screen');

    const pkgSimRoot = fs.mkdtempSync(path.join(tmpRoot, 'pkg-sim-'));
    const pkgAppData = path.join(pkgSimRoot, 'appdata');
    const pkgProgramData = path.join(pkgSimRoot, 'programdata');
    const pkgUserData = path.join(pkgAppData, 'HitzQMS');
    fs.mkdirSync(pkgUserData, { recursive: true });
    fs.mkdirSync(path.join(pkgProgramData, 'HitzQMS'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgUserData, 'qms-config.json'),
      JSON.stringify({ installationMode: 'server', deviceRole: 'server', setupCompleted: true, deviceId: 'test-dev-id' }),
      'utf8'
    );

    const origLoad = Module._load;
    const readyCallbacks = [];
    const secondInstanceCallbacks = [];
    const loadedFiles = [];
    let spawnCount = 0;

    const fakeApp = {
      isPackaged: true,
      name: 'hospital-qms',
      getPath: (name) => (name === 'appData' ? pkgAppData : pkgUserData),
      setPath: () => { },
      requestSingleInstanceLock: () => true,
      whenReady: () => ({ then: (cb) => { readyCallbacks.push(cb); } }),
      on: (ev, cb) => {
        if (ev === 'second-instance') secondInstanceCallbacks.push(cb);
      },
      quit: () => { },
      exit: () => { }
    };
    const fakeBrowserWindow = class {
      constructor() {
        this.webContents = {
          on: () => { },
          once: () => { },
          setWindowOpenHandler: () => { },
          session: { webRequest: { onHeadersReceived: () => { } } }
        };
      }
      setTitle() { }
      loadFile(file, opts) { loadedFiles.push({ file, opts }); }
      loadURL() { }
      isDestroyed() { return false; }
      isMinimized() { return false; }
      show() { }
      focus() { }
      on() { }
    };
    fakeBrowserWindow.getAllWindows = () => [];

    const mainEnvBackup = {
      QMS_LAHORE_DEV: process.env.QMS_LAHORE_DEV,
      QMS_PESHAWAR_DEV: process.env.QMS_PESHAWAR_DEV,
      QMS_LAHORE_PRODUCT: process.env.QMS_LAHORE_PRODUCT,
      QMS_RUNTIME_ROOT: process.env.QMS_RUNTIME_ROOT,
      QMS_CLIENT_PACKAGE: process.env.QMS_CLIENT_PACKAGE,
      ALLUSERSPROFILE: process.env.ALLUSERSPROFILE,
      PROGRAMDATA: process.env.PROGRAMDATA,
      PORT: process.env.PORT
    };
    delete process.env.QMS_LAHORE_DEV;
    delete process.env.QMS_PESHAWAR_DEV;
    delete process.env.QMS_RUNTIME_ROOT;
    delete process.env.QMS_CLIENT_PACKAGE;
    process.env.QMS_LAHORE_PRODUCT = '1';
    process.env.ALLUSERSPROFILE = pkgProgramData;
    process.env.PROGRAMDATA = pkgProgramData;

    const closedSrv = http.createServer();
    await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
    const unusedPort = closedSrv.address().port;
    await new Promise((r) => closedSrv.close(r));
    process.env.PORT = String(unusedPort);

    fs.writeFileSync(
      path.join(pkgProgramData, 'HitzQMS', 'qms-runtime.json'),
      JSON.stringify({ installationMode: 'server', deviceRole: 'server', serverPort: unusedPort }),
      'utf8'
    );

    const enhancedFakeWindow = class extends fakeBrowserWindow {
      getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
      setBounds() { }
      setMinimumSize() { }
      isFullScreen() { return false; }
      isMaximized() { return false; }
      isMinimized() { return false; }
      setMenuBarVisibility() { }
      setAutoHideMenuBar() { }
      setMenu() { }
      center() { }
      once() { }
      close() { }
      destroy() { }
    };
    enhancedFakeWindow.getAllWindows = () => [];

    const origFsExistsSync = fs.existsSync;
    fs.existsSync = (targetPath) => {
      const normalized = String(targetPath || '').replace(/\\/g, '/');
      if (normalized.endsWith('/packaging/client-package.marker') || normalized.endsWith('/CLIENT_PACKAGE')) {
        return false;
      }
      return origFsExistsSync(targetPath);
    };

    delete require.cache[mainPath];
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'electron') {
        return {
          app: {
            ...fakeApp,
            getPath: (name) => (name === 'appData' ? pkgAppData : (name === 'userData' ? pkgUserData : pkgSimRoot))
          },
          BrowserWindow: enhancedFakeWindow,
          shell: { openExternal: () => { } },
          ipcMain: { handle: () => { }, on: () => { } },
          dialog: { showMessageBox: () => Promise.resolve({ response: 0 }) },
          powerSaveBlocker: { start: () => 1, isStarted: () => false },
          powerMonitor: { on: () => { } },
          screen: {
            on: () => { },
            removeListener: () => { },
            getAllDisplays: () => ([{
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              workArea: { x: 0, y: 0, width: 1280, height: 800 }
            }]),
            getPrimaryDisplay: () => ({
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              workArea: { x: 0, y: 0, width: 1280, height: 800 },
              workAreaSize: { width: 1280, height: 800 }
            }),
            getDisplayMatching: () => ({
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              workArea: { x: 0, y: 0, width: 1280, height: 800 },
              workAreaSize: { width: 1280, height: 800 }
            })
          }
        };
      }
      if (request === 'child_process') {
        const realCp = origLoad.apply(this, arguments);
        return {
          ...realCp,
          spawn: (...args) => {
            spawnCount++;
            return realCp.spawn(...args);
          }
        };
      }
      return origLoad.apply(this, arguments);
    };

    try {
      const mainMod = require(mainPath);
      assert.strictEqual(mainMod.isPackagedSystemBackendRequired({
        isPackaged: true,
        isLahore: true,
        isIsolatedDev: false,
        isClientPkg: false
      }), true);
      assert.strictEqual(mainMod.isPackagedSystemBackendRequired({
        isPackaged: false,
        isLahore: true,
        isIsolatedDev: true,
        isClientPkg: false
      }), false);

      if (readyCallbacks.length > 0) {
        await readyCallbacks[0]();
      }
      if (secondInstanceCallbacks.length > 0) {
        await secondInstanceCallbacks[0]();
      }

      // main.js first shows a non-error "starting" status screen (db-error.html?mode=starting), then
      // after its readiness wait fails closed into the SYSTEM recovery variant. Wait for the latter.
      const isStartingScreen = (f) => Boolean(f && f.opts && f.opts.query && f.opts.query.mode === 'starting');
      const waitDeadline = Date.now() + 20000;
      while (Date.now() < waitDeadline && !loadedFiles.some((f) => !isStartingScreen(f))) {
        await new Promise((r) => setTimeout(r, 200));
      }

      assert.strictEqual(spawnCount, 0, 'Packaged Lahore UI MUST NOT spawn interactive-user backend child');
      assert.ok(loadedFiles.length > 0 && isStartingScreen(loadedFiles[0]), `Expected the startup status screen first, got: ${JSON.stringify(loadedFiles)}`);
      assert.ok(
        loadedFiles.some((f) => String(f.file || '').includes('db-error.html')
          && f.opts && f.opts.query
          && f.opts.query.serviceUnavailable === '1'
          && f.opts.query.taskName === 'HitzQMS-Backend'),
        `Expected db-error.html with SYSTEM recovery query params, got: ${JSON.stringify(loadedFiles)}`
      );
    } finally {
      fs.existsSync = origFsExistsSync;
      Module._load = origLoad;
      delete require.cache[mainPath];
      if (mainEnvBackup.QMS_LAHORE_DEV !== undefined) process.env.QMS_LAHORE_DEV = mainEnvBackup.QMS_LAHORE_DEV;
      else delete process.env.QMS_LAHORE_DEV;
      if (mainEnvBackup.QMS_RUNTIME_ROOT !== undefined) process.env.QMS_RUNTIME_ROOT = mainEnvBackup.QMS_RUNTIME_ROOT;
      else delete process.env.QMS_RUNTIME_ROOT;
      if (mainEnvBackup.QMS_LAHORE_PRODUCT !== undefined) process.env.QMS_LAHORE_PRODUCT = mainEnvBackup.QMS_LAHORE_PRODUCT;
      else delete process.env.QMS_LAHORE_PRODUCT;
      if (mainEnvBackup.QMS_PESHAWAR_DEV !== undefined) process.env.QMS_PESHAWAR_DEV = mainEnvBackup.QMS_PESHAWAR_DEV;
      else delete process.env.QMS_PESHAWAR_DEV;
      if (mainEnvBackup.QMS_CLIENT_PACKAGE !== undefined) process.env.QMS_CLIENT_PACKAGE = mainEnvBackup.QMS_CLIENT_PACKAGE;
      else delete process.env.QMS_CLIENT_PACKAGE;
      if (mainEnvBackup.ALLUSERSPROFILE !== undefined) process.env.ALLUSERSPROFILE = mainEnvBackup.ALLUSERSPROFILE;
      if (mainEnvBackup.PROGRAMDATA !== undefined) process.env.PROGRAMDATA = mainEnvBackup.PROGRAMDATA;
      if (mainEnvBackup.PORT !== undefined) process.env.PORT = mainEnvBackup.PORT;
      else delete process.env.PORT;
    }
  });

  runTest('G2.2: db-error.html eliminates Mode C credential form and surfaces SYSTEM recovery instructions', () => {
    const html = fs.readFileSync(path.join(ROOT, 'db-error.html'), 'utf8');
    assert.strictEqual(html.includes('/api/system/update-credentials'), false, 'Mode C credential submission must be absent');
    assert.strictEqual(html.includes('supabaseServiceRoleKey'), false, 'Mode C service-role key field must be absent');
    assert.ok(html.includes('serviceRecoveryCard'), 'Service unavailable recovery card required');
    assert.ok(html.includes('HitzQMS-Backend'), 'Recovery instructions must name SYSTEM scheduled task');
  });

  // --------------------------------------------------------------------------
  // Group 3: IPv4/IPv6 SSRF, URL Userinfo & Test-Only HTTP Exception Isolation
  // --------------------------------------------------------------------------
  console.log('\n[Group 3: IPv4/IPv6 SSRF, URL Hardening & Prod HTTP Isolation]');

  runTest('G3.1: Production prohibits HTTP, loopback, and QMS_ALLOW_HTTP_HEAD_OFFICE=1 unconditionally', () => {
    const prodEnv = { NODE_ENV: 'production', QMS_ALLOW_HTTP_HEAD_OFFICE: '1' };
    assert.throws(() => validator.validateHeadOfficeUrl('http://127.0.0.1:5000/ingest', { env: prodEnv }), (e) => e.code === 'QMS_HTTPS_REQUIRED');
    assert.throws(() => validator.validateHeadOfficeUrl('http://localhost:5000/ingest', { env: prodEnv }), (e) => e.code === 'QMS_HTTPS_REQUIRED');
    assert.throws(() => validator.validateHeadOfficeUrl('https://127.0.0.1/ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
    assert.throws(() => validator.validateHeadOfficeUrl('https://localhost/ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_HOST');
    assert.strictEqual(validator.isTestHttpLoopbackAllowed(prodEnv), false);
  });

  runTest('G3.2: Test-only HTTP exception is strictly isolated to NODE_ENV=test + QMS_ALLOW_HTTP_HEAD_OFFICE=1 + loopback only', () => {
    const strictTestEnv = { NODE_ENV: 'test' };
    assert.throws(() => validator.validateHeadOfficeUrl('http://127.0.0.1:5000/ingest', { env: strictTestEnv }), (e) => e.code === 'QMS_HTTPS_REQUIRED');
    assert.throws(() => validator.validateHeadOfficeUrl('https://127.0.0.1/ingest', { env: strictTestEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
    assert.throws(() => validator.validateHeadOfficeUrl('https://[::1]/ingest', { env: strictTestEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');

    const loopbackTestEnv = { NODE_ENV: 'test', QMS_ALLOW_HTTP_HEAD_OFFICE: '1' };
    assert.ok(validator.validateHeadOfficeUrl('http://127.0.0.1:54321/functions/v1/branch-sync-ingest', { env: loopbackTestEnv }));
    assert.ok(validator.validateHeadOfficeUrl('http://localhost:54321/functions/v1/branch-sync-ingest', { env: loopbackTestEnv }));
    // Even with test loopback flag, external HTTP and non-loopback private/metadata URLs remain blocked!
    assert.throws(() => validator.validateHeadOfficeUrl('http://example.com/ingest', { env: loopbackTestEnv }), (e) => e.code === 'QMS_HTTPS_REQUIRED');
    assert.throws(() => validator.validateHeadOfficeUrl('http://169.254.169.254/latest/meta-data', { env: loopbackTestEnv }), (e) => e.code === 'QMS_HTTPS_REQUIRED');
    assert.throws(() => validator.validateHeadOfficeUrl('https://10.0.0.1/ingest', { env: loopbackTestEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
  });

  runTest('G3.3: IPv4, IPv6, and IPv4-mapped IPv6 SSRF destination ranges are deterministically blocked', () => {
    const blockedIps = [
      '0.0.0.0', '0.1.2.3',
      '10.0.0.1', '10.255.255.254',
      '100.64.0.1', '100.127.255.254',
      '127.0.0.1', '127.255.0.1',
      '169.254.169.254', '169.254.0.1',
      '172.16.0.1', '172.31.255.254',
      '192.0.0.1', '192.0.2.10', '192.88.99.1', '192.168.1.10',
      '198.18.0.1', '198.51.100.1', '203.0.113.5',
      '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
      '::', '::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:10.0.0.1', '::ffff:192.168.1.1',
      'fc00::1', 'fd00::1', 'fd00:ec2::254',
      'fe80::1', 'fe80::1%eth0',
      'ff02::1', '2001:db8::1', '2002:7f00:1::', '64:ff9b::169.254.169.254'
    ];
    for (const ip of blockedIps) {
      const res = validator.isBlockedIpAddress(ip, { allowTestLoopback: false });
      assert.strictEqual(res.blocked, true, `Expected blocked=true for ${ip}`);
    }

    assert.strictEqual(validator.isBlockedIpAddress('93.184.216.34').blocked, false, 'Public IPv4 must be allowed');
    assert.strictEqual(validator.isBlockedIpAddress('2606:4700:4700::1111').blocked, false, 'Public IPv6 must be allowed');

    // URL literal variants (hex/decimal/bracketed IPv6/userinfo/fragments/ports/forbidden host)
    const badUrls = [
      'https://user:pass@portal.example.org/ingest',
      'https://user@portal.example.org/ingest',
      'https://portal.example.org/ingest#frag',
      'https://portal.example.org:8443/ingest',
      'https://2852039166/latest/meta-data',
      'https://0x7f000001/ingest',
      'https://[::ffff:169.254.169.254]/latest',
      'https://[::ffff:127.0.0.1]/ingest',
      'https://[fd00:ec2::254]/latest',
      'https://[fe80::1]/ingest',
      'https://metadata.google.internal/computeMetadata/v1',
      'https://internal-db.local/ingest',
      'https://singlelabel/ingest',
      'https://gyfhbulsjpzbretqykjy.supabase.co/functions/v1/branch-sync-ingest'
    ];
    for (const u of badUrls) {
      assert.throws(() => validator.validateHeadOfficeUrl(u, { env: { NODE_ENV: 'production' } }), `Expected rejection for ${u}`);
    }
  });

  runTest('G3.4: Public IP literals, IPv4-compat, NAT64/Teredo/Discard, zone indices, trailing dot, and non-HTTP schemes are rejected', () => {
    const prodEnv = { NODE_ENV: 'production' };
    assert.throws(() => validator.validateHeadOfficeUrl('https://93.184.216.34/ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
    assert.throws(() => validator.validateHeadOfficeUrl('https://[2606:4700:4700::1111]/ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
    assert.throws(() => validator.validateHeadOfficeUrl('https://[::127.0.0.1]/ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
    assert.throws(() => validator.validateHeadOfficeUrl('https://[64:ff9b::169.254.169.254]/ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_IP_LITERAL');
    assert.throws(() => validator.validateHeadOfficeUrl('https://[fe80::1%25eth0]/ingest', { env: prodEnv }));
    assert.throws(() => validator.validateHeadOfficeUrl('https://example.org./ingest', { env: prodEnv }), (e) => e.code === 'QMS_SSRF_BLOCKED_HOST');
    assert.throws(() => validator.validateHeadOfficeUrl('ftp://portal.example.org/ingest', { env: prodEnv }), (e) => e.code === 'QMS_INVALID_PROTOCOL');
    assert.throws(() => validator.validateHeadOfficeUrl('file://portal.example.org/etc/passwd', { env: prodEnv }), (e) => e.code === 'QMS_INVALID_PROTOCOL');
    assert.throws(() => validator.validateHeadOfficeUrl('file:///etc/passwd', { env: prodEnv }), (e) => e.code === 'QMS_INVALID_URL' || e.code === 'QMS_INVALID_PROTOCOL');

    for (const ip of ['::127.0.0.1', '64:ff9b:1::1', '100::1', '2001::1']) {
      assert.strictEqual(validator.isBlockedIpAddress(ip, { allowTestLoopback: false }).blocked, true, `Expected ${ip} blocked`);
    }

    const loopbackTestEnv = { NODE_ENV: 'test', QMS_ALLOW_HTTP_HEAD_OFFICE: '1' };
    assert.ok(validator.validateHeadOfficeUrl('http://[::1]:54321/functions/v1/branch-sync-ingest', { env: loopbackTestEnv }));
  });

  // --------------------------------------------------------------------------
  // Group 4: DNS Rebinding, Multi-Record DNS, Redirect Block & TLS Validation
  // --------------------------------------------------------------------------
  console.log('\n[Group 4: DNS Rebinding, Redirect Block & TLS Certificate Verification]');

  await runAsyncTest('G4.1: Rejects mixed public+private multi-record DNS responses and DNS rebinding at connect time', async () => {
    // Mixed multi-record IPv4 response
    await assert.rejects(
      () => validator.resolveAndValidateHost('mixed.example.org', {
        env: { NODE_ENV: 'production' },
        lookup: (host, opts, cb) => cb(null, [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 }
        ])
      }),
      (e) => e.code === 'QMS_SSRF_BLOCKED_IP'
    );

    // Mixed multi-record IPv6 response with AWS IPv6 IMDS
    await assert.rejects(
      () => validator.resolveAndValidateHost('mixed6.example.org', {
        env: { NODE_ENV: 'production' },
        lookup: (host, opts, cb) => cb(null, [
          { address: '2606:4700:4700::1111', family: 6 },
          { address: 'fd00:ec2::254', family: 6 }
        ])
      }),
      (e) => e.code === 'QMS_SSRF_BLOCKED_IP'
    );

    // Connection-time DNS rebinding: 1st lookup public, 2nd lookup (request connect) private/loopback
    let callCount = 0;
    const rebindingLookup = (host, opts, cb) => {
      callCount++;
      if (callCount === 1) {
        return cb(null, [{ address: '93.184.216.34', family: 4 }]);
      }
      return cb(null, [{ address: '10.0.0.8', family: 4 }]);
    };

    const preflight = await validator.resolveAndValidateHost('rebind.example.org', {
      env: { NODE_ENV: 'production' },
      lookup: rebindingLookup
    });
    assert.strictEqual(preflight[0].address, '93.184.216.34');

    // Second request at connect time invokes lookup again and rejects the rebinding answer before connect
    await assert.rejects(
      () => validator.requestJsonWithSecurity('https://rebind.example.org/functions/v1/branch-sync-ingest', {
        env: { NODE_ENV: 'production' },
        lookup: rebindingLookup,
        body: []
      }),
      (e) => e.code === 'QMS_SSRF_BLOCKED_IP'
    );
  });

  await runAsyncTest('G4.2: Rejects HTTP 3xx redirects without following target and protects x-branch-key', async () => {
    let trapHits = 0;
    const trapHeaders = [];
    const trapSrv = http.createServer((req, res) => {
      trapHits++;
      trapHeaders.push({ ...req.headers });
      res.writeHead(200);
      res.end('{}');
    });
    await new Promise((r) => trapSrv.listen(0, '127.0.0.1', r));
    const trapPort = trapSrv.address().port;

    let codeToSend = 307;
    const redirSrv = http.createServer((req, res) => {
      res.writeHead(codeToSend, { Location: `http://127.0.0.1:${trapPort}/steal` });
      res.end();
    });
    await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
    const port = redirSrv.address().port;

    const prevAllow = process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
    process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
    try {
      for (const status of [301, 302, 307, 308]) {
        codeToSend = status;
        await assert.rejects(
          () => publisherModule._postBatchToEndpoint({
            endpoint: `http://127.0.0.1:${port}/functions/v1/branch-sync-ingest`,
            apiKey: 'inst_live_' + 'e'.repeat(32)
          }, []),
          (e) => e.code === 'QMS_REDIRECT_BLOCKED'
        );
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(trapHits, 0, 'Redirect Location target must receive ZERO HTTP requests');
      assert.strictEqual(trapHeaders.length, 0, 'x-branch-key must never be forwarded to redirect target');
    } finally {
      if (prevAllow !== undefined) process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = prevAllow;
      else delete process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
      await new Promise((r) => redirSrv.close(r));
      await new Promise((r) => trapSrv.close(r));
    }
  });

  await runAsyncTest('G4.3: Enforces strict TLS certificate validation (rejectUnauthorized: true & hostname SNI)', async () => {
    const validBundle = generateSelfSignedCert('localhost', ['localhost']);
    const tlsSrv = https.createServer({ key: validBundle.key, cert: validBundle.cert }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, accepted_ids: [] }));
    });
    await new Promise((r) => tlsSrv.listen(0, '127.0.0.1', r));
    const port = tlsSrv.address().port;

    try {
      // Without trusted CA, self-signed certificate MUST FAIL certificate validation
      await assert.rejects(
        () => publisherModule._postBatchToEndpoint(
          {
            endpoint: `https://localhost:${port}/functions/v1/branch-sync-ingest`,
            apiKey: 'inst_live_' + 'f'.repeat(32)
          },
          [],
          { allowTestLoopback: true }
        ),
        (err) => /SELF_SIGNED|certificate|CERT/i.test(String(err.code || err.message))
      );

      // With trusted CA and matching hostname, TLS handshake succeeds cleanly
      const okRes = await publisherModule._postBatchToEndpoint(
        {
          endpoint: `https://localhost:${port}/functions/v1/branch-sync-ingest`,
          apiKey: 'inst_live_' + 'f'.repeat(32)
        },
        [],
        { allowTestLoopback: true, ca: validBundle.cert }
      );
      assert.strictEqual(okRes.statusCode, 200);
      assert.strictEqual(okRes.body.success, true);

      // Wrong certificate SAN/CN against pinned public-style lookup -> ERR_TLS_CERT_ALTNAME_INVALID
      const mismatchedBundle = generateSelfSignedCert('wrong.example.org', ['wrong.example.org']);
      const badNameSrv = https.createServer({ key: mismatchedBundle.key, cert: mismatchedBundle.cert }, (req, res) => {
        res.writeHead(200);
        res.end('{}');
      });
      await new Promise((r) => badNameSrv.listen(0, '127.0.0.1', r));
      const badPort = badNameSrv.address().port;

      try {
        await assert.rejects(
          () => validator.requestJsonWithSecurity(`https://localhost:${badPort}/ingest`, {
            allowTestLoopback: true,
            ca: mismatchedBundle.cert,
            body: []
          }),
          (err) => err.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /altnames|hostname/i.test(err.message)
        );
      } finally {
        await new Promise((r) => badNameSrv.close(r));
      }
    } finally {
      await new Promise((r) => tlsSrv.close(r));
    }
  });

  runTest('G4.4: Error scrubbing strips installation tokens, bearer tokens, JWTs, userinfo, and query strings', () => {
    const raw = 'Failed https://alice:s3cr3t@portal.example.org/ingest?token=abc with inst_live_abcdef1234567890abcdef and Bearer secretToken123 and eyJhbGciOiJIUzI1NiJ9.payload123.sig123';
    const scrubbed = validator.redactSensitiveError(raw);
    assert.strictEqual(scrubbed.includes('s3cr3t'), false);
    assert.strictEqual(scrubbed.includes('inst_live_abcdef'), false);
    assert.strictEqual(scrubbed.includes('secretToken123'), false);
    assert.strictEqual(scrubbed.includes('payload123'), false);
    assert.strictEqual(scrubbed.includes('token=abc'), false);
    assert.ok(scrubbed.includes('inst_live_[REDACTED]'));
  });

  await runAsyncTest('G4.5: Rejects TLS 1.0 & TLS 1.1 downgrade servers and ignores caller rejectUnauthorized/minVersion downgrades', async () => {
    const net = require('net');
    const tlsBundle = generateSelfSignedCert('localhost', ['localhost']);

    for (const ver of ['TLSv1', 'TLSv1.1']) {
      const legacySrv = https.createServer({
        key: tlsBundle.key,
        cert: tlsBundle.cert,
        minVersion: ver,
        maxVersion: ver,
        ciphers: 'ALL:@SECLEVEL=0'
      }, (req, res) => {
        res.writeHead(200);
        res.end('{}');
      });
      await new Promise((r) => legacySrv.listen(0, '127.0.0.1', r));
      const port = legacySrv.address().port;
      try {
        await assert.rejects(
          () => validator.requestJsonWithSecurity(`https://localhost:${port}/ingest`, {
            allowTestLoopback: true,
            ca: tlsBundle.cert,
            body: []
          }),
          (err) => err.code === 'EPROTO' || /protocol|version|handshake/i.test(String(err.message))
        );
      } finally {
        await new Promise((r) => legacySrv.close(r));
      }
    }

    // Raw TLS 1.0 ServerHello must also fail client handshake
    const rawTls10 = net.createServer((sock) => {
      sock.once('data', () => {
        const sh = Buffer.concat([Buffer.from([0x03, 0x01]), crypto.randomBytes(32), Buffer.from([0x00, 0x00, 0x2f, 0x00])]);
        const hs = Buffer.concat([Buffer.from([0x02, 0x00, (sh.length >> 8) & 0xff, sh.length & 0xff]), sh]);
        sock.write(Buffer.concat([Buffer.from([0x16, 0x03, 0x01, (hs.length >> 8) & 0xff, hs.length & 0xff]), hs]));
      });
    });
    await new Promise((r) => rawTls10.listen(0, '127.0.0.1', r));
    const rawPort = rawTls10.address().port;
    try {
      await assert.rejects(
        () => validator.requestJsonWithSecurity(`https://localhost:${rawPort}/ingest`, {
          allowTestLoopback: true,
          ca: tlsBundle.cert,
          timeoutMs: 2000,
          body: []
        }),
        (err) => err.code === 'EPROTO' || /unsupported protocol|protocol/i.test(String(err.message))
      );
    } finally {
      await new Promise((r) => rawTls10.close(r));
    }

    // TLS 1.2 succeeds with trusted CA, while untrusted self-signed cert still fails even if caller passes rejectUnauthorized: false
    const tls12Srv = https.createServer({
      key: tlsBundle.key,
      cert: tlsBundle.cert,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2'
    }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => tls12Srv.listen(0, '127.0.0.1', r));
    const okPort = tls12Srv.address().port;
    try {
      const okRes = await validator.requestJsonWithSecurity(`https://localhost:${okPort}/ingest`, {
        allowTestLoopback: true,
        ca: tlsBundle.cert,
        body: []
      });
      assert.strictEqual(okRes.statusCode, 200);

      await assert.rejects(
        () => validator.requestJsonWithSecurity(`https://localhost:${okPort}/ingest`, {
          allowTestLoopback: true,
          rejectUnauthorized: false,
          minVersion: 'TLSv1',
          body: []
        }),
        (err) => /SELF_SIGNED|certificate|CERT/i.test(String(err.code || err.message))
      );
    } finally {
      await new Promise((r) => tls12Srv.close(r));
    }
  });

  await runAsyncTest('G4.6: Sequential HTTP/HTTPS requests re-run createPinnedLookup (no socket reuse) and block DNS rebinding', async () => {
    const certBundle = generateSelfSignedCert('localhost', ['localhost']);
    let serverHits = 0;
    const srv = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
      serverHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, hit: serverHits }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    let phase = 1;
    const dynamicLookup = (host, opts, cb) => {
      if (phase === 1) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
      if (phase === 2) return cb(null, [{ address: '10.0.0.8', family: 4 }]);
      if (phase === 3) return cb(null, [{ address: '::ffff:169.254.169.254', family: 6 }]);
      return cb(null, []);
    };

    try {
      // Request #1 succeeds over live TLS
      const r1 = await validator.requestJsonWithSecurity(`https://localhost:${port}/ingest`, {
        allowTestLoopback: true,
        ca: certBundle.cert,
        lookup: dynamicLookup,
        body: []
      });
      assert.strictEqual(r1.statusCode, 200);
      assert.strictEqual(serverHits, 1);

      // Request #2 against identical origin must NOT reuse connection pool and must reject rebound IPv4
      phase = 2;
      await assert.rejects(
        () => validator.requestJsonWithSecurity(`https://localhost:${port}/ingest`, {
          allowTestLoopback: true,
          ca: certBundle.cert,
          lookup: dynamicLookup,
          body: []
        }),
        (e) => e.code === 'QMS_SSRF_BLOCKED_IP'
      );
      assert.strictEqual(serverHits, 1, 'No TCP/TLS request may reach server after DNS rebind');

      // Request #3 rejects IPv4-mapped IMDS rebind
      phase = 3;
      await assert.rejects(
        () => validator.requestJsonWithSecurity(`https://localhost:${port}/ingest`, {
          allowTestLoopback: true,
          ca: certBundle.cert,
          lookup: dynamicLookup,
          body: []
        }),
        (e) => e.code === 'QMS_SSRF_BLOCKED_IP'
      );

      // Request #4 rejects empty DNS result & DNS error cleanly
      phase = 4;
      await assert.rejects(
        () => validator.resolveAndValidateHost('empty.example.org', { env: { NODE_ENV: 'production' }, lookup: dynamicLookup }),
        (e) => e.code === 'QMS_DNS_EMPTY'
      );
      await assert.rejects(
        () => validator.resolveAndValidateHost('err.example.org', { env: { NODE_ENV: 'production' }, lookup: (h, o, cb) => cb(new Error('ENOTFOUND')) }),
        (e) => e.code === 'QMS_DNS_RESOLUTION_FAILED'
      );
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  await runAsyncTest('G4.7: Proxy env vars (HTTP_PROXY/HTTPS_PROXY/NODE_USE_ENV_PROXY/--use-env-proxy) cannot bypass lookup or SSRF', async () => {
    const { spawnSync } = require('child_process');
    let proxyHits = 0;
    const proxySrv = http.createServer((req, res) => {
      proxyHits++;
      res.writeHead(403);
      res.end();
    });
    proxySrv.on('connect', (req, sock) => {
      proxyHits++;
      sock.destroy();
    });
    await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
    const proxyPort = proxySrv.address().port;

    try {
      const blockedScript = `
        const v = require('./backend/utils/headOfficeUrlValidator');
        v.requestJsonWithSecurity('https://portal.example.org/ingest', {
          env: { NODE_ENV: 'production', ...process.env },
          lookup: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
          timeoutMs: 1000
        }).then(() => process.exit(2)).catch(e => { console.log(e.code || e.message); });
      `;
      const publicScript = `
        const v = require('./backend/utils/headOfficeUrlValidator');
        v.requestJsonWithSecurity('https://portal.example.org/ingest', {
          env: { NODE_ENV: 'production', ...process.env },
          lookup: (h, o, cb) => cb(null, [{ address: '198.51.100.1', family: 4 }]),
          timeoutMs: 800
        }).then(() => process.exit(2)).catch(e => { console.log(e.code || e.message); });
      `;
      const proxyEnv = {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        ALL_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: ''
      };

      const rBlocked = spawnSync(process.execPath, ['--use-env-proxy', '-e', blockedScript], {
        cwd: ROOT,
        env: proxyEnv,
        encoding: 'utf8',
        timeout: 5000
      });
      assert.strictEqual((rBlocked.stdout || '').trim(), 'QMS_SSRF_BLOCKED_IP');

      // Also verify non-blocked public TEST-NET IP with agent:false never connects to HTTPS_PROXY
      const rDirect = spawnSync(process.execPath, ['--use-env-proxy', '-e', `
        const v = require('./backend/utils/headOfficeUrlValidator');
        v.requestJsonWithSecurity('https://portal.example.org/ingest', {
          env: { NODE_ENV: 'production', ...process.env },
          lookup: (h, o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
          timeoutMs: 600
        }).then(r => console.log('HTTP_' + r.statusCode)).catch(e => console.log(e.code || e.message));
      `], {
        cwd: ROOT,
        env: proxyEnv,
        encoding: 'utf8',
        timeout: 5000
      });
      assert.strictEqual(rDirect.status, 0, `Unexpected child exit: ${rDirect.stderr}`);
      assert.strictEqual(proxyHits, 0, 'agent:false must prevent Node --use-env-proxy / HTTPS_PROXY diversion');
      void publicScript;
    } finally {
      await new Promise((r) => proxySrv.close(r));
    }
  });

  // --------------------------------------------------------------------------
  // Group 5: Endpoint Authorization, Mode C Elimination & Public Health Check
  // --------------------------------------------------------------------------
  console.log('\n[Group 5: Endpoint Auth (401/403), Mode C Removal & Health Safety]');

  dal.isReady = () => true;
  dal.getUserById = async (id) => ({
    id,
    username: String(id).includes('staff') ? 'test-staff' : 'test-admin',
    role: String(id).includes('staff') ? 'staff' : 'admin',
    isActive: true,
    token_version: 1,
    sessionExpiry: new Date(Date.now() + 8 * 3600 * 1000).toISOString()
  });
  dal.updateUser = async () => { };
  // PostgreSQL is the authoritative, fail-closed store for head_office_config since Phase 1A:
  // /api/sync/configure must be able to persist the enrollment, so back it with an in-memory row.
  const { installInMemoryHeadOfficeDal } = require('./helpers/inMemoryHeadOfficeDal');
  installInMemoryHeadOfficeDal(dal, {
    enabled: false,
    service_url: '',
    display_name: 'Test Branch',
    branch_uuid: '22222222-2222-4222-8222-222222222222',
    pairing_status: 'unpaired'
  });
  dal.getHeadOfficeMetrics = async () => ({ waiting: 0, serving: 0, completedToday: 0 });

  const secret = jwtSecretService.getJwtSecret();
  const adminToken = jwt.sign({ userId: 'admin-id', username: 'test-admin', role: 'admin', tokenVersion: 1 }, secret, { expiresIn: '1h' });
  const staffToken = jwt.sign({ userId: 'staff-id', username: 'test-staff', role: 'staff', tokenVersion: 1 }, secret, { expiresIn: '1h' });

  const syncRouter = require('../backend/routes/sync');
  const systemRouter = require('../backend/routes/system');
  const headOfficeRouter = require('../backend/routes/headOffice');

  const app = express();
  app.use(express.json());
  app.use('/api/sync', syncRouter);
  app.use('/api/system', systemRouter);
  app.use('/api/settings/head-office', headOfficeRouter);

  await runAsyncTest('G5.1: Protected sync & config routes reject unauthenticated (401) and non-admin (403)', async () => {
    const protectedEndpoints = [
      ['GET', '/api/sync/status'],
      ['GET', '/api/sync/head-office-status'],
      ['GET', '/api/sync/connectivity'],
      ['GET', '/api/sync/config'],
      ['POST', '/api/sync/configure'],
      ['POST', '/api/sync/rotate-key'],
      ['POST', '/api/sync/always-on'],
      ['POST', '/api/sync/trigger'],
      ['POST', '/api/system/update-credentials'],
      ['GET', '/api/settings/head-office'],
      ['POST', '/api/settings/head-office/test']
    ];

    for (const [method, urlPath] of protectedEndpoints) {
      const r401 = await makeHttpRequest(app, method, urlPath, {}, method === 'POST' ? {} : null);
      assert.strictEqual(r401.status, 401, `${method} ${urlPath} expected 401 without token, got ${r401.status}`);

      const r403 = await makeHttpRequest(app, method, urlPath, { Authorization: `Bearer ${staffToken}` }, method === 'POST' ? {} : null);
      assert.strictEqual(r403.status, 403, `${method} ${urlPath} expected 403 for staff role, got ${r403.status}`);
    }
  });

  await runAsyncTest('G5.2: Mode C SUPABASE_SERVICE_ROLE_KEY pathways are eliminated in /sync/configure & /system/update-credentials', async () => {
    const envBefore = fs.readFileSync(path.join(tmpRoot, '.env'), 'utf8');

    const rSync = await makeHttpRequest(app, 'POST', '/api/sync/configure', { Authorization: `Bearer ${adminToken}` }, {
      supabaseUrl: 'https://test-qms.supabase.co',
      supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service_role_secret'
    });
    assert.strictEqual(rSync.status, 410);
    assert.strictEqual(rSync.body.code, 'QMS_MODE_C_RETIRED');

    const rSys = await makeHttpRequest(app, 'POST', '/api/system/update-credentials', { Authorization: `Bearer ${adminToken}` }, {
      supabaseUrl: 'https://test-qms.supabase.co',
      supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service_role_secret'
    });
    assert.strictEqual(rSys.status, 410);
    assert.strictEqual(rSys.body.code, 'QMS_MODE_C_RETIRED');

    const envAfter = fs.readFileSync(path.join(tmpRoot, '.env'), 'utf8');
    assert.strictEqual(envAfter, envBefore, 'Runtime .env must remain completely untouched by retired Mode C payloads');
  });

  await runAsyncTest('G5.3: Authenticated connectivity probes reject SSRF URLs and Admin Mode A enroll/rotate works cleanly', async () => {
    // Reject SSRF on /api/sync/connectivity and /api/settings/head-office/test
    const ssrfProbe1 = await makeHttpRequest(app, 'GET', '/api/sync/connectivity?endpoint=' + encodeURIComponent('https://169.254.169.254/latest'), {
      Authorization: `Bearer ${adminToken}`
    });
    assert.strictEqual(ssrfProbe1.status, 400);

    const ssrfProbe2 = await makeHttpRequest(app, 'POST', '/api/settings/head-office/test', {
      Authorization: `Bearer ${adminToken}`
    }, { serviceUrl: 'https://[::ffff:127.0.0.1]/api/v1/health' });
    assert.strictEqual(ssrfProbe2.status, 400);

    // Local mock HTTPS ingestion gateway
    const certBundle = generateSelfSignedCert('localhost', ['localhost']);
    let lastKey = null;
    const mockIngest = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
      lastKey = req.headers['x-branch-key'];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, accepted_ids: [] }));
    });
    await new Promise((r) => mockIngest.listen(0, '127.0.0.1', r));
    mockIngest.close();

    // Enroll Mode A credentials via /api/sync/configure & rotate via /api/sync/rotate-key
    const origCheck = publisherModule.checkConnectivity.bind(publisherModule);
    publisherModule.checkConnectivity = async () => true;
    try {
      const key1 = 'inst_live_' + '1'.repeat(32);
      const key2 = 'inst_live_' + '2'.repeat(32);

      const enrollRes = await makeHttpRequest(app, 'POST', '/api/sync/configure', {
        Authorization: `Bearer ${adminToken}`
      }, {
        installationId: '11111111-1111-4111-8111-111111111111',
        branchId: '22222222-2222-4222-8222-222222222222',
        apiKey: key1,
        endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest',
        enableSync: false
      });
      assert.strictEqual(enrollRes.status, 200);
      assert.strictEqual(enrollRes.body.provisioned, true);

      publisherModule._isRevoked = true;
      const rotRes = await makeHttpRequest(app, 'POST', '/api/sync/rotate-key', {
        Authorization: `Bearer ${adminToken}`
      }, { newApiKey: key2 });
      assert.strictEqual(rotRes.status, 200);
      assert.strictEqual(rotRes.body.credentialsSaved, true);
      assert.strictEqual(publisherModule.isRevoked, false, 'Key rotation must clear revocation flag');
      assert.strictEqual(branchVault.getCredentials().apiKey, key2);

      // Masked admin diagnostics never return raw key or full endpoint
      const diagRes = await makeHttpRequest(app, 'GET', '/api/sync/status', {
        Authorization: `Bearer ${adminToken}`
      });
      assert.strictEqual(diagRes.status, 200);
      assert.strictEqual(JSON.stringify(diagRes.body).includes(key2), false, 'Raw API key must never leak in diagnostics');
    } finally {
      publisherModule.checkConnectivity = origCheck;
      publisherModule.stop();
      branchVault.clearCredentials();
    }
  });

  runTest('G5.4: Public /api/health in backend/server.js exposes zero Head Office secrets, IDs, or endpoints', () => {
    const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
    const healthIdx = serverSrc.indexOf('app.get("/api/health"');
    assert.ok(healthIdx !== -1, '/api/health route must exist in server.js');
    const healthBlock = serverSrc.slice(healthIdx, serverSrc.indexOf('app.get(["/api/system/network-info"', healthIdx));
    assert.strictEqual(healthBlock.includes('headOfficeSync:'), false, 'Public /api/health must not expose headOfficeSync: publisherStatus');
    assert.strictEqual(healthBlock.includes('publisherStatus.isConfigured'), false, 'Public /api/health must read publisherStatus.configured (H-03)');
    assert.ok(healthBlock.includes('Boolean(publisherStatus.configured)'), 'Public /api/health must derive cloudSync.configured cleanly');
    assert.strictEqual(healthBlock.includes('lastSyncAt'), false, 'Minimal public health cloudSync must exclude detailed sync timestamps');
  });

  await runAsyncTest('G5.5: Live spawned backend/server.js GET /api/health strips sensitive sync identifiers/secrets and reports configured honestly', async () => {
    const { spawn } = require('child_process');
    const srvTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-live-health-'));
    const srvRuntime = path.join(srvTmp, 'runtime');
    fs.mkdirSync(srvRuntime, { recursive: true });
    fs.writeFileSync(path.join(srvRuntime, '.env'), 'QMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');

    // Reserve unused HTTP + unused PG ports cleanly
    const reserveClosedPort = async () => {
      const s = http.createServer();
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const p = s.address().port;
      await new Promise((r) => s.close(r));
      return p;
    };
    const httpPort = await reserveClosedPort();
    const closedPgPort = await reserveClosedPort();

    const secretApiKey = 'inst_live_' + 'z'.repeat(32);
    const installUuid = '99999999-1111-4111-8111-111111111111';
    const branchUuid = '88888888-2222-4222-8222-222222222222';
    const secretEndpoint = 'https://secret-ingest.example.org/functions/v1/branch-sync-ingest';

    // Pre-populate vault in isolated runtime dir using dev/test vault context
    const prevRoot = process.env.QMS_RUNTIME_ROOT;
    const prevDev = process.env.QMS_LAHORE_DEV;
    process.env.QMS_RUNTIME_ROOT = srvRuntime;
    process.env.QMS_LAHORE_DEV = '1';
    branchVault.resetCache();
    branchVault.saveCredentials({
      installationId: installUuid,
      branchId: branchUuid,
      apiKey: secretApiKey,
      endpoint: secretEndpoint
    });
    branchVault.resetCache();
    process.env.QMS_RUNTIME_ROOT = prevRoot;
    process.env.QMS_LAHORE_DEV = prevDev;

    const child = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
      cwd: path.join(ROOT, 'backend'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        QMS_LAHORE_DEV: '1',
        QMS_RUNTIME_ROOT: srvRuntime,
        PORT: String(httpPort),
        HOST: '127.0.0.1',
        LOCAL_PG_PORT: String(closedPgPort),
        LOCAL_PG_DATABASE: 'hospital_qms_lahore_dev',
        LOCAL_PG_USER: 'qms_lahore_dev',
        LOCAL_PG_PASSWORD: 'test-password',
        QMS_DISABLE_CLOUD_SYNC: '1',
        HEADLESS: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    let childLogs = '';
    child.stdout.on('data', (d) => { childLogs += d.toString(); });
    child.stderr.on('data', (d) => { childLogs += d.toString(); });

    try {
      let healthBody = null;
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !healthBody) {
        await new Promise((r) => setTimeout(r, 300));
        healthBody = await new Promise((resolve) => {
          const req = http.get(`http://127.0.0.1:${httpPort}/api/health`, { timeout: 1500 }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => {
              try { resolve(JSON.parse(b)); } catch (_) { resolve(null); }
            });
          });
          req.on('error', () => resolve(null));
          req.on('timeout', () => { req.destroy(); resolve(null); });
        });
      }

      assert.ok(healthBody, `Live server /api/health did not respond within timeout. Logs: ${childLogs.slice(-600)}`);
      const serialized = JSON.stringify(healthBody);
      assert.strictEqual('headOfficeSync' in healthBody, false, 'Public /api/health must omit headOfficeSync');
      assert.strictEqual(serialized.includes(installUuid), false, 'Public /api/health must never leak installationId');
      assert.strictEqual(serialized.includes(branchUuid), false, 'Public /api/health must never leak branchId');
      assert.strictEqual(serialized.includes(secretEndpoint), false, 'Public /api/health must never leak endpoint URL');
      assert.strictEqual(serialized.includes('inst_live_'), false, 'Public /api/health must never leak apiKey prefix');
      assert.ok(healthBody.cloudSync, 'cloudSync summary must be present');
      assert.strictEqual('lastError' in healthBody.cloudSync, false, 'Public /api/health cloudSync must never expose sync lastError');
      assert.strictEqual('lastSyncAt' in healthBody.cloudSync, false, 'Public /api/health cloudSync must never expose sync lastSyncAt');
      // Public health exposes only booleans, a status enum and a policy reason token (never
      // identifiers, endpoints, keys or raw error text).
      assert.deepStrictEqual(Object.keys(healthBody.cloudSync).sort(), [
        'configured', 'disabled', 'durablePauseActive', 'online', 'osKillSwitchActive',
        'pauseReason', 'policyEvaluated', 'running', 'status', 'syncing'
      ]);
      for (const flag of ['configured', 'disabled', 'durablePauseActive', 'online', 'osKillSwitchActive', 'policyEvaluated', 'running', 'syncing']) {
        assert.strictEqual(typeof healthBody.cloudSync[flag], 'boolean', `cloudSync.${flag} must be a boolean`);
      }
      assert.ok(
        healthBody.cloudSync.pauseReason === null || /^[a-z][a-z0-9_]{0,63}$/.test(healthBody.cloudSync.pauseReason),
        `cloudSync.pauseReason must be null or a bare reason token, got ${JSON.stringify(healthBody.cloudSync.pauseReason)}`
      );
      // This server runs against a deliberately closed PostgreSQL port, so it is never startupReady.
      // While degraded, /api/health must not block on synchronous DPAPI/registry vault reads, so it
      // reports configured=false even though the vault holds credentials (server.js health handler).
      assert.strictEqual(healthBody.startupReady, false, 'Closed PostgreSQL port must leave the server degraded');
      assert.strictEqual(healthBody.cloudSync.configured, false, 'Degraded /api/health must not probe the DPAPI vault for configured state');
      assert.strictEqual(healthBody.cloudSync.disabled, true);
      assert.strictEqual(healthBody.cloudSync.status, 'DISABLED');
    } finally {
      try { child.kill(); } catch (_) { }
      try { fs.rmSync(srvTmp, { recursive: true, force: true }); } catch (_) { }
    }
  });

  await runAsyncTest('G5.6: Remaining legacy pairing, disconnect, cloud-status, and system alias routes enforce 401/403', async () => {
    const remainingProtected = [
      ['POST', '/api/sync/disconnect'],
      ['PUT', '/api/settings/head-office'],
      ['POST', '/api/settings/head-office/pair'],
      ['POST', '/api/settings/head-office/disconnect'],
      ['GET', '/api/settings/head-office/cloud-sync-status'],
      ['POST', '/api/system/cloud-sync/configure'],
      ['GET', '/api/system/cloud-sync/config']
    ];
    for (const [method, urlPath] of remainingProtected) {
      const r401 = await makeHttpRequest(app, method, urlPath, {}, method === 'GET' ? null : {});
      assert.strictEqual(r401.status, 401, `${method} ${urlPath} expected 401, got ${r401.status}`);
      const r403 = await makeHttpRequest(app, method, urlPath, { Authorization: `Bearer ${staffToken}` }, method === 'GET' ? null : {});
      assert.strictEqual(r403.status, 403, `${method} ${urlPath} expected 403, got ${r403.status}`);
    }
  });

  await runAsyncTest('G5.7: POST /api/sync/configure enforces SSRF/HTTPS/Peshawar validation and rejects mixed Mode A+C payloads', async () => {
    const baseModeA = {
      installationId: '11111111-1111-4111-8111-111111111111',
      branchId: '22222222-2222-4222-8222-222222222222',
      apiKey: 'inst_live_' + '9'.repeat(32)
    };
    const badEndpoints = [
      ['https://169.254.169.254/functions/v1/branch-sync-ingest', 'QMS_SSRF_BLOCKED_IP_LITERAL'],
      ['https://[::ffff:127.0.0.1]/functions/v1/branch-sync-ingest', 'QMS_SSRF_BLOCKED_IP_LITERAL'],
      ['http://portal.example.org/functions/v1/branch-sync-ingest', 'QMS_HTTPS_REQUIRED'],
      ['https://user:pass@portal.example.org/functions/v1/branch-sync-ingest', 'QMS_INVALID_URL_USERINFO'],
      ['https://gyfhbulsjpzbretqykjy.supabase.co/functions/v1/branch-sync-ingest', 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE']
    ];
    for (const [endpoint, expectedCode] of badEndpoints) {
      const res = await makeHttpRequest(app, 'POST', '/api/sync/configure', { Authorization: `Bearer ${adminToken}` }, {
        ...baseModeA,
        endpoint
      });
      assert.strictEqual(res.status, 400, `Expected 400 for ${endpoint}, got ${res.status}`);
      assert.strictEqual(res.body.code, expectedCode, `Expected ${expectedCode} for ${endpoint}, got ${res.body.code}`);
    }

    const mixedRes = await makeHttpRequest(app, 'POST', '/api/sync/configure', { Authorization: `Bearer ${adminToken}` }, {
      ...baseModeA,
      endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest',
      supabaseServiceRoleKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.mixed_mode_c'
    });
    assert.strictEqual(mixedRes.status, 410);
    assert.strictEqual(mixedRes.body.code, 'QMS_MODE_C_RETIRED');
  });

  if (process.platform === 'win32') {
    await runAsyncTest('G5.8: Non-SYSTEM production calls to /api/sync/configure and /api/sync/rotate-key return HTTP 403 DPAPI_SYSTEM_IDENTITY_REQUIRED', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevDev = process.env.QMS_LAHORE_DEV;
      try {
        process.env.NODE_ENV = 'production';
        delete process.env.QMS_LAHORE_DEV;

        const actualSid = branchVault.getCurrentWindowsSid();
        if (actualSid && actualSid.toUpperCase() !== branchVault.SYSTEM_SID) {
          const cfgRes = await makeHttpRequest(app, 'POST', '/api/sync/configure', { Authorization: `Bearer ${adminToken}` }, {
            installationId: '11111111-1111-4111-8111-111111111111',
            branchId: '22222222-2222-4222-8222-222222222222',
            apiKey: 'inst_live_' + '8'.repeat(32),
            endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
          });
          assert.strictEqual(cfgRes.status, 403, `Expected 403 from /configure under non-SYSTEM prod, got ${cfgRes.status}`);
          assert.strictEqual(cfgRes.body.code, 'DPAPI_SYSTEM_IDENTITY_REQUIRED');

          const rotRes = await makeHttpRequest(app, 'POST', '/api/sync/rotate-key', { Authorization: `Bearer ${adminToken}` }, {
            newApiKey: 'inst_live_' + '7'.repeat(32)
          });
          assert.strictEqual(rotRes.status, 403, `Expected 403 from /rotate-key under non-SYSTEM prod, got ${rotRes.status}`);
          assert.strictEqual(rotRes.body.code, 'DPAPI_SYSTEM_IDENTITY_REQUIRED');
        }
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        process.env.QMS_LAHORE_DEV = prevDev;
      }
    });
  }

  // Remove the isolated HKCU\Software\HitzQMS-Isolated\<hash> anchor created by G5 enrollment
  // (must run before process.env is restored, so the descriptor resolves to this suite's key).
  try { require('../backend/services/branchVault').deleteTestMigrationAnchorForTest(); } catch (_) { }

  // Restore env and clean temp directory
  process.env = savedEnv;
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch (_) { }

  console.log('\n====================================================================');
  console.log(`  STAGE A1 SECURITY SUITE COMPLETE: ${passed} PASSED, ${failed} FAILED`);
  console.log('====================================================================\n');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Stage A1 suite error:', err);
  process.exit(1);
});
