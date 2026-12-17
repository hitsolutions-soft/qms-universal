'use strict';

/**
 * Wave 2.5B — REAL cross-repository lifecycle test (local only).
 *
 *   Universal (this repo)                         Head Office Portal (read-only repo)
 *   ───────────────────────                       ───────────────────────────────────
 *   isolated PostgreSQL + all Universal           ephemeral PostgreSQL + all Portal migrations
 *   migrations, real outbox triggers              real edge handlers over loopback HTTP
 *   real DPAPI vault (isolated runtime)           real admin RPCs (suspend / reactivate / revoke)
 *   real HeadOfficeSyncPublisher (5 s heartbeat)  (tests/helpers/portalLifecycleGateway.ts)
 *   real feedback worker + registration service
 *   real server lifecycle wiring
 *
 * Scenario: deliver → suspend → (pending events held, nothing lost) → reactivate
 * (automatic recovery, exactly-once delivery) → branch-initiated key rotation
 * (old key rejected) → permanent revocation (revoked key never sent again,
 * pending events preserved) → disconnect (structured already_revoked).
 *
 * Skips (exit 0) when the Portal repository is not present next to this one.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORTAL_ROOT = path.resolve(process.env.PORTAL_ROOT || path.join(ROOT, '..', 'QMS Head Office Portal'));
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const { startIsolatedTestCluster } = require(path.join(ROOT, 'tests', 'helpers', 'isolatedTestPg'));
const { mapOutboxToDomainEvent } = require(path.join(ROOT, 'backend', 'services', 'branchEventMapper'));

let passed = 0;
let failed = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (err) {
    failed++;
    console.log(`  ✗ FAIL: ${name}\n      ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n      ') : err}`);
    throw err;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, fn, timeoutMs = 20000, intervalMs = 250) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return Date.now() - t0;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for: ${label}`);
}
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function startGateway(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', path.join(__dirname, 'helpers', 'portalLifecycleGateway.ts')], {
      env: { ...process.env, ...env, PORTAL_ROOT },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Portal gateway did not start:\n${out.slice(-3000)}`)), 300000);
    const onData = (d) => {
      out += d.toString();
      const m = out.match(/GATEWAY_READY (\{.*\})/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, ...JSON.parse(m[1]) });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Portal gateway exited (${code}):\n${out.slice(-3000)}`)); });
  });
}

async function main() {
  console.log('\n=====================================================================');
  console.log(' WAVE 2.5B — CROSS-REPO LIFECYCLE: Universal ⇄ Head Office Portal');
  console.log('=====================================================================\n');
  if (!fs.existsSync(path.join(PORTAL_ROOT, 'supabase', 'functions', 'branch-rotate-key', 'handler.ts'))) {
    console.log(`  SKIP: Portal repository not found at ${PORTAL_ROOT}`);
    return;
  }

  const prev = { NODE_ENV: process.env.NODE_ENV, QMS_ALLOW_HTTP_HEAD_OFFICE: process.env.QMS_ALLOW_HTTP_HEAD_OFFICE, QMS_DISABLE_CLOUD_SYNC: process.env.QMS_DISABLE_CLOUD_SYNC };
  process.env.NODE_ENV = 'test';
  process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;

  const branchId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const apiKey1 = `inst_live_${crypto.randomBytes(24).toString('hex')}`;

  console.log('  Starting Portal gateway (real handlers + full Portal migrations) and Universal cluster…');
  const [gateway, cluster] = await Promise.all([
    startGateway({ GATEWAY_API_KEY: apiKey1, GATEWAY_BRANCH_ID: branchId, GATEWAY_INSTALLATION_ID: installationId }),
    startIsolatedTestCluster({ tmpPrefix: 'qms-w25b-cross-' }),
  ]);
  fs.writeFileSync(path.join(cluster.runtimeDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

  const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
  const publisher = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
  const feedbackWorker = require(path.join(ROOT, 'backend', 'services', 'headOfficeFeedbackSyncWorker'));
  const registration = require(path.join(ROOT, 'backend', 'services', 'branchRegistrationService'));
  const { attachHeadOfficeLifecycleListeners } = require(path.join(ROOT, 'backend', 'services', 'headOfficeLifecycleWiring'));
  branchVault.resetCache();

  const pool = new Pool(cluster.appCfg);
  const fnBase = `${gateway.baseUrl}/functions/v1`;
  branchVault.saveCredentials({
    installationId,
    branchId,
    apiKey: apiKey1,
    endpoint: `${fnBase}/branch-sync-ingest`,
    watermarksEndpoint: `${fnBase}/branch-sync-watermarks`,
    feedbackSyncEndpoint: `${fnBase}/branch-feedback-sync`,
    revokeEndpoint: `${fnBase}/branch-revoke`,
    rotateEndpoint: `${fnBase}/branch-rotate-key`,
    portalUrl: gateway.baseUrl,
    branchCode: 'W25B',
    branchName: 'Wave 2.5B Branch',
    installationCode: 'w25b-main',
    installationName: 'W25B Main Server',
    registeredAt: new Date().toISOString(),
  }, { allowTestLoopback: true });

  publisher.setPool(pool);
  publisher.setPolicyBlocked(false);
  feedbackWorker.setPool(pool);
  const configPatches = [];
  const uiEvents = [];
  attachHeadOfficeLifecycleListeners({
    publisher,
    feedbackWorker,
    upsertConfig: async (patch) => { configPatches.push(patch); },
    emit: (name, payload) => uiEvents.push({ name, payload }),
  });

  const state = async () => (await fetch(`${gateway.baseUrl}/__state`)).json();
  const admin = async (action) => {
    const r = await fetch(`${gateway.baseUrl}/__admin/${action}`, { method: 'POST' });
    const body = await r.json();
    assert.strictEqual(r.status, 200, `admin ${action} failed: ${JSON.stringify(body)}`);
    return body;
  };
  const outbox = async () => (await pool.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE COALESCE(d.status, 'pending') <> 'delivered')::int AS undelivered,
           COUNT(*) FILTER (WHERE d.status IN ('blocked', 'failed'))::int AS quarantined
    FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id`)).rows[0];
  let tag = 0;
  const { rows: [dept] } = await pool.query(
    `INSERT INTO departments (name, code, prefix, estimated_wait_time, active, queue_status)
     VALUES ('W25B Attestation', 'W25B-ATT', 'W', 10, TRUE, 'active') RETURNING *`);
  const issueTicket = async () => { tag++; return (await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id])).rows[0]; };
  const hitsWithKeySince = (st, key, since) => st.hits.filter((h) => h.keyHash === sha256(key) && h.at >= since);

  let currentKey = apiKey1;
  try {
    await step('1. Active: real heartbeat + outbox delivery + feedback pull against the real Portal', async () => {
      await issueTicket();
      publisher.start(5000);
      await waitFor('outbox fully delivered', async () => (await outbox()).undelivered === 0, 45000);
      const st = await state();
      assert.ok(st.last_heartbeat_at, 'Portal recorded the branch heartbeat');
      assert.ok(Number(st.ingested_events) >= 1);
      const pull = await feedbackWorker.pullOnce({ force: true });
      assert.strictEqual(pull.status, 'success', JSON.stringify(pull));
      feedbackWorker.start(60000);
    });

    let suspendedOutbox;
    let heldCloudEventIds = [];
    let ingestedBeforeSuspend;
    await step('2. Suspension detected by the heartbeat; credentials + pending events preserved', async () => {
      ingestedBeforeSuspend = Number((await state()).ingested_events);
      await admin('suspend');
      const detectMs = await waitFor('publisher suspended', () => publisher.lifecycleState === 'suspended', 12000);
      console.log(`      suspension detected in ${(detectMs / 1000).toFixed(1)} s`);
      await issueTicket();
      await issueTicket();
      await sleep(12000);
      suspendedOutbox = await outbox();
      const { rows: heldRows } = await pool.query(`
        SELECT o.* FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE COALESCE(d.status, 'pending') <> 'delivered'`);
      heldCloudEventIds = heldRows
        .filter((row) => mapOutboxToDomainEvent(row, { branchId, installationId }))
        .map((row) => String(row.operation_id));
      assert.ok(heldCloudEventIds.length >= 2, 'held rows include cloud events');
      const st = await state();
      assert.ok(suspendedOutbox.undelivered >= 2, `pending events held (${JSON.stringify(suspendedOutbox)})`);
      assert.strictEqual(suspendedOutbox.quarantined, 0, 'no event quarantined during suspension');
      assert.strictEqual(Number(st.ingested_events), ingestedBeforeSuspend, 'nothing ingested while suspended');
      assert.strictEqual(branchVault.hasCredentials(), true, 'DPAPI credentials preserved');
      assert.strictEqual(branchVault.getCredentials().apiKey, apiKey1);
      assert.strictEqual(publisher.isPermanentlyRevoked, false);
      const suspendedHeartbeats = st.hits.filter((h) => h.fn === 'branch-sync-ingest' && h.code === 'INSTALLATION_SUSPENDED');
      assert.ok(suspendedHeartbeats.length >= 2, 'heartbeat keeps probing during suspension');
      assert.strictEqual(feedbackWorker.isRunning, false, 'feedback worker paused');
      assert.ok(!configPatches.some((p) => p.pairingStatus === 'revoked'), 'suspension never marks pairing revoked');
      assert.ok(uiEvents.some((e) => e.payload.lifecycleState === 'suspended'));
    });

    await step('3. Reactivation recovers publisher + feedback worker automatically; exactly-once delivery', async () => {
      await admin('reactivate');
      const recoverMs = await waitFor('publisher active', () => publisher.lifecycleState === 'active' && !publisher.isRevoked, 12000);
      console.log(`      reactivation detected in ${(recoverMs / 1000).toFixed(1)} s`);
      await waitFor('held events delivered', async () => (await outbox()).undelivered === 0, 30000);
      const st = await state();
      const ingested = new Set(st.event_ids.map(String));
      for (const id of heldCloudEventIds) assert.ok(ingested.has(id), `held event ${id} delivered after reactivation`);
      assert.strictEqual(Number(st.ingested_events), ingestedBeforeSuspend + heldCloudEventIds.length, 'exactly the held cloud events were delivered');
      assert.strictEqual(Number(st.distinct_event_ids), Number(st.ingested_events), 'no duplicates');
      assert.strictEqual(feedbackWorker.isRunning, true, 'feedback worker resumed');
      assert.ok(configPatches.some((p) => p.pairingStatus === 'registered'));
      assert.ok(uiEvents.some((e) => e.payload.recoveredFrom === 'suspended'));
    });

    await step('4. Branch-initiated key rotation: new key committed + verified, old key rejected (401)', async () => {
      const rot = await registration.rotateKeyWithHeadOffice({ reason: 'wave25b_cross_repo' });
      assert.strictEqual(rot.verified, true);
      const newKey = branchVault.getCredentials().apiKey;
      assert.notStrictEqual(newKey, apiKey1);
      const old = await fetch(`${fnBase}/branch-sync-ingest`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-branch-key': apiKey1 }, body: '[]',
      });
      const oldBody = await old.json();
      assert.strictEqual(old.status, 401);
      assert.strictEqual(oldBody.code, 'INVALID_BRANCH_CREDENTIALS');
      currentKey = newKey;
      const since = Date.now();
      await issueTicket();
      await waitFor('delivery with rotated key', async () => (await outbox()).undelivered === 0, 30000);
      await waitFor('heartbeat with rotated key', async () => hitsWithKeySince(await state(), newKey, since).some((h) => h.status === 200), 12000);
    });

    await step('5. Permanent revocation: loops halt, revoked key never sent again, pending events preserved', async () => {
      await admin('revoke');
      const detectMs = await waitFor('publisher permanently revoked', () => publisher.isPermanentlyRevoked, 12000);
      console.log(`      revocation detected in ${(detectMs / 1000).toFixed(1)} s`);
      const detectedAt = Date.now();
      await issueTicket();
      publisher.start(5000); // e.g. an admin "Sync now" or worker restart
      await publisher.checkConnectivity();
      await sleep(12000);
      const st = await state();
      const after = hitsWithKeySince(st, currentKey, detectedAt + 500);
      assert.strictEqual(after.length, 0, `revoked key must not reach Head Office again (saw ${after.length})`);
      const ob = await outbox();
      assert.ok(ob.undelivered >= 1, 'pending event preserved for a future re-activation');
      assert.strictEqual(ob.quarantined, 0);
      assert.strictEqual(branchVault.hasCredentials(), true, 'vault is not silently wiped');
      assert.ok(configPatches.some((p) => p.pairingStatus === 'revoked'), 'pairing marked revoked');
      assert.strictEqual(feedbackWorker.isRunning, false);
      assert.strictEqual(feedbackWorker.resumeAfterReactivation(), false, 'feedback worker never auto-resumes');
      assert.ok(st.revoked_key_hashes.includes(sha256(currentKey)), 'Portal recorded the key as permanently revoked');
      await assert.rejects(registration.rotateKeyWithHeadOffice(), { code: 'INSTALLATION_REVOKED' });
    });

    await step('6. Disconnect after revocation: structured already_revoked, local credentials purged', async () => {
      const res = await registration.disconnectInstallation({ requestOptions: { allowTestLoopback: true } });
      assert.strictEqual(res.remoteRevocationConfirmed, true);
      assert.strictEqual(res.alreadyRevoked, true);
      assert.strictEqual(res.credentialsInvalidated, true);
      assert.strictEqual(branchVault.hasCredentials(), false);
    });
  } finally {
    try { publisher.stop(); } catch (_) {}
    try { feedbackWorker.stop(); } catch (_) {}
    try { gateway.child.kill(); } catch (_) {}
    await pool.end().catch(() => {});
    cluster.stop();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

main()
  .catch(() => {})
  .finally(() => {
    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
