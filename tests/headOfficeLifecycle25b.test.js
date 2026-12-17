'use strict';

/**
 * Wave 2.5B — Universal ↔ Head Office lifecycle integration (unit level).
 *
 * A loopback fake Portal returns the exact structured responses of the Portal
 * edge functions (`{ success:false, code, error }`). The DPAPI vault is stubbed
 * (no Windows credential store, no database). Verifies:
 *   - code-first lifecycle classification (suspended / inactive / revoked)
 *   - suspension keeps credentials + pending outbox and keeps heartbeating
 *   - reactivation is detected by the heartbeat and recovers publisher + feedback worker
 *   - permanent revocation halts the loops and the revoked key is never sent again
 *   - branch-revoke (disconnect) and branch-rotate-key structured responses
 */

const assert = require('assert');
const http = require('http');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
delete process.env.QMS_DISABLE_CLOUD_SYNC;

const ROOT = path.resolve(__dirname, '..');
const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
const feedbackService = require(path.join(ROOT, 'backend', 'services', 'feedbackService'));
const publisherModule = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
const { HeadOfficeSyncPublisher, classifyHeadOfficeLifecycleResponse } = publisherModule;
const feedbackWorker = require(path.join(ROOT, 'backend', 'services', 'headOfficeFeedbackSyncWorker'));
const registration = require(path.join(ROOT, 'backend', 'services', 'branchRegistrationService'));

const BRANCH_ID = '0b0b0b0b-0000-4000-8000-000000000001';
const INST_ID = '0c0c0c0c-0000-4000-8000-000000000001';
const KEY_1 = `inst_live_${'a1'.repeat(20)}`;
const KEY_2 = `inst_live_${'b2'.repeat(20)}`;

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ FAIL: ${name}\n      ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n      ') : err}`);
  }
}

// ---------------------------------------------------------------- fake Portal
const portal = {
  mode: 'active', // active | suspended | inactive | branch_inactive | revoked
  validKeys: new Set([KEY_1]),
  requests: [],
  rotateFailure: null, // { status, body } | 'drop'
  nextRotatedKey: KEY_2,
};

function lifecycleReject(res) {
  const map = {
    suspended: ['INSTALLATION_SUSPENDED', 'Branch installation is currently suspended.'],
    inactive: ['INSTALLATION_INACTIVE', 'Branch installation is not active.'],
    branch_inactive: ['BRANCH_INACTIVE', 'Branch is inactive.'],
    revoked: ['INSTALLATION_REVOKED', 'Branch installation has been revoked.'],
  };
  const [code, error] = map[portal.mode];
  res.writeHead(403, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ success: false, code, error }));
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = req.headers['x-branch-key'] || null;
    const fn = url.pathname.split('/').pop();
    portal.requests.push({ fn, key, method: req.method });
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (fn === 'branch-revoke') {
      // Revoke works for suspended/revoked installations (branch disconnect).
      if (!portal.validKeys.has(key)) {
        return json(401, { success: false, code: 'INVALID_BRANCH_CREDENTIALS', error: 'Invalid branch installation credentials.' });
      }
      const already = portal.mode === 'revoked';
      portal.mode = 'revoked';
      return json(200, {
        success: true, revoked: true, already_revoked: already,
        installation_id: INST_ID, branch_id: BRANCH_ID,
        revoked_at: '2026-12-16T10:00:00.000Z', server_time: new Date().toISOString(),
      });
    }

    if (!portal.validKeys.has(key)) {
      return json(401, { success: false, code: 'INVALID_BRANCH_CREDENTIALS', error: 'Invalid branch installation credentials.' });
    }
    if (portal.mode !== 'active') return lifecycleReject(res);

    if (fn === 'branch-rotate-key') {
      if (portal.rotateFailure === 'drop') {
        // Rotation applied server-side, but the response is lost.
        portal.validKeys.delete(key);
        portal.validKeys.add(portal.nextRotatedKey);
        req.socket.destroy();
        return undefined;
      }
      if (portal.rotateFailure) return json(portal.rotateFailure.status, portal.rotateFailure.body);
      portal.validKeys.delete(key);
      portal.validKeys.add(portal.nextRotatedKey);
      return json(200, {
        success: true, rotated: true, installation_id: INST_ID, branch_id: BRANCH_ID,
        api_key: portal.nextRotatedKey, api_key_prefix: portal.nextRotatedKey.slice(0, 16),
        previous_api_key_prefix: key.slice(0, 16), rotated_at: new Date().toISOString(),
      });
    }
    if (fn === 'branch-feedback-sync') {
      return json(200, { success: true, global_templates: [], qr_submissions: [], templates_cursor: null, qr_cursor: null });
    }
    // branch-sync-ingest heartbeat / batch
    return json(200, {
      success: true, installation_id: INST_ID, branch_id: BRANCH_ID,
      heartbeat_recorded: true, heartbeat_interval_seconds: 5, server_time: new Date().toISOString(),
      accepted_ids: [], stale_count: 0,
    });
  });
});

// ---------------------------------------------------------------- vault stub
const vaultState = { creds: null, cleared: 0, rotations: 0, failRotate: 0 };
function installVaultStub(base) {
  vaultState.creds = {
    installationId: INST_ID,
    branchId: BRANCH_ID,
    apiKey: KEY_1,
    endpoint: `${base}/functions/v1/branch-sync-ingest`,
    feedbackSyncEndpoint: `${base}/functions/v1/branch-feedback-sync`,
    revokeEndpoint: `${base}/functions/v1/branch-revoke`,
    rotateEndpoint: `${base}/functions/v1/branch-rotate-key`,
  };
  branchVault.hasCredentials = () => Boolean(vaultState.creds);
  branchVault.getCredentials = () => {
    if (!vaultState.creds) throw new Error('No credentials');
    return { ...vaultState.creds };
  };
  branchVault.rotateCredentials = (newKey) => {
    if (vaultState.failRotate > 0) {
      vaultState.failRotate--;
      throw new Error('DPAPI write failed (simulated)');
    }
    vaultState.rotations++;
    vaultState.creds = { ...vaultState.creds, apiKey: newKey };
    return true;
  };
  branchVault.clearCredentials = () => { vaultState.cleared++; vaultState.creds = null; };
  branchVault.isVaultInvalidated = () => vaultState.creds === null;
  branchVault.inspectSecurityStateForWorkers = () => ({ blocked: false });
  branchVault.readDurablePauseIntent = () => null;
  branchVault.hasDurablePauseIntent = () => false;
  branchVault.maskSecret = (s) => `${String(s).slice(0, 14)}…`;
}

function makePublisher() {
  const pub = new HeadOfficeSyncPublisher();
  pub.setPolicyBlocked(false);
  pub.isConfigured = () => Boolean(vaultState.creds);
  pub._getWatermarkReconciliationState = async () => ({ schemaState: 'post_055', reconciled: true });
  pub.reconcileHistoricalDepartments = async () => ({ requeued: 0, enqueued: 0 });
  pub.syncCalls = 0;
  pub.syncOnce = async () => { pub.syncCalls++; return { status: 'up_to_date', delivered: 0 }; };
  pub.scheduledSyncs = [];
  const origSchedule = pub._scheduleNextSync.bind(pub);
  pub._scheduleNextSync = (epoch, delay = null) => {
    pub.scheduledSyncs.push(delay);
    return origSchedule(epoch, delay);
  };
  return pub;
}

const reqCount = (key, fn) => portal.requests.filter((r) => r.key === key && (!fn || r.fn === fn)).length;

async function main() {
  console.log('\n=====================================================================');
  console.log(' WAVE 2.5B — UNIVERSAL HEAD OFFICE LIFECYCLE INTEGRATION (UNIT)');
  console.log('=====================================================================\n');

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  installVaultStub(base);
  feedbackService.reconcileCloudFeedbackPull = async () => ({ templates: 0, submissions: 0 });
  const fakePool = { query: async () => ({ rows: [] }) };
  feedbackWorker.setPool(fakePool);

  const lifecycleEvents = [];
  let pub;

  try {
    await test('1. Lifecycle classification is code-first and never confuses other 403s', () => {
      const c = classifyHeadOfficeLifecycleResponse;
      assert.deepStrictEqual(c(403, { code: 'INSTALLATION_SUSPENDED' }), { state: 'suspended', code: 'INSTALLATION_SUSPENDED', permanent: false });
      assert.deepStrictEqual(c(403, { code: 'INSTALLATION_INACTIVE' }), { state: 'inactive', code: 'INSTALLATION_INACTIVE', permanent: false });
      assert.deepStrictEqual(c(403, { code: 'BRANCH_INACTIVE' }), { state: 'inactive', code: 'BRANCH_INACTIVE', permanent: false });
      assert.deepStrictEqual(c(403, { code: 'INSTALLATION_REVOKED' }), { state: 'revoked', code: 'INSTALLATION_REVOKED', permanent: true });
      assert.strictEqual(c(403, { code: 'CROSS_BRANCH_ACCESS_REJECTED', error: 'Cross-branch revocation rejected' }), null);
      assert.strictEqual(c(403, { code: 'INSTALLATION_MISMATCH', error: 'installation revoked?' }), null);
      assert.strictEqual(c(403, { code: 'SYNC_PROTOCOL_DOWNGRADE_REJECTED' }), null);
      assert.strictEqual(c(401, { code: 'INVALID_BRANCH_CREDENTIALS' }), null);
      // Legacy Portal (no code): text fallback
      assert.strictEqual(c(403, { error: 'Installation has been suspended' }).state, 'suspended');
      assert.strictEqual(c(403, { error: 'Installation has been revoked' }).permanent, true);
    });

    await test('2. Suspension: hold entered once, credentials + outbox untouched, heartbeat keeps running', async () => {
      pub = makePublisher();
      pub.on('lifecycleChange', (ev) => lifecycleEvents.push(ev));
      pub.start(5000, { skipInitialSync: true });
      assert.ok(await pub.checkConnectivity(), 'active heartbeat succeeds');
      portal.mode = 'suspended';
      assert.strictEqual(await pub.checkConnectivity(), false);
      assert.strictEqual(await pub.checkConnectivity(), false);
      assert.strictEqual(pub.isRevoked, true, 'event sync is held');
      assert.strictEqual(pub.isSuspended, true);
      assert.strictEqual(pub.isPermanentlyRevoked, false);
      assert.strictEqual(pub.lifecycleState, 'suspended');
      assert.strictEqual(lifecycleEvents.filter((e) => e.state === 'suspended').length, 1, 'one lifecycleChange per transition');
      assert.strictEqual(vaultState.cleared, 0, 'DPAPI credentials must never be cleared on suspension');
      assert.strictEqual(vaultState.creds.apiKey, KEY_1);
      assert.ok(pub._probeTimer, 'heartbeat loop keeps running to detect reactivation');
      assert.strictEqual(pub._scheduleNextSync(pub._lifecycleEpoch, 0), null, 'outbox drain refuses to run while held');
      const st = pub.getStatus();
      assert.strictEqual(st.lifecycleState, 'suspended');
      assert.strictEqual(st.lifecycleCode, 'INSTALLATION_SUSPENDED');
    });

    await test('3. Feedback worker pauses on suspension without being marked permanently revoked', async () => {
      feedbackWorker.clearRevocationState();
      const r = await feedbackWorker.pullOnce({ force: true });
      assert.strictEqual(r.status, 'suspended');
      assert.strictEqual(r.code, 'INSTALLATION_SUSPENDED');
      const s = feedbackWorker.getStatus ? feedbackWorker.getStatus() : {};
      if (s && 'isPermanentlyRevoked' in s) assert.strictEqual(s.isPermanentlyRevoked, false);
      assert.strictEqual(feedbackWorker.isRunning, false);
    });

    await test('4. Reactivation: next heartbeat recovers publisher, drains outbox, resumes feedback worker', async () => {
      let reactivated = null;
      pub.once('reactivated', (ev) => { reactivated = ev; });
      portal.mode = 'active';
      pub.scheduledSyncs.length = 0;
      assert.strictEqual(await pub.checkConnectivity(), true);
      assert.ok(reactivated, "'reactivated' emitted");
      assert.strictEqual(reactivated.recoveredFrom, 'suspended');
      assert.strictEqual(pub.isRevoked, false);
      assert.strictEqual(pub.lifecycleState, 'active');
      // Heartbeat loop path schedules the drain when connectivity is restored:
      pub._isOnline = false;
      pub._isRevoked = true; pub._isSuspended = true; pub._lifecycleState = 'suspended';
      await new Promise((resolve) => {
        clearTimeout(pub._probeTimer);
        pub._probeTimer = null;
        pub._probeTimer = pub._scheduleNextProbe(pub._lifecycleEpoch, 0);
        setTimeout(resolve, 600);
      });
      assert.ok(pub.scheduledSyncs.includes(0), 'restored heartbeat triggers an immediate outbox drain');
      assert.strictEqual(feedbackWorker.resumeAfterReactivation(), true, 'feedback worker restarts');
      const r = await feedbackWorker.pullOnce({ force: true });
      assert.strictEqual(r.status, 'success');
      feedbackWorker.stop();
    });

    await test('5. Inactive installation / branch is a temporary hold with the same recovery', async () => {
      portal.mode = 'branch_inactive';
      assert.strictEqual(await pub.checkConnectivity(), false);
      assert.strictEqual(pub.lifecycleState, 'inactive');
      assert.strictEqual(pub.isPermanentlyRevoked, false);
      assert.ok(/inactive/i.test(pub.getStatus().lastError));
      portal.mode = 'active';
      assert.strictEqual(await pub.checkConnectivity(), true);
      assert.strictEqual(pub.lifecycleState, 'active');
    });

    await test('6. Permanent revocation halts both loops; the revoked key is never sent again', async () => {
      portal.mode = 'revoked';
      assert.strictEqual(await pub.checkConnectivity(), false);
      assert.strictEqual(pub.isPermanentlyRevoked, true);
      assert.strictEqual(pub.lifecycleState, 'revoked');
      assert.strictEqual(pub._probeTimer, null, 'heartbeat loop halted');
      assert.strictEqual(pub.isRunning, false);
      assert.strictEqual(vaultState.cleared, 0, 'revocation does not silently wipe the vault');
      const before = reqCount(KEY_1);
      // Any later attempt (restart of loops, manual sync, direct batch post) is refused locally.
      pub.start(5000, { skipInitialSync: true });
      assert.strictEqual(await pub.checkConnectivity(), false);
      const local = await pub._postBatchToEndpoint(branchVault.getCredentials(), []);
      assert.strictEqual(local.localRefusal, true);
      assert.strictEqual(local.body.code, 'INSTALLATION_REVOKED');
      pub.clearRevocationState(); // e.g. admin re-saved the SAME key
      assert.strictEqual(await pub.checkConnectivity(), false);
      assert.strictEqual(reqCount(KEY_1), before, 'zero further network requests with the revoked key');
      pub.stop();
    });

    await test('7. Permanently revoked feedback worker is never auto-resumed', async () => {
      feedbackWorker.holdForLifecycle({ state: 'revoked', permanent: true, reason: 'revoked' });
      assert.strictEqual(feedbackWorker.resumeAfterReactivation(), false);
      assert.strictEqual(feedbackWorker.isRunning, false);
    });

    await test('8. New credentials (re-activation) supersede the revoked key', async () => {
      portal.mode = 'active';
      portal.validKeys = new Set([KEY_2]);
      vaultState.creds.apiKey = KEY_2;
      const p2 = makePublisher();
      p2._revokedKeyFingerprint = pub._revokedKeyFingerprint; // carry the revoked fingerprint
      assert.strictEqual(await p2.checkConnectivity(), true);
      assert.ok(reqCount(KEY_2, 'branch-sync-ingest') >= 1);
      assert.strictEqual(p2._revokedKeyFingerprint, null);
      p2.stop();
    });

    await test('9. Disconnect parses the structured branch-revoke response (active / already revoked / unknown key)', async () => {
      portal.mode = 'active';
      const first = await registration.revokeRemoteInstallation({ creds: branchVault.getCredentials() });
      assert.strictEqual(first.remoteRevocationConfirmed, true);
      assert.strictEqual(first.alreadyRevoked, false);
      assert.strictEqual(first.revokedAt, '2026-12-16T10:00:00.000Z');
      const again = await registration.revokeRemoteInstallation({ creds: branchVault.getCredentials() });
      assert.strictEqual(again.remoteRevocationConfirmed, true);
      assert.strictEqual(again.alreadyRevoked, true);
      const unknown = await registration.revokeRemoteInstallation({ creds: { ...branchVault.getCredentials(), apiKey: KEY_1 } });
      assert.strictEqual(unknown.remoteRevocationConfirmed, false);
      assert.strictEqual(unknown.remoteCredentialAlreadyUnusable, true);
      assert.strictEqual(unknown.code, 'INVALID_BRANCH_CREDENTIALS');
      assert.ok(!/inst_live_/.test(String(unknown.remoteRevocationError)), 'no key material in errors');
    });

    // Fresh active installation for rotation scenarios
    const resetForRotation = (key) => {
      portal.mode = 'active';
      portal.validKeys = new Set([key]);
      vaultState.creds.apiKey = key;
      portal.rotateFailure = null;
      publisherModule.clearRevocationState();
      publisherModule._revokedKeyFingerprint = null;
    };

    await test('10. Branch-initiated rotation commits the server-generated key and verifies it', async () => {
      resetForRotation(KEY_1);
      portal.nextRotatedKey = KEY_2;
      const rot = await registration.rotateKeyWithHeadOffice({ reason: 'scheduled' });
      assert.strictEqual(rot.mode, 'head_office');
      assert.strictEqual(vaultState.creds.apiKey, KEY_2);
      assert.strictEqual(rot.verified, true);
      assert.ok(!JSON.stringify(rot).includes(KEY_2), 'raw key never returned to caller');
      const body = portal.requests.filter((r) => r.fn === 'branch-rotate-key').pop();
      assert.strictEqual(body.key, KEY_1, 'rotation authenticated with the CURRENT key');
    });

    await test('11. Rotation rejected while suspended preserves the existing credentials', async () => {
      resetForRotation(KEY_2);
      portal.mode = 'suspended';
      await assert.rejects(registration.rotateKeyWithHeadOffice(), (err) => {
        assert.strictEqual(err.code, 'INSTALLATION_SUSPENDED');
        assert.strictEqual(err.lifecycleState, 'suspended');
        return true;
      });
      assert.strictEqual(vaultState.creds.apiKey, KEY_2);
    });

    await test('12. Rotation identity mismatch is refused without touching the vault', async () => {
      resetForRotation(KEY_2);
      portal.rotateFailure = { status: 200, body: { success: true, rotated: true, installation_id: '99999999-0000-4000-8000-000000000009', branch_id: BRANCH_ID, api_key: KEY_1 } };
      await assert.rejects(registration.rotateKeyWithHeadOffice(), { code: 'QMS_ROTATION_IDENTITY_MISMATCH' });
      assert.strictEqual(vaultState.creds.apiKey, KEY_2);
    });

    await test('13. Lost rotation response is disambiguated by probing (never retried blindly)', async () => {
      resetForRotation(KEY_2);
      portal.rotateFailure = 'drop';
      portal.nextRotatedKey = `inst_live_${'c3'.repeat(20)}`;
      const rotateCallsBefore = portal.requests.filter((r) => r.fn === 'branch-rotate-key').length;
      await assert.rejects(registration.rotateKeyWithHeadOffice(), (err) => {
        assert.strictEqual(err.code, 'QMS_ROTATION_OUTCOME_UNKNOWN');
        assert.strictEqual(err.currentKeyStillValid, false);
        return true;
      });
      assert.strictEqual(portal.requests.filter((r) => r.fn === 'branch-rotate-key').length, rotateCallsBefore + 1, 'exactly one rotate request');
    });

    await test('14. DPAPI commit failure after a server-side rotation retries once, then fails loudly', async () => {
      resetForRotation(KEY_2);
      portal.nextRotatedKey = `inst_live_${'d4'.repeat(20)}`;
      vaultState.failRotate = 1; // first write fails, retry succeeds
      const rot = await registration.rotateKeyWithHeadOffice();
      assert.strictEqual(vaultState.creds.apiKey, portal.nextRotatedKey);
      assert.strictEqual(rot.verified, true);
      resetForRotation(portal.nextRotatedKey);
      portal.nextRotatedKey = `inst_live_${'e5'.repeat(20)}`;
      vaultState.failRotate = 2;
      await assert.rejects(registration.rotateKeyWithHeadOffice(), { code: 'QMS_ROTATION_COMMIT_FAILED' });
    });
  } finally {
    try { if (pub) pub.stop(); } catch (_) {}
    try { feedbackWorker.stop(); } catch (_) {}
    try { publisherModule.stop(); } catch (_) {}
    await new Promise((r) => server.close(r));
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
