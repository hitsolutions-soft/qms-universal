'use strict';

/**
 * ============================================================================
 * QMS Universal — C-4 Remediation Phase 2: Watermark Bootstrap & Recovery Suite
 * ============================================================================
 *
 * Comprehensive PostgreSQL + HTTP transport verification suite exercising:
 *  1. Existing branches with pruned historical outbox records (pre-054 -> 054 -> 055)
 *  2. Future-clock legacy counter sequences (cloud watermark far ahead of local NOW())
 *  3. Pruned departments and feedback complaints (Migration 054 local floors + idempotency_key bridge)
 *  4. Empty and populated outbox bootstrap (durable `watermarks_reconciled_at` gate)
 *  5. Multiple aggregates and concurrent local PostgreSQL operations (zero deadlocks/collisions)
 *  6. Stale events (HTTP 409) and mixed accepted/stale/poison-pill batches (HTTP 200)
 *  7. Restart during watermark reconciliation (rollback before commit & resume after commit)
 *  8. Network failure & HTTP 503 during bootstrap (fail-closed, never activates v2)
 *  9. Duplicate event IDs and FIFO preservation across resequencing
 * 10. v1 compatibility, v2 protocol activation (including empty heartbeats),
 *     HTTP 403 protocol downgrade (separate from credential revocation),
 *     real DPAPI vault + `requestJsonWithSecurity()`, and Migration 055 rollback/re-apply.
 * ============================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));
const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
const { startIsolatedTestCluster } = require(path.join(ROOT, 'tests', 'helpers', 'isolatedTestPg'));

const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`    ${err.stack || err.message}`);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Faithful contract mirror of QMS Head Office Portal Phase 1 Edge Functions:
 *   - GET  /functions/v1/branch-sync-watermarks
 *   - POST /functions/v1/branch-sync-ingest
 * Implements exact protocol ratchet (v1 -> v2 on empty heartbeat or accepted batch),
 * HTTP 403 SYNC_PROTOCOL_DOWNGRADE_REJECTED (credentials_revoked: false),
 * HTTP 403 INSTALLATION_REVOKED, pre-insert stale-sequence detection (HTTP 200 partial
 * and HTTP 409 STALE_SEQUENCE_CONFLICT), and duplicate event_id idempotency.
 */
function createPhase1PortalMockServer({
  branchId,
  installationId,
  installationCode = 'qms-test-branch',
  apiKey
}) {
  const state = {
    branchId,
    installationId,
    installationCode,
    apiKey,
    status: 'active', // 'active' | 'revoked' | 'suspended'
    minProtocolVersion: 1,
    watermarksEndpointEnabled: true,
    watermarksNextErrorStatus: null,
    watermarksCalls: 0,
    ingestCalls: [],
    ingestStatuses: [],
    heartbeatCalls: [],
    // category -> Map<uuid, bigint>
    watermarks: {
      counters: new Map(),
      departments: new Map(),
      tickets: new Map(),
      questionnaires: new Map(),
      feedback_complaints: new Map()
    },
    ingestedEventIds: new Set(),
    ingestedEvents: [],
    poisonEventIds: new Set()
  };

  function categoryForAggregateType(aggType) {
    switch (String(aggType || '').toLowerCase()) {
      case 'counter': return 'counters';
      case 'department': return 'departments';
      case 'ticket': return 'tickets';
      case 'feedback_questionnaire': return 'questionnaires';
      case 'feedback_complaint':
      case 'feedback_submission':
      case 'feedback': return 'feedback_complaints';
      default: return null;
    }
  }

  function setWatermark(category, aggregateId, seq) {
    const id = String(aggregateId).toLowerCase();
    const val = BigInt(seq);
    const prev = state.watermarks[category].get(id);
    if (prev === undefined || val > prev) {
      state.watermarks[category].set(id, val);
    }
  }

  function getWatermark(aggType, aggregateId) {
    const cat = categoryForAggregateType(aggType);
    if (!cat) return null;
    const val = state.watermarks[cat].get(String(aggregateId).toLowerCase());
    return val === undefined ? null : val;
  }

  function serializeWatermarks() {
    const out = {};
    for (const [cat, map] of Object.entries(state.watermarks)) {
      out[cat] = {};
      for (const [k, v] of map.entries()) {
        out[cat][k] = Number(v);
      }
    }
    return out;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = rawBody ? JSON.parse(rawBody) : null; } catch (_) {}
      const urlObj = new URL(req.url, 'http://127.0.0.1');

      const send = (statusCode, payload) => {
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };

      const key = String(req.headers['x-branch-key'] || '').trim();
      if (!key || key !== state.apiKey) {
        return send(401, {
          success: false,
          code: 'INVALID_BRANCH_CREDENTIALS',
          error: 'Invalid branch installation credentials.'
        });
      }

      if (state.status === 'revoked') {
        return send(403, {
          success: false,
          code: 'INSTALLATION_REVOKED',
          error: 'Branch installation has been revoked.'
        });
      }

      if (state.status === 'suspended') {
        return send(403, {
          success: false,
          code: 'INSTALLATION_SUSPENDED',
          error: 'Branch installation is currently suspended.'
        });
      }

      // 1. GET /functions/v1/branch-sync-watermarks
      if (urlObj.pathname === '/functions/v1/branch-sync-watermarks') {
        state.watermarksCalls++;
        if (!state.watermarksEndpointEnabled) {
          return send(404, { success: false, error: 'Function not found' });
        }
        if (req.method !== 'GET') {
          return send(405, { success: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed. Use GET.' });
        }
        if (state.watermarksNextErrorStatus) {
          const code = state.watermarksNextErrorStatus;
          state.watermarksNextErrorStatus = null;
          return send(code, { success: false, error: `Simulated watermarks HTTP ${code}` });
        }
        return send(200, {
          success: true,
          installation_id: state.installationId,
          branch_id: state.branchId,
          sync_protocol_version: state.minProtocolVersion,
          sync_protocol_upgraded_at: state.minProtocolVersion >= 2 ? new Date().toISOString() : null,
          watermarks: serializeWatermarks(),
          summary: {
            counters_count: state.watermarks.counters.size,
            departments_count: state.watermarks.departments.size,
            tickets_count: state.watermarks.tickets.size,
            questionnaires_count: state.watermarks.questionnaires.size,
            feedback_complaints_count: state.watermarks.feedback_complaints.size
          },
          server_time: new Date().toISOString()
        });
      }

      // 2. POST /functions/v1/branch-sync-ingest
      if (req.method === 'POST' && urlObj.pathname === '/functions/v1/branch-sync-ingest') {
        const rawProto = req.headers['x-sync-protocol-version'];
        const protoVersion = rawProto ? Number(String(rawProto).replace(/^v/i, '')) : 1;
        const events = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : []);

        if (events.length === 0) {
          state.heartbeatCalls.push({ protocolVersion: protoVersion, rawHeader: rawProto || null });
        } else {
          state.ingestCalls.push({
            protocolVersion: protoVersion,
            rawHeader: rawProto || null,
            events: events.map((e) => ({ ...e }))
          });
        }

        // Enforce protocol ratchet strictly (HTTP 403 SYNC_PROTOCOL_DOWNGRADE_REJECTED)
        if (protoVersion < state.minProtocolVersion) {
          return send(403, {
            success: false,
            code: 'SYNC_PROTOCOL_DOWNGRADE_REJECTED',
            error: `Sync protocol v${protoVersion} is rejected because installation ${state.installationCode} has upgraded to protocol v${state.minProtocolVersion}.`,
            installation_id: state.installationId,
            branch_id: state.branchId,
            required_protocol_version: state.minProtocolVersion,
            received_protocol_version: protoVersion,
            retryable: true,
            quarantine: false,
            credentials_revoked: false,
            server_time: new Date().toISOString()
          });
        }

        // Empty heartbeat ratchets protocol version in cloud
        if (events.length === 0) {
          if (protoVersion > state.minProtocolVersion) {
            state.minProtocolVersion = protoVersion;
          }
          return send(200, {
            success: true,
            installation_id: state.installationId,
            branch_id: state.branchId,
            protocol_version: protoVersion,
            min_protocol_version: state.minProtocolVersion,
            accepted_count: 0,
            duplicate_count: 0,
            stale_count: 0,
            accepted_ids: [],
            stale_events: [],
            watermarks_refresh_required: false,
            server_time: new Date().toISOString()
          });
        }

        const acceptedIds = [];
        const rejectedIds = [];
        const staleEvents = [];
        const staleAggregates = new Set();
        const failedAggregates = new Set();
        let acceptedCount = 0;
        let duplicateCount = 0;

        for (let i = 0; i < events.length; i++) {
          const ev = events[i];
          const aggType = String(ev.aggregate_type || '').toLowerCase();
          const aggId = String(ev.aggregate_id || '').toLowerCase();
          const aggKey = `${aggType}:${aggId}`;
          const seq = BigInt(ev.aggregate_sequence || 0);

          // Poison pill check (C-2)
          if (state.poisonEventIds.has(ev.event_id)) {
            failedAggregates.add(aggKey);
            rejectedIds.push({
              event_id: ev.event_id,
              index: i,
              code: 'PROHIBITED_PII_OR_SECRET',
              reason: 'Event contains prohibited PII.',
              permanent: true
            });
            continue;
          }

          if (failedAggregates.has(aggKey)) {
            rejectedIds.push({
              event_id: ev.event_id,
              index: i,
              code: 'AGGREGATE_FIFO_DEFERRED',
              reason: 'Deferred behind earlier rejected event.',
              permanent: false
            });
            continue;
          }

          // Idempotency BEFORE stale check (exact Phase 1 RPC order)
          if (state.ingestedEventIds.has(ev.event_id)) {
            acceptedIds.push(ev.event_id);
            duplicateCount++;
            continue;
          }

          // Protocol v2 safe stale-sequence guard BEFORE inserting into ingested_events
          if (protoVersion >= 2) {
            const currentWm = getWatermark(aggType, aggId);
            if ((currentWm !== null && seq <= currentWm) || staleAggregates.has(aggKey)) {
              staleAggregates.add(aggKey);
              const wmNum = Number(currentWm ?? 0n);
              const isDirectStale = currentWm !== null && seq <= currentWm;
              staleEvents.push({
                event_id: ev.event_id,
                aggregate_type: aggType,
                aggregate_id: ev.aggregate_id,
                event_type: ev.event_type,
                incoming_sequence: Number(seq),
                current_watermark: wmNum,
                required_min_sequence: wmNum + 1,
                code: isDirectStale ? 'STALE_AGGREGATE_SEQUENCE' : 'STALE_AGGREGATE_FIFO_DEFERRED',
                reason: isDirectStale
                  ? `Incoming aggregate_sequence (${seq}) <= cloud watermark (${wmNum}).`
                  : 'Deferred behind earlier stale event for same aggregate.',
                permanent: false,
                retryable: true
              });
              continue;
            }
          }

          // Commit event & advance watermark
          state.ingestedEventIds.add(ev.event_id);
          state.ingestedEvents.push({ ...ev });
          acceptedIds.push(ev.event_id);
          acceptedCount++;

          const cat = categoryForAggregateType(aggType);
          if (cat) {
            setWatermark(cat, aggId, seq);
          }
        }

        // Ratchet protocol version ONLY when at least one event accepted or duplicate
        if (protoVersion > state.minProtocolVersion && (acceptedCount > 0 || duplicateCount > 0)) {
          state.minProtocolVersion = protoVersion;
        }

        if (acceptedCount === 0 && duplicateCount === 0 && staleEvents.length > 0) {
          state.ingestStatuses.push(409);
          return send(409, {
            success: false,
            code: 'STALE_SEQUENCE_CONFLICT',
            error: 'All valid events had stale aggregate_sequence values.',
            installation_id: state.installationId,
            branch_id: state.branchId,
            protocol_version: protoVersion,
            min_protocol_version: state.minProtocolVersion,
            accepted_count: 0,
            duplicate_count: 0,
            stale_count: staleEvents.length,
            rejected_count: rejectedIds.length,
            accepted_ids: [],
            stale_events: staleEvents,
            rejected_ids: rejectedIds,
            watermarks_refresh_required: true,
            retryable: true,
            quarantine: false,
            server_time: new Date().toISOString()
          });
        }

        if (acceptedCount === 0 && duplicateCount === 0 && rejectedIds.length > 0) {
          state.ingestStatuses.push(422);
          return send(422, {
            success: false,
            error: 'Event submission quarantined.',
            installation_id: state.installationId,
            branch_id: state.branchId,
            protocol_version: protoVersion,
            min_protocol_version: state.minProtocolVersion,
            accepted_count: 0,
            duplicate_count: 0,
            stale_count: 0,
            rejected_count: rejectedIds.length,
            accepted_ids: [],
            stale_events: [],
            rejected_ids: rejectedIds,
            watermarks_refresh_required: false,
            server_time: new Date().toISOString()
          });
        }

        state.ingestStatuses.push(200);
        return send(200, {
          success: true,
          installation_id: state.installationId,
          branch_id: state.branchId,
          protocol_version: protoVersion,
          min_protocol_version: state.minProtocolVersion,
          accepted_count: acceptedCount,
          duplicate_count: duplicateCount,
          stale_count: staleEvents.length,
          rejected_count: rejectedIds.length,
          accepted_ids: acceptedIds,
          stale_events: staleEvents,
          rejected_ids: rejectedIds,
          watermarks_refresh_required: staleEvents.length > 0,
          server_time: new Date().toISOString()
        });
      }

      return send(404, { success: false, error: 'Not found' });
    });
  });

  let baseUrl = '';
  return {
    state,
    setWatermark,
    getWatermark,
    async start() {
      const port = await getFreePort();
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${port}`;
      return baseUrl;
    },
    getBaseUrl() { return baseUrl; },
    getIngestEndpoint() { return `${baseUrl}/functions/v1/branch-sync-ingest`; },
    getWatermarksEndpoint() { return `${baseUrl}/functions/v1/branch-sync-watermarks`; },
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

async function resetSyncState(pool) {
  await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
  await pool.query('TRUNCATE sync_aggregate_sequences');
  await pool.query('INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  await pool.query(
    `UPDATE head_office_sync_progress
     SET last_delivered_outbox_id = 0,
         total_delivered_events = 0,
         sync_state = 'idle',
         watermarks_reconciled_at = NULL,
         watermarks_reconciled_branch_id = NULL,
         watermarks_reconciled_installation_id = NULL,
         sync_protocol_version = 1,
         required_protocol_version = NULL,
         updated_at = NOW()
     WHERE id = 1`
  );
}

/**
 * Create a secondary database inside the same isolated cluster and run ONLY
 * migrations 001..053 so we can test genuine pre-054 upgraded branches!
 */
async function createPre054Database(cluster, dbName) {
  execFileSync(
    PSQL_EXE,
    ['-h', '127.0.0.1', '-p', String(cluster.superCfg.port), '-U', 'postgres', '-c', `CREATE DATABASE ${dbName} OWNER ${cluster.appCfg.user};`],
    { stdio: 'pipe', windowsHide: true }
  );

  const superPool = new Pool({ ...cluster.superCfg, database: dbName });
  const pre054Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-pre054-migs-'));
  try {
    const files = fs.readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && f < '054_')
      .sort();
    for (const f of files) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(pre054Dir, f));
    }
    const res = await new Migrator(superPool, pre054Dir).migrate();
    assert.strictEqual(res.errors.length, 0, `Pre-054 migrations failed: ${JSON.stringify(res.errors)}`);
    await superPool.query(`
      GRANT USAGE, CREATE ON SCHEMA public TO ${cluster.appCfg.user};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${cluster.appCfg.user};
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${cluster.appCfg.user};
    `);
  } finally {
    fs.rmSync(pre054Dir, { recursive: true, force: true });
    await superPool.end();
  }
  return new Pool({ ...cluster.superCfg, database: dbName });
}

async function applySingleMigration(pool, filename) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    if (!filename.startsWith('rollback_')) {
      await client.query(
        `INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING`,
        [filename, crypto.createHash('md5').update(sql).digest('hex')]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  console.log('\n============================================================================');
  console.log('  QMS UNIVERSAL — C-4 PHASE 2: WATERMARK BOOTSTRAP & RECOVERY TEST SUITE');
  console.log('============================================================================\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisable = process.env.QMS_DISABLE_CLOUD_SYNC;
  const prevAllowHttp = process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
  process.env.NODE_ENV = 'test';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;
  process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = '1';

  const cluster = await startIsolatedTestCluster({ tmpPrefix: 'qms-c4-phase2-' });
  fs.writeFileSync(path.join(cluster.runtimeDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

  const branchVault = require(path.join(ROOT, 'backend', 'services', 'branchVault'));
  const { HeadOfficeSyncPublisher } = require(path.join(ROOT, 'backend', 'services', 'headOfficeSyncPublisher'));
  branchVault.resetCache();

  const pool = new Pool(cluster.appCfg);
  const superPool = new Pool(cluster.superCfg);

  const branchId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const apiKey = `inst_live_${crypto.randomBytes(24).toString('hex')}`;

  const portal = createPhase1PortalMockServer({ branchId, installationId, apiKey });
  await portal.start();

  // Save real DPAPI credentials into the isolated test vault
  branchVault.saveCredentials({
    installationId,
    branchId,
    apiKey,
    endpoint: portal.getIngestEndpoint(),
    watermarksEndpoint: portal.getWatermarksEndpoint(),
    portalUrl: portal.getBaseUrl(),
    branchCode: 'TEST-BR',
    branchName: 'Test Branch',
    installationCode: 'qms-test-branch',
    installationName: 'Test Server',
    registeredAt: new Date().toISOString()
  }, { allowTestLoopback: true });

  const dpapiCreds = branchVault.getCredentials();
  assert.strictEqual(dpapiCreds.apiKey, apiKey);
  assert.strictEqual(dpapiCreds.watermarksEndpoint, portal.getWatermarksEndpoint());

  const reqOpts = { allowTestLoopback: true };

  function makePub(targetPool = pool) {
    const pub = new HeadOfficeSyncPublisher({ pool: targetPool });
    pub.setPolicyBlocked(false);
    return pub;
  }

  let tagSeq = 0;
  async function createDeptAndCounter(targetPool = pool) {
    tagSeq++;
    const tag = `T${tagSeq}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const { rows: [dept] } = await targetPool.query(
      `INSERT INTO departments (name, code, prefix, estimated_wait_time, active, queue_status)
       VALUES ($1, $2, $3, 10, TRUE, 'active') RETURNING *`,
      [`Dept-${tag}`, `D-${tag}`, `P${tagSeq}`]
    );
    const { rows: [counter] } = await targetPool.query(
      `INSERT INTO counters (counter_number, name, department_id, status, enabled)
       VALUES ($1, $2, $3, 'active', TRUE) RETURNING *`,
      [200 + tagSeq, `Counter-${tag}`, dept.id]
    );
    return { dept, counter };
  }

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Pre-054 upgraded branch with pruned outbox, pruned departments,
    //         pruned feedback complaints (Migration 054 local floors + 055)
    // ------------------------------------------------------------------------
    await runTest('1. Pre-054 upgrade: pruned outbox, pruned departments & pruned feedback complaints get safe local floors & bootstrap', async () => {
      const upgradePool = await createPre054Database(cluster, 'qms_c4_pre054_upgrade');
      try {
        // Seed departments D1 (pruned), D2 (pruned INSERT + pending UPDATE), D3 (unsynced INSERT)
        const { rows: [d1] } = await upgradePool.query(
          `INSERT INTO departments (name, code, prefix, active, queue_status) VALUES ('Cardiology', 'CARD', 'C', TRUE, 'active') RETURNING *`
        );
        const { rows: [d2] } = await upgradePool.query(
          `INSERT INTO departments (name, code, prefix, active, queue_status) VALUES ('Radiology', 'RAD', 'R', TRUE, 'active') RETURNING *`
        );
        const { rows: [d3] } = await upgradePool.query(
          `INSERT INTO departments (name, code, prefix, active, queue_status) VALUES ('NewLab', 'LAB', 'L', TRUE, 'active') RETURNING *`
        );

        // Seed counter C1 (pruned) & ticket T1 (pruned with call_count = 3)
        const { rows: [c1] } = await upgradePool.query(
          `INSERT INTO counters (counter_number, name, department_id, status, enabled) VALUES (1, 'Counter 1', $1, 'active', TRUE) RETURNING *`,
          [d1.id]
        );
        const { rows: [t1] } = await upgradePool.query(
          `INSERT INTO tickets (ticket_number, department_id, status, call_count, assigned_counter_id)
           VALUES ('C001', $1, 'called', 3, $2) RETURNING *`,
          [d1.id, c1.id]
        );

        // Seed feedback questionnaire + version + submissions (FC1 pruned complaint, FC2 pruned INSERT + pending complaint UPDATE, FS3 pruned non-complaint)
        const { rows: [q1] } = await upgradePool.query(
          `INSERT INTO feedback_questionnaires (scope, code, title) VALUES ('branch', 'br-q1', '{"en":"Survey"}'::jsonb) RETURNING *`
        );
        const { rows: [qv1] } = await upgradePool.query(
          `INSERT INTO feedback_questionnaire_versions (questionnaire_id, version_number, status) VALUES ($1, 4, 'published') RETURNING *`,
          [q1.id]
        );
        const branchUuid = crypto.randomUUID();
        const fc1Idemp = crypto.randomUUID();
        const { rows: [fc1] } = await upgradePool.query(
          `INSERT INTO feedback_submissions (branch_uuid, questionnaire_id, questionnaire_version_id, department_id, channel, is_complaint, complaint_status, idempotency_key)
           VALUES ($1, $2, $3, $4, 'dispenser', TRUE, 'open', $5) RETURNING *`,
          [branchUuid, q1.id, qv1.id, d1.id, fc1Idemp]
        );
        const fc2Idemp = crypto.randomUUID();
        const { rows: [fc2] } = await upgradePool.query(
          `INSERT INTO feedback_submissions (branch_uuid, questionnaire_id, questionnaire_version_id, department_id, channel, is_complaint, complaint_status, idempotency_key)
           VALUES ($1, $2, $3, $4, 'dispenser', TRUE, 'reviewed', $5) RETURNING *`,
          [branchUuid, q1.id, qv1.id, d1.id, fc2Idemp]
        );
        const { rows: [fs3] } = await upgradePool.query(
          `INSERT INTO feedback_submissions (branch_uuid, questionnaire_id, questionnaire_version_id, department_id, channel, is_complaint, complaint_status, idempotency_key)
           VALUES ($1, $2, $3, $4, 'dispenser', FALSE, 'none', $5) RETURNING *`,
          [branchUuid, q1.id, qv1.id, d1.id, crypto.randomUUID()]
        );

        // Simulate high historical outbox traffic (up to id=750) then PRUNE delivered rows for D1, D2 INSERT, C1, T1, FC1, FC2 INSERT, FS3
        await upgradePool.query(`SELECT setval(pg_get_serial_sequence('sync_outbox', 'id'), 750, true)`);
        await upgradePool.query(`UPDATE head_office_sync_progress SET last_delivered_outbox_id = 740 WHERE id = 1`);
        await upgradePool.query(`DELETE FROM sync_outbox WHERE entity_id <> $1`, [d3.id]);

        // Add pending UPDATE rows for pruned D2 and pruned complaint FC2 BEFORE Migration 054 runs
        await upgradePool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('departments', $1, 'UPDATE', $2::jsonb)`,
          [d2.id, JSON.stringify({ id: d2.id, name: 'Radiology Updated', code: 'RAD', prefix: 'R', active: true })]
        );
        await upgradePool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('feedback_complaint', $1, 'UPDATE', $2::jsonb)`,
          [fc2.id, JSON.stringify({ submission_id: fc2.id, complaint_status: 'resolved' })]
        );

        const epochBefore054 = Math.floor(Date.now() / 1000) - 5;

        // Apply Migration 054 and Migration 055!
        await applySingleMigration(upgradePool, '054_sync_outbox_aggregate_sequence.sql');
        await applySingleMigration(upgradePool, '055_sync_watermark_reconciliation.sql');

        // Verify Migration 054 local floors for pruned aggregates
        const { rows: seqRows } = await upgradePool.query(`SELECT aggregate_type, aggregate_id, last_sequence FROM sync_aggregate_sequences`);
        const seqMap = new Map(seqRows.map((r) => [`${r.aggregate_type}:${r.aggregate_id}`, BigInt(r.last_sequence)]));

        assert.ok(seqMap.get(`department:${d1.id}`) >= 750n, `Pruned department D1 floor must be >= 750, got ${seqMap.get(`department:${d1.id}`)}`);
        assert.ok(seqMap.get(`department:${d2.id}`) >= 752n, `Pruned department D2 with pending UPDATE must be > 751, got ${seqMap.get(`department:${d2.id}`)}`);
        assert.strictEqual(seqMap.get(`department:${d3.id}`), 1n, `Brand-new unsynced department D3 must start at 1`);
        assert.ok(seqMap.get(`ticket:${t1.id}`) >= 6n, `Pruned ticket T1 (call_count=3) floor must be >= 6`);
        assert.ok(seqMap.get(`counter:${c1.id}`) >= BigInt(epochBefore054), `Pruned counter C1 floor must be >= current epoch`);
        assert.strictEqual(seqMap.get(`feedback_questionnaire:${q1.id}`), 4n, `Pruned questionnaire floor must be >= version 4`);
        assert.ok(seqMap.get(`feedback_submission:${fc1.id}`) >= BigInt(epochBefore054), `Pruned feedback complaint FC1 floor must be >= current epoch`);
        assert.ok(seqMap.get(`feedback_submission:${fc2.id}`) > BigInt(epochBefore054), `Pruned complaint FC2 with pending UPDATE must be > current epoch`);
        assert.strictEqual(seqMap.get(`feedback_submission:${fs3.id}`), 1n, `Pruned non-complaint submission FS3 floor must be 1`);

        // Verify pending UPDATE outbox rows for D2 and FC2 were backfilled strictly above their pruned floors!
        const { rows: d2Outbox } = await upgradePool.query(
          `SELECT aggregate_sequence FROM sync_outbox WHERE entity_id = $1`,
          [d2.id]
        );
        assert.ok(BigInt(d2Outbox[0].aggregate_sequence) > 751n, 'Pending D2 UPDATE must be backfilled above pruned department floor');

        const { rows: fc2Outbox } = await upgradePool.query(
          `SELECT aggregate_sequence FROM sync_outbox WHERE entity_id = $1`,
          [fc2.id]
        );
        assert.ok(BigInt(fc2Outbox[0].aggregate_sequence) > BigInt(epochBefore054), 'Pending FC2 complaint UPDATE must be backfilled above epoch floor');

        // Verify durable watermarks_reconciled_at starts NULL on upgraded installation
        const { rows: [prog] } = await upgradePool.query(`SELECT watermarks_reconciled_at, sync_protocol_version FROM head_office_sync_progress WHERE id = 1`);
        assert.strictEqual(prog.watermarks_reconciled_at, null, 'Upgraded installation must start with watermarks_reconciled_at = NULL');
        assert.strictEqual(Number(prog.sync_protocol_version), 1);

        // Cloud has even higher watermarks (including fc1 keyed by idempotency_key instead of local id!)
        portal.setWatermark('departments', d2.id, 9000n);
        portal.setWatermark('feedback_complaints', fc1Idemp, 1950000000n);
        portal.setWatermark('feedback_complaints', fc2.id, 1960000000n);

        const pub = makePub(upgradePool);
        const syncRes = await pub.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(syncRes.status, 'success');
        assert.strictEqual(syncRes.protocolVersion, 2);
        assert.strictEqual(syncRes.watermarksBootstrapped, true);

        // Verify idempotency_key bridge raised local feedback_submissions.id for FC1!
        const { rows: [fc1SeqAfter] } = await upgradePool.query(
          `SELECT last_sequence FROM sync_aggregate_sequences WHERE aggregate_type = 'feedback_submission' AND aggregate_id = $1`,
          [fc1.id]
        );
        assert.strictEqual(BigInt(fc1SeqAfter.last_sequence), 1950000000n, 'Cloud watermark keyed by idempotency_key must bridge to local feedback_submissions.id');

        // Verify D2 and FC2 were resequenced > cloud watermarks and accepted in cloud under v2!
        assert.ok(portal.getWatermark('department', d2.id) > 9000n);
        assert.ok(portal.getWatermark('feedback_submission', fc2.id) > 1960000000n);

        const { rows: [progAfter] } = await upgradePool.query(`SELECT watermarks_reconciled_at, sync_protocol_version FROM head_office_sync_progress WHERE id = 1`);
        assert.ok(progAfter.watermarks_reconciled_at, 'watermarks_reconciled_at must be durably persisted');
        assert.strictEqual(Number(progAfter.sync_protocol_version), 2);
      } finally {
        await upgradePool.end().catch(() => {});
      }
    });

    // ------------------------------------------------------------------------
    // TEST 2: Future-clock legacy counter sequences
    // ------------------------------------------------------------------------
    await runTest('2. Future-clock legacy counter sequences reconcile atomically and resequence pending counter events', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.watermarks.counters.clear();
      portal.state.ingestedEventIds.clear();
      portal.state.ingestCalls = [];

      const { counter } = await createDeptAndCounter(pool);
      // Clear initial counter INSERT outbox? Keep it pending (seq 1) + add 2 updates (seq 2, 3)
      await pool.query(`UPDATE counters SET status = 'busy' WHERE id = $1`, [counter.id]);
      await pool.query(`UPDATE counters SET status = 'active' WHERE id = $1`, [counter.id]);

      const { rows: beforeRows } = await pool.query(
        `SELECT id, operation_id, aggregate_sequence FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [counter.id]
      );
      assert.strictEqual(beforeRows.length, 3);
      const originalOpIds = beforeRows.map((r) => r.operation_id);

      // Cloud has a future-clock legacy epoch sequence (+10 years into the future!)
      const futureWatermark = BigInt(Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 3600);
      portal.setWatermark('counters', counter.id, futureWatermark);

      const pub = makePub(pool);
      const res = await pub.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(res.status, 'success');
      assert.strictEqual(res.protocolVersion, 2);

      // Verify exact same event IDs delivered in exact FIFO order with sequences > futureWatermark!
      const deliveredCounterEvents = portal.state.ingestCalls
        .flatMap((c) => c.events)
        .filter((e) => e.aggregate_type === 'counter' && e.aggregate_id === counter.id);
      assert.deepStrictEqual(deliveredCounterEvents.map((e) => e.event_id), originalOpIds);
      assert.deepStrictEqual(
        deliveredCounterEvents.map((e) => BigInt(e.aggregate_sequence)),
        [futureWatermark + 1n, futureWatermark + 2n, futureWatermark + 3n]
      );

      // Subsequent local counter mutation must continue strictly above futureWatermark + 3
      await pool.query(`UPDATE counters SET status = 'break' WHERE id = $1`, [counter.id]);
      const { rows: nextOutbox } = await pool.query(
        `SELECT aggregate_sequence FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence DESC LIMIT 1`,
        [counter.id]
      );
      assert.strictEqual(BigInt(nextOutbox[0].aggregate_sequence), futureWatermark + 4n);
    });

    // ------------------------------------------------------------------------
    // TEST 3: Empty and populated outbox bootstrap
    // ------------------------------------------------------------------------
    await runTest('3. Empty outbox bootstrap reconciles watermarks, sets durable marker, and activates v2 for subsequent heartbeats & events', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.heartbeatCalls = [];
      portal.state.ingestCalls = [];
      portal.state.watermarks.tickets.clear();
      portal.state.watermarks.counters.clear();

      const { dept, counter } = await createDeptAndCounter(pool);
      await resetSyncState(superPool); // Now outbox is 100% EMPTY!

      const historicTicketId = crypto.randomUUID();
      portal.setWatermark('tickets', historicTicketId, 42n);
      portal.setWatermark('counters', counter.id, 1888888888n);

      const pub = makePub(pool);

      // Heartbeat BEFORE bootstrap MUST send protocol v1 (NOT v2!)
      const preProbe = await pub.probeConnection(null, reqOpts);
      assert.strictEqual(preProbe.success, true);
      assert.strictEqual(preProbe.protocolVersion, 1);
      assert.strictEqual(portal.state.heartbeatCalls[0].protocolVersion, 1, 'Empty heartbeat before reconciliation must send v1');
      assert.strictEqual(portal.state.minProtocolVersion, 1, 'Cloud ratchet must NOT activate before reconciliation');

      // Empty outbox syncOnce() MUST bootstrap watermarks!
      const bootSync = await pub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(bootSync.status, 'up_to_date');
      assert.strictEqual(bootSync.delivered, 0);
      assert.strictEqual(bootSync.watermarksReconciled, true);
      assert.strictEqual(bootSync.watermarksBootstrapped, true);
      assert.strictEqual(bootSync.protocolVersion, 2);

      // Verify durable marker + reconciled counters in PostgreSQL
      const { rows: [prog] } = await pool.query(`SELECT watermarks_reconciled_at, sync_protocol_version FROM head_office_sync_progress WHERE id = 1`);
      assert.ok(prog.watermarks_reconciled_at);
      assert.strictEqual(Number(prog.sync_protocol_version), 2);

      const { rows: [cSeq] } = await pool.query(
        `SELECT last_sequence FROM sync_aggregate_sequences WHERE aggregate_type = 'counter' AND aggregate_id = $1`,
        [counter.id]
      );
      assert.strictEqual(BigInt(cSeq.last_sequence), 1888888888n);

      // Heartbeat AFTER bootstrap MUST send protocol v2 and activate cloud ratchet!
      const postProbe = await pub.probeConnection(null, reqOpts);
      assert.strictEqual(postProbe.success, true);
      assert.strictEqual(postProbe.protocolVersion, 2);
      assert.strictEqual(portal.state.heartbeatCalls[1].protocolVersion, 2, 'Empty heartbeat after reconciliation must send v2');
      assert.strictEqual(portal.state.minProtocolVersion, 2, 'Cloud ratchet activates on v2 heartbeat after bootstrap');

      // New local mutation on counter now starts at 1888888889 and delivers cleanly under v2
      await pool.query(`UPDATE counters SET status = 'serving' WHERE id = $1`, [counter.id]);
      const drain = await pub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(drain.status, 'success');
      assert.strictEqual(drain.delivered, 1);
      assert.strictEqual(portal.getWatermark('counter', counter.id), 1888888889n);
      void dept;
    });

    // ------------------------------------------------------------------------
    // TEST 4: Multiple aggregates + concurrent local operations during reconciliation
    // ------------------------------------------------------------------------
    await runTest('4. Multiple aggregates & concurrent local transactions reconcile atomically with zero collisions or lost events', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.ingestCalls = [];
      portal.state.ingestedEventIds.clear();
      for (const m of Object.values(portal.state.watermarks)) m.clear();

      const { dept: dept1, counter: counter1 } = await createDeptAndCounter(pool);
      const { dept: dept2, counter: counter2 } = await createDeptAndCounter(pool);

      const { rows: [t1] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept1.id]);
      const { rows: [t2] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept2.id]);
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counter1.id, dept1.id, 'op1']);

      // Set cloud watermarks: t1 stale (cloud=50 > local=2), counter1 stale (cloud=1900000100), dept1 stale (cloud=300),
      // while t2 is NOT stale (cloud=0 < local=1)
      portal.setWatermark('tickets', t1.id, 50n);
      portal.setWatermark('counters', counter1.id, 1900000100n);
      portal.setWatermark('departments', dept1.id, 300n);

      const pub = makePub(pool);

      // Fire watermark reconciliation concurrently with local operational transactions on the SAME aggregates!
      const [recRes] = await Promise.all([
        pub.reconcileWatermarks(dpapiCreds, { requestOptions: reqOpts }),
        pool.query('SELECT * FROM fn_hold_ticket($1, $2)', [counter1.id, 'op1']),
        pool.query(`UPDATE departments SET estimated_wait_time = 25 WHERE id = $1`, [dept1.id]),
        pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counter2.id, dept2.id, 'op2'])
      ]);
      assert.strictEqual(recRes.ok, true);

      // Verify zero unique violations and strictly monotonic sequences above watermarks for EVERY aggregate
      for (const [label, aggId, minWm] of [
        ['t1', t1.id, 50n],
        ['counter1', counter1.id, 1900000100n],
        ['dept1', dept1.id, 300n],
        ['t2', t2.id, 0n]
      ]) {
        const { rows } = await pool.query(
          `SELECT id, aggregate_sequence FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
          [aggId]
        );
        assert.ok(rows.length >= 2, `Expected >=2 outbox rows for ${label}`);
        for (let i = 0; i < rows.length; i++) {
          const seq = BigInt(rows[i].aggregate_sequence);
          assert.ok(seq > minWm, `${label} seq ${seq} must be > watermark ${minWm}`);
          if (i > 0) {
            assert.ok(seq > BigInt(rows[i - 1].aggregate_sequence), `${label} sequences must strictly increase`);
          }
        }
      }

      // Verify t2 (already ahead of cloud) was NOT unnecessarily bumped
      const { rows: t2Rows } = await pool.query(
        `SELECT aggregate_sequence FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [t2.id]
      );
      assert.deepStrictEqual(t2Rows.map((r) => Number(r.aggregate_sequence)), [1, 2]);

      // Drain all events under v2 -> zero stale errors!
      for (let i = 0; i < 10; i++) {
        const r = await pub.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        if (r.status === 'up_to_date') break;
        assert.strictEqual(r.status, 'success');
      }
      const { rows: [remaining] } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id WHERE COALESCE(d.status, 'pending') <> 'delivered'`
      );
      assert.strictEqual(remaining.c, 0);
    });

    // ------------------------------------------------------------------------
    // TEST 5: HTTP 409 Stale Conflict & Mixed Accepted/Stale/Poison-Pill HTTP 200
    // ------------------------------------------------------------------------
    await runTest('5. HTTP 409 stale conflict & mixed accepted/stale/poison-pill batches reconcile and retry same event IDs without dropping or quarantining valid events', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 2;
      portal.state.ingestCalls = [];
      portal.state.ingestStatuses = [];
      portal.state.ingestedEventIds.clear();
      portal.state.poisonEventIds.clear();
      for (const m of Object.values(portal.state.watermarks)) m.clear();

      // Mark already reconciled on v2 so we directly hit HTTP 409 & mixed HTTP 200 stale paths!
      await pool.query(
        `UPDATE head_office_sync_progress
         SET watermarks_reconciled_at = NOW(),
             watermarks_reconciled_branch_id = $1,
             watermarks_reconciled_installation_id = $2,
             sync_protocol_version = 2
         WHERE id = 1`,
        [branchId, installationId]
      );

      // 5A: Pure HTTP 409 (all events in batch stale!)
      const { dept, counter } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      const { rows: [tStale] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counter.id, dept.id, 'op1']);
      // Remove non-ticket outbox rows (dept sequence update & counter update) so batch has ONLY tStale's 2 events -> pure HTTP 409!
      await superPool.query(`DELETE FROM sync_outbox WHERE entity_id <> $1`, [tStale.id]);

      const { rows: staleBefore } = await pool.query(
        `SELECT id, operation_id, aggregate_sequence FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [tStale.id]
      );
      assert.strictEqual(staleBefore.length, 2);
      const staleOpIds = staleBefore.map((r) => r.operation_id);

      // Cloud watermark is 10 -> BOTH seq 1 and seq 2 will trigger HTTP 409 STALE_SEQUENCE_CONFLICT!
      portal.setWatermark('tickets', tStale.id, 10n);

      const pub = makePub(pool);
      const res409 = await pub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(res409.status, 'success', `Expected automatic 409 recovery to succeed, got ${JSON.stringify(res409)}`);
      assert.strictEqual(res409.delivered, 2);
      assert.strictEqual(res409.quarantined, 0);
      assert.strictEqual(res409.staleRetries, 1);

      // Verify Portal returned HTTP 409 on first attempt (seq 1, 2) and HTTP 200 on retry (seq 11, 12) with EXACT SAME event_ids!
      assert.deepStrictEqual(portal.state.ingestStatuses, [409, 200], 'First attempt must hit HTTP 409 and retry must succeed with HTTP 200');
      assert.strictEqual(portal.state.ingestCalls.length, 2);
      assert.deepStrictEqual(portal.state.ingestCalls[0].events.map((e) => e.event_id), staleOpIds);
      assert.deepStrictEqual(portal.state.ingestCalls[0].events.map((e) => e.aggregate_sequence), [1, 2]);
      assert.deepStrictEqual(portal.state.ingestCalls[1].events.map((e) => e.event_id), staleOpIds);
      assert.deepStrictEqual(portal.state.ingestCalls[1].events.map((e) => e.aggregate_sequence), [11, 12]);

      // Verify zero blocked rows and both delivered!
      const { rows: delRows409 } = await pool.query(
        `SELECT outbox_id, status FROM head_office_sync_delivery WHERE outbox_id = ANY($1::bigint[]) ORDER BY outbox_id ASC`,
        [staleBefore.map((r) => r.id)]
      );
      assert.deepStrictEqual(delRows409.map((r) => r.status), ['delivered', 'delivered']);

      // 5B: Mixed HTTP 200 batch: valid accepted + stale valid + permanent C-2 poison pill!
      portal.state.ingestCalls = [];
      portal.state.ingestStatuses = [];
      const { rows: [tOk] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      const { rows: [tMixStale] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      await pool.query(`UPDATE tickets SET status = 'called', call_count = 1 WHERE id = $1`, [tMixStale.id]);
      const { rows: [tPoison] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      // Keep only the 3 ticket aggregates in the batch for exact mixed-batch assertions
      await superPool.query(`DELETE FROM sync_outbox WHERE entity_id = $1`, [dept.id]);

      const { rows: poisonOutbox } = await pool.query(`SELECT id, operation_id FROM sync_outbox WHERE entity_id = $1`, [tPoison.id]);
      const { rows: mixStaleOutbox } = await pool.query(
        `SELECT id, operation_id FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [tMixStale.id]
      );
      portal.state.poisonEventIds.add(poisonOutbox[0].operation_id);
      portal.setWatermark('tickets', tMixStale.id, 25n);

      const mixRes = await pub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(mixRes.status, 'partial_success');
      assert.strictEqual(mixRes.delivered, 3, 'tOk (1) + tMixStale (2) must all deliver');
      assert.strictEqual(mixRes.quarantined, 1, 'ONLY the permanent poison pill may be quarantined');
      assert.strictEqual(mixRes.staleRetries, 1);
      assert.deepStrictEqual(portal.state.ingestStatuses, [200, 200]);

      // Verify tMixStale retried exact same event IDs at sequences 26, 27
      assert.strictEqual(portal.state.ingestCalls.length, 2);
      assert.deepStrictEqual(
        portal.state.ingestCalls[1].events.map((e) => ({ id: e.event_id, seq: e.aggregate_sequence })),
        [
          { id: mixStaleOutbox[0].operation_id, seq: 26 },
          { id: mixStaleOutbox[1].operation_id, seq: 27 }
        ]
      );

      // Verify poison pill is blocked while tOk and tMixStale are delivered
      const { rows: [poisonDel] } = await pool.query(
        `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
        [poisonOutbox[0].id]
      );
      assert.strictEqual(poisonDel.status, 'blocked');
      const { rows: [okDel] } = await pool.query(
        `SELECT d.status FROM sync_outbox o JOIN head_office_sync_delivery d ON d.outbox_id = o.id WHERE o.entity_id = $1`,
        [tOk.id]
      );
      assert.strictEqual(okDel.status, 'delivered');
    });

    // ------------------------------------------------------------------------
    // TEST 6: Restart during watermark reconciliation (rollback & resume)
    // ------------------------------------------------------------------------
    await runTest('6. Restart during watermark reconciliation rolls back cleanly before commit and resumes durably after commit', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.ingestCalls = [];
      portal.state.ingestedEventIds.clear();
      for (const m of Object.values(portal.state.watermarks)) m.clear();

      const { dept } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const { rows: [t1] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      portal.setWatermark('tickets', t1.id, 77n);

      // 6A: Crash/abort inside DB transaction BEFORE COMMIT -> must roll back atomically!
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT public.fn_reconcile_sync_watermarks($1::jsonb, $2::uuid, $3::uuid, TRUE, 2)`,
          [JSON.stringify({ tickets: { [t1.id]: 77 } }), branchId, installationId]
        );
        // Simulate process crash before COMMIT
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }

      // Verify rollback left watermarks_reconciled_at = NULL and outbox sequence = 1
      const { rows: [progRolledBack] } = await pool.query(`SELECT watermarks_reconciled_at, sync_protocol_version FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(progRolledBack.watermarks_reconciled_at, null);
      assert.strictEqual(Number(progRolledBack.sync_protocol_version), 1);
      const { rows: [obRolledBack] } = await pool.query(`SELECT aggregate_sequence FROM sync_outbox WHERE entity_id = $1`, [t1.id]);
      assert.strictEqual(Number(obRolledBack.aggregate_sequence), 1);

      // 6B: Fresh publisher instance after crash bootstraps cleanly and commits
      const pubAfterCrash = makePub(pool);
      const recRes = await pubAfterCrash.reconcileWatermarks(dpapiCreds, { requestOptions: reqOpts });
      assert.strictEqual(recRes.ok, true);
      assert.strictEqual(recRes.eventsResequenced, 1);

      // Simulate SECOND restart AFTER reconciliation committed but BEFORE ingest POST ran!
      const wmCallsBeforeRestart = portal.state.watermarksCalls;
      const pubAfterCommitRestart = makePub(pool);
      const syncRes = await pubAfterCommitRestart.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(syncRes.status, 'success');
      assert.strictEqual(syncRes.protocolVersion, 2);
      assert.strictEqual(syncRes.watermarksBootstrapped, false, 'Must reuse durable watermarks_reconciled_at across restart');
      assert.strictEqual(portal.state.watermarksCalls, wmCallsBeforeRestart, 'Must not repeat bootstrap GET after durable commit');
      assert.strictEqual(portal.getWatermark('ticket', t1.id), 78n);
    });

    // ------------------------------------------------------------------------
    // TEST 7: Network failure & HTTP 503 during bootstrap
    // ------------------------------------------------------------------------
    await runTest('7. Network failure and HTTP 503 during bootstrap keep v1, never set reconciled marker, and preserve pending events', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.ingestCalls = [];
      portal.state.ingestedEventIds.clear();

      const { dept } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const { rows: [t1] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

      // 7A: Simulate real TCP connection refused on a closed ephemeral loopback port
      const closedPort = await getFreePort();
      const unreachableCreds = {
        ...dpapiCreds,
        endpoint: `http://127.0.0.1:${closedPort}/functions/v1/branch-sync-ingest`,
        watermarksEndpoint: `http://127.0.0.1:${closedPort}/functions/v1/branch-sync-watermarks`
      };
      const pubNetFail = makePub(pool);
      const netRes = await pubNetFail.syncOnce(25, unreachableCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(netRes.status, 'network_error');
      assert.strictEqual(netRes.bootstrapFailed, true);
      assert.strictEqual(netRes.watermarksReconciled, false);
      assert.strictEqual(netRes.protocolVersion, 1);
      assert.strictEqual(portal.state.ingestCalls.length, 0, 'Must NOT send ingest events when bootstrap fails');

      // 7B: Simulate HTTP 503 from branch-sync-watermarks
      portal.state.watermarksNextErrorStatus = 503;
      const pub503 = makePub(pool);
      const res503 = await pub503.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
      assert.strictEqual(res503.status, 'error');
      assert.strictEqual(res503.httpStatus, 503);
      assert.strictEqual(res503.bootstrapFailed, true);
      assert.strictEqual(res503.protocolVersion, 1);

      // 7C: Simulate HTTP 401 auth error during bootstrap
      const pub401 = makePub(pool);
      const res401 = await pub401.syncOnce(
        25,
        { ...dpapiCreds, apiKey: 'inst_live_' + 'f'.repeat(40) },
        null,
        { forceRetry: true, requestOptions: reqOpts }
      );
      assert.strictEqual(res401.status, 'auth_error');
      assert.strictEqual(res401.httpStatus, 401);
      assert.strictEqual(res401.bootstrapFailed, true);
      assert.strictEqual(pub401.isAuthError, true);
      assert.strictEqual(portal.state.ingestCalls.length, 0, 'Must NOT send ingest events after 503 or 401 bootstrap failure');

      // Verify durable marker is STILL NULL and pending outbox row is completely untouched (not blocked, not delivered!)
      const { rows: [prog] } = await pool.query(`SELECT watermarks_reconciled_at, sync_protocol_version FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(prog.watermarks_reconciled_at, null);
      assert.strictEqual(Number(prog.sync_protocol_version), 1);

      const { rows: delRows } = await pool.query(
        `SELECT o.id, d.status, d.attempts FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id WHERE o.entity_id = $1`,
        [t1.id]
      );
      assert.strictEqual(delRows.length, 1);
      assert.strictEqual(delRows[0].status, null, 'Pending event must not be quarantined or burned during bootstrap network failure');

      // Recovery once network/503 clears! (fn_generate_ticket emits dept sequence update + ticket insert = 2 events)
      const okRes = await pub503.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
      assert.strictEqual(okRes.status, 'success');
      assert.strictEqual(okRes.protocolVersion, 2);
      assert.strictEqual(okRes.delivered, 2);
    });

    // ------------------------------------------------------------------------
    // TEST 8: Duplicate event IDs and FIFO preservation across resequencing
    // ------------------------------------------------------------------------
    await runTest('8. Duplicate event IDs acknowledge idempotently while stale followers preserve exact event IDs & FIFO order', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 2;
      portal.state.ingestCalls = [];
      portal.state.ingestedEventIds.clear();
      for (const m of Object.values(portal.state.watermarks)) m.clear();

      await pool.query(
        `UPDATE head_office_sync_progress
         SET watermarks_reconciled_at = NOW(),
             watermarks_reconciled_branch_id = $1,
             watermarks_reconciled_installation_id = $2,
             sync_protocol_version = 2
         WHERE id = 1`,
        [branchId, installationId]
      );

      const { dept, counter } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      const { rows: [t1] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counter.id, dept.id, 'op1']);
      await pool.query('SELECT * FROM fn_hold_ticket($1, $2)', [counter.id, 'op1']);
      await pool.query('SELECT * FROM fn_resume_ticket($1, $2)', [t1.id, 'op1']);
      await superPool.query(`DELETE FROM sync_outbox WHERE entity_id <> $1`, [t1.id]);

      const { rows: tRows } = await pool.query(
        `SELECT id, operation_id, aggregate_sequence FROM sync_outbox WHERE entity_id = $1 ORDER BY aggregate_sequence ASC`,
        [t1.id]
      );
      assert.strictEqual(tRows.length, 4);

      // Simulate: event #1 was ALREADY committed in cloud (duplicate replay!), while cloud watermark is 100
      // so events #2, #3, #4 (seq 2, 3, 4) are stale and must resequence to 101, 102, 103 in exact FIFO order!
      portal.state.ingestedEventIds.add(tRows[0].operation_id);
      portal.setWatermark('tickets', t1.id, 100n);

      const pub = makePub(pool);
      const res = await pub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(res.status, 'success');
      assert.strictEqual(res.delivered, 4);
      assert.strictEqual(res.duplicateCount, 1);
      assert.strictEqual(res.staleRetries, 1);

      // Verify exact FIFO event_type & event_id order on retry!
      assert.strictEqual(portal.state.ingestCalls.length, 2);
      const retryEvents = portal.state.ingestCalls[1].events;
      assert.deepStrictEqual(
        retryEvents.map((e) => ({ id: e.event_id, type: e.event_type, seq: e.aggregate_sequence })),
        [
          { id: tRows[1].operation_id, type: 'ticket.called', seq: 101 },
          { id: tRows[2].operation_id, type: 'ticket.held', seq: 102 },
          { id: tRows[3].operation_id, type: 'ticket.resumed', seq: 103 }
        ]
      );

      // Verify total_delivered_events counted each logical outbox row strictly once
      const { rows: [prog] } = await pool.query(`SELECT total_delivered_events FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(Number(prog.total_delivered_events), 4);
    });

    // ------------------------------------------------------------------------
    // TEST 9: Genuine pre-054 v1 compatibility AND post-054/055 fail-closed
    //         blocking on HTTP 404/405/501 (never resetting v2 to v1)
    // ------------------------------------------------------------------------
    await runTest('9. Genuine pre-054 DB retains v1 compatibility while post-054/055 blocks operational publishing on HTTP 404/405/501 without resetting v2', async () => {
      // 9A: Genuine pre-054 database (001..053 only) against legacy Portal (404 watermarks, v1)
      const pre054Pool = await createPre054Database(cluster, 'qms_c4_pre054_v1_compat');
      try {
        portal.state.minProtocolVersion = 1;
        portal.state.watermarksEndpointEnabled = false;
        portal.state.watermarksCalls = 0;
        portal.state.ingestCalls = [];
        portal.state.heartbeatCalls = [];
        portal.state.ingestedEventIds.clear();

        const { dept } = await createDeptAndCounter(pre054Pool);
        await pre054Pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

        const prePub = makePub(pre054Pool);
        const schemaInfo = await prePub._inspectSyncSchema();
        assert.strictEqual(schemaInfo.schemaState, 'pre_054', '001..053 DB must classify strictly as pre_054');
        assert.strictEqual(schemaInfo.hasAggregateSequence, false);

        // Heartbeat over v1 succeeds without calling branch-sync-watermarks
        const hbOk = await prePub.checkConnectivity();
        assert.strictEqual(hbOk, true, 'Pre-054 checkConnectivity must succeed against legacy Portal');
        assert.strictEqual(portal.state.heartbeatCalls[0].protocolVersion, 1);

        // Conditional SQL ordering in pending retrieval, retry scheduling, and historical dept reconciliation
        const pendingPre = await prePub.getPendingOutboxForHeadOffice(25);
        assert.ok(pendingPre.length >= 2, 'Pre-054 getPendingOutboxForHeadOffice must succeed using o.id ordering');
        const retryDelayPre = await prePub._getEarliestRetryDelayMs();
        assert.ok(Number.isFinite(retryDelayPre) && retryDelayPre > 0);
        const deptRecPre = await prePub.reconcileHistoricalDepartments(dpapiCreds);
        assert.strictEqual(deptRecPre.status, 'ok', 'Pre-054 reconcileHistoricalDepartments must succeed using o.id ordering');

        // Operational sync succeeds over v1 with ZERO watermarks endpoint calls
        const preSync = await prePub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(preSync.status, 'success', `Expected pre-054 v1 sync success, got ${JSON.stringify(preSync)}`);
        assert.strictEqual(preSync.protocolVersion, 1);
        assert.ok(preSync.delivered >= 2);
        assert.strictEqual(portal.state.watermarksCalls, 0, 'Pre-054 must NOT require branch-sync-watermarks');
        assert.strictEqual(portal.state.ingestCalls[0].protocolVersion, 1);
      } finally {
        await pre054Pool.end();
      }

      // 9B: Post-054+055 unreconciled DB vs HTTP 404, 405, and 501 from branch-sync-watermarks
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.watermarksCalls = 0;
      portal.state.ingestCalls = [];
      portal.state.heartbeatCalls = [];
      portal.state.ingestedEventIds.clear();

      const { dept } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const { rows: [tBlocked] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

      for (const httpStatus of [404, 405, 501]) {
        portal.state.watermarksEndpointEnabled = httpStatus !== 404;
        portal.state.watermarksNextErrorStatus = httpStatus === 404 ? null : httpStatus;
        const pub = makePub(pool);
        const res = await pub.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
        assert.strictEqual(res.status, 'watermarks_endpoint_unavailable', `HTTP ${httpStatus} must fail closed as watermarks_endpoint_unavailable`);
        assert.strictEqual(res.httpStatus, httpStatus);
        assert.strictEqual(res.retryable, true, `HTTP ${httpStatus} must schedule retry`);
        assert.strictEqual(res.bootstrapFailed, true);
        assert.strictEqual(res.watermarksReconciled, false);
        assert.ok(res.backoffDelayMs > 0 && res.nextRetryAttemptAt, `HTTP ${httpStatus} must schedule backoff retry`);
      }

      assert.strictEqual(portal.state.ingestCalls.length, 0, 'Post-054 DB MUST publish ZERO operational events over v1 on 404/405/501');

      // Local operations continue freely and pending events remain safely preserved (zero blocked/delivered)
      const { rows: [tLocal] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      assert.ok(tLocal && tLocal.id, 'Local ticket operations must continue unaffected');
      const { rows: preservedRows } = await pool.query(
        `SELECT o.id, d.status FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id WHERE o.entity_id IN ($1, $2)`,
        [tBlocked.id, tLocal.id]
      );
      assert.strictEqual(preservedRows.length, 2);
      assert.ok(preservedRows.every((r) => r.status === null), 'All pending events must remain untouched');

      const { rows: [progBlocked] } = await pool.query(`SELECT watermarks_reconciled_at, sync_protocol_version FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(progBlocked.watermarks_reconciled_at, null);
      assert.strictEqual(Number(progBlocked.sync_protocol_version), 1);

      // Once Portal exposes branch-sync-watermarks, bootstrap succeeds and publishes ALL pending events over v2!
      portal.state.watermarksEndpointEnabled = true;
      portal.state.watermarksNextErrorStatus = null;
      const pubRecovered = makePub(pool);
      const v2Res = await pubRecovered.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
      assert.strictEqual(v2Res.status, 'success');
      assert.strictEqual(v2Res.protocolVersion, 2);
      assert.strictEqual(v2Res.watermarksBootstrapped, true);
      assert.strictEqual(portal.state.ingestCalls.length, 1);
      assert.strictEqual(portal.state.ingestCalls[0].protocolVersion, 2);
      assert.strictEqual(portal.state.minProtocolVersion, 2, 'Cloud protocol ratchet activated after v2 publish');

      // 9C: Already-reconciled v2 branch encountering transient 404/405/501 during HTTP 409 recovery
      //     MUST NEVER reset _activeProtocolVersion back to 1
      const { rows: [tStale] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      portal.setWatermark('departments', dept.id, 999999n);
      portal.setWatermark('tickets', tStale.id, 999999n); // Force pure HTTP 409 stale conflict on next v2 publish
      portal.state.watermarksEndpointEnabled = false; // Simulate transient 404 on watermarks during 409 recovery
      const stale404Res = await pubRecovered.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
      assert.strictEqual(stale404Res.httpStatus, 409);
      assert.strictEqual(stale404Res.status, 'watermarks_endpoint_unavailable');
      assert.strictEqual(pubRecovered.activeProtocolVersion, 2, 'Already-reconciled v2 installation must NEVER be reset to v1 on 404/405/501');
      assert.strictEqual(stale404Res.protocolVersion, 2);
      portal.state.watermarksEndpointEnabled = true;
    });

    // ------------------------------------------------------------------------
    // TEST 10: HTTP 403 Protocol Downgrade handled separately from Revocation
    //          + Migration 055 upgrade_required guard & clean rollback/re-apply
    // ------------------------------------------------------------------------
    await runTest('10. HTTP 403 protocol downgrade preserves pending events, Migration 055 preserves higher required version, and rollback/re-apply is safe', async () => {
      await resetSyncState(superPool);
      portal.state.watermarksEndpointEnabled = true;
      portal.state.status = 'active';
      portal.state.ingestCalls = [];

      // Simulate cloud requiring future protocol v3 while branch is reconciled on v2
      portal.state.minProtocolVersion = 3;
      await pool.query(
        `UPDATE head_office_sync_progress
         SET watermarks_reconciled_at = NOW(),
             watermarks_reconciled_branch_id = $1,
             watermarks_reconciled_installation_id = $2,
             sync_protocol_version = 2
         WHERE id = 1`,
        [branchId, installationId]
      );

      const { dept } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const { rows: [tPending] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

      const pub = makePub(pool);
      let upgradeEventPayload = null;
      let revocationFired = false;
      pub.on('protocolUpgradeRequired', (ev) => { upgradeEventPayload = ev; });
      pub.on('revocation', () => { revocationFired = true; });

      // 10A: syncOnce receives HTTP 403 SYNC_PROTOCOL_DOWNGRADE_REJECTED
      const dgRes = await pub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(dgRes.status, 'upgrade_required');
      assert.strictEqual(dgRes.code, 'SYNC_PROTOCOL_DOWNGRADE_REJECTED');
      assert.strictEqual(dgRes.httpStatus, 403);
      assert.strictEqual(dgRes.upgradeRequired, true);
      assert.strictEqual(dgRes.requiredProtocolVersion, 3);
      assert.strictEqual(dgRes.credentialsRevoked, false);
      assert.strictEqual(pub.isRevoked, false, 'Protocol downgrade must NEVER mark credentials revoked');
      assert.strictEqual(pub.isSuspended, false);
      assert.strictEqual(pub.isAuthError, false);
      assert.strictEqual(pub.isProtocolUpgradeRequired, true);
      assert.strictEqual(pub.requiredProtocolVersion, 3);
      assert.strictEqual(revocationFired, false);
      assert.ok(upgradeEventPayload && upgradeEventPayload.requiredProtocolVersion === 3);

      // Verify persisted sync_state = 'upgrade_required' & pending event completely preserved (not blocked, not burned!)
      const { rows: [progDg] } = await pool.query(`SELECT sync_state, required_protocol_version FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(progDg.sync_state, 'upgrade_required');
      assert.strictEqual(Number(progDg.required_protocol_version), 3);

      // 10A-ii: Calling fn_reconcile_sync_watermarks (v2) while required_protocol_version = 3 MUST NOT clear upgrade_required!
      await pool.query(
        `SELECT public.fn_reconcile_sync_watermarks('{}'::jsonb, $1::uuid, $2::uuid, TRUE, 2)`,
        [branchId, installationId]
      );
      const { rows: [progAfterWmV2] } = await pool.query(`SELECT sync_state, required_protocol_version FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(progAfterWmV2.sync_state, 'upgrade_required', 'Migration 055 must NOT clear upgrade_required when required_protocol_version > 2');
      assert.strictEqual(Number(progAfterWmV2.required_protocol_version), 3);

      // Same invariant through publisher.reconcileWatermarks(): must preserve isProtocolUpgradeRequired for v3!
      await pub.reconcileWatermarks(dpapiCreds, { force: true, requestOptions: reqOpts });
      assert.strictEqual(pub.isProtocolUpgradeRequired, true, 'Publisher must NOT clear upgrade_required when required_protocol_version = 3');
      assert.strictEqual(pub.requiredProtocolVersion, 3);

      const { rows: pendingRows } = await pool.query(
        `SELECT o.id, d.status, d.attempts FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id WHERE o.entity_id = $1`,
        [tPending.id]
      );
      assert.strictEqual(pendingRows.length, 1);
      assert.strictEqual(pendingRows[0].status, null, 'Pending event must be untouched (zero quarantine, zero burned attempts)');

      // 10B: probeConnection also cleanly distinguishes upgrade_required from revocation
      const dgProbe = await pub.probeConnection(null, reqOpts);
      assert.strictEqual(dgProbe.success, false);
      assert.strictEqual(dgProbe.upgradeRequired, true);
      assert.strictEqual(dgProbe.requiredProtocolVersion, 3);
      assert.strictEqual(dgProbe.isRevoked, false);
      assert.strictEqual(dgProbe.credentialsRevoked, false);

      // 10C: Diagnostics report clear upgrade_required state even on a fresh restarted publisher
      const restartedPub = makePub(pool);
      const diag = await restartedPub.getDiagnostics();
      assert.strictEqual(diag.isProtocolUpgradeRequired, true);
      assert.strictEqual(diag.requiredProtocolVersion, 3);
      assert.strictEqual(diag.isRevoked, false);
      assert.strictEqual(diag.outboxStats.syncState, 'upgrade_required');
      assert.strictEqual(diag.outboxStats.pendingCount, 2, 'Both dept update and ticket insert must remain pending');

      // 10D: Contrast with real HTTP 403 INSTALLATION_REVOKED -> sets isRevoked = true
      portal.state.status = 'revoked';
      const revPub = makePub(pool);
      const revRes = await revPub.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
      assert.strictEqual(revRes.status, 'revoked');
      assert.strictEqual(revPub.isRevoked, true);
      portal.state.status = 'active';
      portal.state.minProtocolVersion = 2;

      // 10E: Migration 055 post-v2 rollback protection + authorized rollback & re-apply safety
      await assert.rejects(
        () => applySingleMigration(superPool, 'rollback_055_sync_watermark_reconciliation.sql'),
        /ROLLBACK_055_BLOCKED_V2_ACTIVE/,
        'Rollback of Migration 055 must be refused by default after v2 activation / watermark reconciliation'
      );
      {
        const rbSql = fs.readFileSync(path.join(MIGRATIONS_DIR, 'rollback_055_sync_watermark_reconciliation.sql'), 'utf8');
        const rbClient = await superPool.connect();
        try {
          await rbClient.query('BEGIN');
          await rbClient.query(`SET LOCAL qms.allow_unsafe_post_sync_rollback = 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK'`);
          await rbClient.query(rbSql);
          await rbClient.query('COMMIT');
        } catch (err) {
          try { await rbClient.query('ROLLBACK'); } catch (_) {}
          throw err;
        } finally {
          rbClient.release();
        }
      }
      const { rows: [colAfterRb] } = await superPool.query(
        `SELECT COUNT(*)::int AS c FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'head_office_sync_progress' AND column_name = 'watermarks_reconciled_at'`
      );
      assert.strictEqual(colAfterRb.c, 0);
      await applySingleMigration(superPool, '055_sync_watermark_reconciliation.sql');
      const { rows: [colAfterRe] } = await superPool.query(
        `SELECT COUNT(*)::int AS c FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'head_office_sync_progress' AND column_name = 'watermarks_reconciled_at'`
      );
      assert.strictEqual(colAfterRe.c, 1);
      const { rows: [preservedOutbox] } = await superPool.query(`SELECT COUNT(*)::int AS c FROM sync_outbox WHERE entity_id = $1`, [tPending.id]);
      assert.strictEqual(preservedOutbox.c, 1, 'Rollback and re-apply of Migration 055 must preserve all outbox rows');
    });

    // ------------------------------------------------------------------------
    // TEST 11: Partial/inconsistent schemas (post_054_incomplete), unknown
    //          schema, and transient DB errors MUST fail closed (zero v1 publish)
    // ------------------------------------------------------------------------
    await runTest('11. Partial Migration 054/055 schemas (post_054_incomplete), unknown schema, and transient DB errors fail closed', async () => {
      // 11A: Migration 054 applied WITHOUT Migration 055 (e.g. partial upgrade or rollback_055)
      const partialPool = await createPre054Database(cluster, 'qms_c4_partial_054_only');
      try {
        await applySingleMigration(partialPool, '054_sync_outbox_aggregate_sequence.sql');
        const { dept } = await createDeptAndCounter(partialPool);
        await partialPool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

        portal.state.minProtocolVersion = 1;
        portal.state.watermarksEndpointEnabled = true;
        portal.state.watermarksCalls = 0;
        portal.state.ingestCalls = [];

        const partialPub = makePub(partialPool);
        const schema054Only = await partialPub._inspectSyncSchema();
        assert.strictEqual(schema054Only.schemaState, 'post_054_incomplete', '054 without 055 must classify as post_054_incomplete');

        const sync054Only = await partialPub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(sync054Only.status, 'schema_incomplete');
        assert.strictEqual(sync054Only.schemaState, 'post_054_incomplete');
        assert.strictEqual(sync054Only.bootstrapFailed, true);
        assert.strictEqual(sync054Only.retryable, true);
        assert.strictEqual(portal.state.ingestCalls.length, 0, '054 without 055 MUST publish ZERO events');
        assert.strictEqual(portal.state.watermarksCalls, 0);

        const hb054Only = await partialPub.checkConnectivity();
        assert.strictEqual(hb054Only, false, 'checkConnectivity must fail closed on post_054_incomplete');

        // 11B: Reverse partial schema: apply 055 then drop Migration 054 trigger (inconsistent objects)
        await applySingleMigration(partialPool, '055_sync_watermark_reconciliation.sql');
        await partialPool.query('DROP TRIGGER trg_sync_outbox_assign_aggregate_sequence ON public.sync_outbox');
        const schemaMissingTrg = await partialPub._inspectSyncSchema();
        assert.strictEqual(schemaMissingTrg.schemaState, 'post_054_incomplete', 'Missing 054 trigger must classify as post_054_incomplete');

        const syncMissingTrg = await partialPub.syncOnce(25, dpapiCreds, null, { forceRetry: true, requestOptions: reqOpts });
        assert.strictEqual(syncMissingTrg.status, 'schema_incomplete');
        assert.strictEqual(portal.state.ingestCalls.length, 0, 'Inconsistent 054/055 objects MUST publish ZERO events');

        // All pending events remain safely preserved
        const { rows: [counts] } = await partialPool.query(
          `SELECT COUNT(*)::int AS total, COUNT(d.outbox_id) FILTER (WHERE d.status IN ('delivered', 'blocked', 'failed'))::int AS mutated
           FROM sync_outbox o LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id`
        );
        assert.ok(counts.total >= 2);
        assert.strictEqual(counts.mutated, 0, 'All pending events must remain untouched during schema_incomplete');
      } finally {
        await partialPool.end();
      }

      // 11C: Transient DB error during schema inspection OR reading watermarks_reconciled_at MUST fail closed
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 1;
      portal.state.watermarksEndpointEnabled = true;
      portal.state.watermarksCalls = 0;
      portal.state.ingestCalls = [];

      const { dept } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

      // Error on catalog inspection query
      const failCatalogPool = {
        query: async (sql, params) => {
          if (String(sql).includes('has_outbox_agg_seq')) {
            throw new Error('simulated transient PG connection reset on catalog query');
          }
          return pool.query(sql, params);
        }
      };
      const pubFailCatalog = makePub(failCatalogPool);
      const resFailCatalog = await pubFailCatalog.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(resFailCatalog.status, 'error');
      assert.strictEqual(resFailCatalog.classification, 'watermark_state_db_error');
      assert.strictEqual(resFailCatalog.schemaState, 'error');
      assert.strictEqual(resFailCatalog.retryable, true);
      assert.strictEqual(portal.state.ingestCalls.length, 0, 'Transient PG error on catalog query must NEVER fall back to v1');

      // Error on reading head_office_sync_progress.watermarks_reconciled_at
      const failProgressPool = {
        query: async (sql, params) => {
          if (String(sql).includes('watermarks_reconciled_at')) {
            throw new Error('simulated transient PG lock timeout on head_office_sync_progress');
          }
          return pool.query(sql, params);
        }
      };
      const pubFailProgress = makePub(failProgressPool);
      const resFailProgress = await pubFailProgress.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(resFailProgress.status, 'error');
      assert.strictEqual(resFailProgress.classification, 'watermark_state_db_error');
      assert.strictEqual(resFailProgress.schemaState, 'error');
      assert.strictEqual(portal.state.ingestCalls.length, 0, 'Transient PG error reading watermarks_reconciled_at must NEVER fall back to v1');

      // Unknown schema (missing sync_outbox table)
      const unknownSchemaPool = {
        query: async () => ({ rows: [{ has_sync_outbox: false }] })
      };
      const pubUnknown = makePub(unknownSchemaPool);
      const resUnknown = await pubUnknown.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(resUnknown.status, 'schema_incomplete');
      assert.strictEqual(resUnknown.schemaState, 'unknown');
      assert.strictEqual(portal.state.ingestCalls.length, 0);
    });

    // ------------------------------------------------------------------------
    // TEST 12: Exact non-null branch/install ID matching, authoritative DB
    //          reads, and automatic recovery after database restoration
    // ------------------------------------------------------------------------
    await runTest('12. Exact non-null branch/install matching & automatic background recovery after database restoration against v2-ratcheted Portal', async () => {
      await resetSyncState(superPool);
      portal.state.minProtocolVersion = 2; // Cloud has ALREADY ratcheted to v2
      portal.state.watermarksEndpointEnabled = true;
      portal.state.watermarksNextErrorStatus = null;
      portal.state.status = 'active';
      portal.state.watermarksCalls = 0;
      portal.state.ingestCalls = [];
      portal.state.heartbeatCalls = [];
      portal.state.ingestedEventIds.clear();
      for (const m of Object.values(portal.state.watermarks)) m.clear();

      const { dept } = await createDeptAndCounter(pool);
      await superPool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      // 12A: NULL branch_id or NULL installation_id or mismatched IDs MUST NOT pass as reconciled
      await pool.query(
        `UPDATE head_office_sync_progress
         SET watermarks_reconciled_at = NOW(),
             watermarks_reconciled_branch_id = NULL,
             watermarks_reconciled_installation_id = NULL,
             sync_protocol_version = 2
         WHERE id = 1`
      );
      const checkPub = makePub(pool);
      const nullBindingState = await checkPub._getWatermarkReconciliationState(dpapiCreds);
      assert.strictEqual(nullBindingState.schemaState, 'post_055');
      assert.strictEqual(nullBindingState.reconciled, false, 'NULL branch/installation IDs MUST NOT pass reconciliation check');

      await pool.query(
        `UPDATE head_office_sync_progress
         SET watermarks_reconciled_at = NOW(),
             watermarks_reconciled_branch_id = $1,
             watermarks_reconciled_installation_id = $2,
             sync_protocol_version = 2
         WHERE id = 1`,
        [crypto.randomUUID(), installationId]
      );
      const mismatchState = await checkPub._getWatermarkReconciliationState(dpapiCreds);
      assert.strictEqual(mismatchState.reconciled, false, 'Mismatched branch_id MUST NOT pass reconciliation check');

      // 12B: Restored database (watermarks_reconciled_at = NULL, local sequences behind cloud)
      //      against a cloud-ratcheted v2 Portal: checkConnectivity() automatically recovers!
      await resetSyncState(superPool);
      portal.setWatermark('departments', dept.id, 500n);
      const { rows: [tRestored] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
      portal.setWatermark('tickets', tRestored.id, 750n);

      const restorePub = makePub(pool);
      let restoreRevoked = false;
      restorePub.on('revocation', () => { restoreRevoked = true; });

      // checkConnectivity() sends v1 heartbeat -> 403 SYNC_PROTOCOL_DOWNGRADE_REJECTED (required v2)
      // -> automatically calls reconcileWatermarks() -> retries v2 heartbeat -> returns true!
      const connOk = await restorePub.checkConnectivity();
      assert.strictEqual(connOk, true, 'checkConnectivity must automatically reconcile watermarks and recover on v2-ratcheted Portal');
      assert.strictEqual(restorePub.isOnline, true);
      assert.strictEqual(restorePub.isRevoked, false, 'Post-restore recovery must NEVER confuse upgrade with revocation');
      assert.strictEqual(restorePub.isProtocolUpgradeRequired, false);
      assert.strictEqual(restoreRevoked, false);
      assert.strictEqual(portal.state.watermarksCalls, 1);
      assert.deepStrictEqual(portal.state.heartbeatCalls.map((h) => h.protocolVersion), [1, 2]);

      // Subsequent syncOnce delivers resequenced events over v2!
      const postRestoreSync = await restorePub.syncOnce(25, dpapiCreds, null, { requestOptions: reqOpts });
      assert.strictEqual(postRestoreSync.status, 'success');
      assert.strictEqual(postRestoreSync.protocolVersion, 2);
      assert.strictEqual(postRestoreSync.delivered, 2);
      const deliveredTicket = portal.state.ingestCalls[0].events.find((e) => e.aggregate_type === 'ticket');
      assert.strictEqual(deliveredTicket.aggregate_sequence, 751, 'Restored ticket must be resequenced strictly above cloud watermark 750');

      // 12C: In-place DB restore (watermarks_reconciled_at cleared while publisher stays alive in memory)
      //      + transient 503 during initial checkConnectivity() -> background scheduler (start())
      //      automatically recovers after HTTP 403 downgrade without human intervention!
      await pool.query(
        `UPDATE head_office_sync_progress
         SET watermarks_reconciled_at = NULL,
             watermarks_reconciled_branch_id = NULL,
             watermarks_reconciled_installation_id = NULL,
             sync_protocol_version = 1
         WHERE id = 1`
      );
      await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);

      // Verify authoritative DB read on live instance (does NOT trust stale in-memory _watermarksReconciledAt)
      portal.state.watermarksNextErrorStatus = 503; // First reconcile attempt during checkConnectivity fails transiently
      portal.state.heartbeatCalls = [];
      portal.state.ingestCalls = [];

      const origStartOnlineCheck = await restorePub.checkConnectivity();
      assert.strictEqual(origStartOnlineCheck, false, 'When watermarks fails with 503 after 403 downgrade, connectivity stays false');
      assert.strictEqual(restorePub.isProtocolUpgradeRequired, true);
      assert.strictEqual(restorePub.requiredProtocolVersion, 2);
      assert.strictEqual(restorePub.isRevoked, false, 'Must NEVER confuse protocol upgrade with credential revocation');
      assert.strictEqual(portal.state.heartbeatCalls[0].protocolVersion, 1, 'Authoritative DB read must not reuse stale cached reconciled state');

      // Expire backoff window and let background scheduler (`start()`) run automatically!
      restorePub._nextRetryAttemptAt = null;
      restorePub._backoffDelayMs = 0;
      portal.state.watermarksNextErrorStatus = null; // Endpoint healthy again
      restorePub.reconcileHistoricalDepartments = async () => ({ status: 'ok', requeued: 0, enqueued: 0 });
      restorePub.start(100, { skipInitialSync: true });
      try {
        const deadline = Date.now() + 5000;
        while (portal.state.ingestCalls.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.strictEqual(portal.state.ingestCalls.length, 1, 'Background scheduler must automatically reconcile watermarks and publish over v2 after HTTP 403 downgrade');
        assert.strictEqual(portal.state.ingestCalls[0].protocolVersion, 2);
        assert.strictEqual(restorePub.isOnline, true);
        assert.strictEqual(restorePub.isProtocolUpgradeRequired, false);
        assert.strictEqual(restorePub.isRevoked, false);
        assert.strictEqual(restoreRevoked, false);
      } finally {
        await restorePub.shutdown({ drainTimeoutMs: 1000 });
      }
    });

    // ------------------------------------------------------------------------
    // TEST 13: restorePreResetBackup on post-055 DB with cloud-ratcheted v2
    //          installation recovers automatically without losing or duplicating events
    // ------------------------------------------------------------------------
    await runTest('13. restorePreResetBackup on post-055 DB against cloud-ratcheted v2 recovers automatically with zero lost or duplicated events', async () => {
      const { createAndVerifyPreResetBackup, restorePreResetBackup } = require(path.join(ROOT, 'backend', 'utils', 'backupHelper'));
      const backupTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-c4-restore-backup-'));
      const prevTestBackupDir = process.env.TEST_BACKUP_DIR;
      process.env.TEST_BACKUP_DIR = backupTmpDir;

      try {
        await resetSyncState(superPool);
        portal.state.minProtocolVersion = 2; // Cloud already ratcheted to v2
        portal.state.watermarksEndpointEnabled = true;
        portal.state.watermarksNextErrorStatus = null;
        portal.state.status = 'active';
        portal.state.watermarksCalls = 0;
        portal.state.ingestCalls = [];
        portal.state.heartbeatCalls = [];
        portal.state.ingestedEventIds.clear();
        for (const m of Object.values(portal.state.watermarks)) m.clear();

        const { dept, counter } = await createDeptAndCounter(pool);
        const { rows: [t1] } = await pool.query('SELECT * FROM fn_generate_ticket($1)', [dept.id]);
        await pool.query('SELECT * FROM fn_call_next_ticket($1, $2, $3)', [counter.id, dept.id, 'op1']);

        // Bootstrap & sync initial operational state to cloud over v2
        const initPub = makePub(pool);
        const initRes = await initPub.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(initRes.status, 'success');
        assert.strictEqual(initRes.protocolVersion, 2);

        // Take a verified pre-reset backup via backupHelper.createAndVerifyPreResetBackup
        const backupMeta = await createAndVerifyPreResetBackup({
          dbConnection: superPool,
          adminUser: 'c4-test-admin'
        });
        assert.strictEqual(backupMeta.verified, true);
        assert.ok(fs.existsSync(backupMeta.filePath));

        // Simulate subsequent cloud activity advancing authoritative cloud watermarks far ahead
        portal.setWatermark('departments', dept.id, 1000n);
        portal.setWatermark('counters', counter.id, 2000n);
        portal.setWatermark('tickets', t1.id, 3000n);

        // --- Topology A: Restored post-055 DB where watermarks_reconciled_at is NULL
        //                 and local sync_aggregate_sequences rolled back behind cloud ---
        await superPool.query('TRUNCATE sync_outbox, sync_aggregate_sequences RESTART IDENTITY CASCADE');
        await resetSyncState(superPool); // watermarks_reconciled_at = NULL, sync_protocol_version = 1
        portal.state.watermarksCalls = 0;
        portal.state.ingestCalls = [];
        portal.state.heartbeatCalls = [];

        const restoreResA = await restorePreResetBackup({
          filePath: backupMeta.filePath,
          clientOrPool: superPool
        });
        assert.strictEqual(restoreResA.success, true);
        assert.ok(restoreResA.restoredDepartments >= 1);
        assert.ok(restoreResA.restoredTickets >= 1);
        assert.ok(restoreResA.restoredCounters >= 1);

        const { rows: pendingAfterRestoreA } = await pool.query(
          `SELECT id, operation_id, entity_type, entity_id, aggregate_sequence
           FROM sync_outbox
           WHERE entity_id IN ($1, $2, $3)
           ORDER BY id ASC`,
          [dept.id, counter.id, t1.id]
        );
        assert.ok(pendingAfterRestoreA.length >= 3, 'Restored department, counter, and ticket must enqueue pending outbox rows');
        assert.ok(
          pendingAfterRestoreA.every((r) => Number(r.aggregate_sequence) < 1000),
          'Pre-reconciliation restored rows start below cloud watermarks'
        );
        const expectedEventIdsA = new Set(pendingAfterRestoreA.map((r) => r.operation_id));

        const pubA = makePub(pool);
        const connOkA = await pubA.checkConnectivity();
        assert.strictEqual(connOkA, true, 'Topology A: checkConnectivity must automatically reconcile watermarks on v2-ratcheted Portal');
        assert.strictEqual(pubA.isRevoked, false);
        assert.strictEqual(pubA.isProtocolUpgradeRequired, false);
        assert.strictEqual(portal.state.watermarksCalls, 1);

        const syncResA = await pubA.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(syncResA.status, 'success', `Topology A sync failed: ${JSON.stringify(syncResA)}`);
        assert.strictEqual(syncResA.protocolVersion, 2);
        assert.strictEqual(syncResA.duplicateCount, 0, 'Topology A must deliver with zero duplicates');

        const deliveredEventsA = portal.state.ingestCalls.flatMap((c) => c.events);
        const deliveredIdsA = deliveredEventsA.map((e) => e.event_id);
        assert.strictEqual(new Set(deliveredIdsA).size, deliveredIdsA.length, 'Topology A must not emit duplicate event_ids');
        for (const eid of expectedEventIdsA) {
          assert.ok(portal.state.ingestedEventIds.has(eid), `Topology A restored event ${eid} must be accepted by cloud`);
        }
        const deptEvA = deliveredEventsA.find((e) => e.aggregate_type === 'department' && e.aggregate_id === dept.id);
        const counterEvA = deliveredEventsA.find((e) => e.aggregate_type === 'counter' && e.aggregate_id === counter.id);
        const ticketEvA = deliveredEventsA.find((e) => e.aggregate_type === 'ticket' && e.aggregate_id === t1.id);
        assert.ok(deptEvA && deptEvA.aggregate_sequence > 1000, 'Restored department must sequence strictly above cloud watermark 1000');
        assert.ok(counterEvA && counterEvA.aggregate_sequence > 2000, 'Restored counter must sequence strictly above cloud watermark 2000');
        assert.ok(ticketEvA && ticketEvA.aggregate_sequence > 3000, 'Restored ticket must sequence strictly above cloud watermark 3000');

        // Re-running syncOnce after Topology A recovery must be a clean no-op
        const idleA = await pubA.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(idleA.status, 'up_to_date');

        // --- Topology B: Snapshot restore where watermarks_reconciled_at SURVIVED as non-null
        //                 matching (branchId, installationId) while local sequences are behind cloud ---
        portal.setWatermark('departments', dept.id, 5000n);
        portal.setWatermark('counters', counter.id, 6000n);
        portal.setWatermark('tickets', t1.id, 7000n);
        await superPool.query('TRUNCATE sync_outbox, sync_aggregate_sequences RESTART IDENTITY CASCADE');
        await superPool.query(
          `UPDATE head_office_sync_progress
           SET watermarks_reconciled_at = NOW(),
               watermarks_reconciled_branch_id = $1,
               watermarks_reconciled_installation_id = $2,
               sync_protocol_version = 2,
               required_protocol_version = NULL,
               sync_state = 'idle'
           WHERE id = 1`,
          [branchId, installationId]
        );
        portal.state.watermarksCalls = 0;
        portal.state.ingestCalls = [];

        const restoreResB = await restorePreResetBackup({
          filePath: backupMeta.filePath,
          clientOrPool: superPool
        });
        assert.strictEqual(restoreResB.success, true);

        const { rows: pendingAfterRestoreB } = await pool.query(
          `SELECT id, operation_id, entity_id, aggregate_sequence
           FROM sync_outbox
           WHERE entity_id IN ($1, $2, $3)
           ORDER BY id ASC`,
          [dept.id, counter.id, t1.id]
        );
        assert.ok(pendingAfterRestoreB.length >= 3);
        const expectedEventIdsB = new Set(pendingAfterRestoreB.map((r) => r.operation_id));

        // Publisher sends v2 -> cloud responds HTTP 409 stale_events -> automatic watermark reconcile & retry of exact same event_ids!
        const pubB = makePub(pool);
        const syncResB = await pubB.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(syncResB.status, 'success', `Topology B sync failed: ${JSON.stringify(syncResB)}`);
        assert.strictEqual(syncResB.protocolVersion, 2);
        assert.ok(syncResB.staleRetries >= 1, 'Topology B must recover via stale-event watermark reconciliation');
        assert.strictEqual(syncResB.duplicateCount, 0, 'Topology B must deliver with zero duplicates');
        assert.strictEqual(portal.state.watermarksCalls, 1, 'Topology B must automatically call branch-sync-watermarks');

        for (const eid of expectedEventIdsB) {
          assert.ok(portal.state.ingestedEventIds.has(eid), `Topology B restored event ${eid} must be accepted by cloud without loss`);
        }

        // Verify zero remaining pending/blocked/failed rows for restored aggregates
        const { rows: [leftoverB] } = await pool.query(
          `SELECT
             COUNT(*) FILTER (WHERE COALESCE(d.status, 'pending') <> 'delivered')::int AS undelivered,
             COUNT(*) FILTER (WHERE d.status IN ('blocked', 'failed'))::int AS quarantined
           FROM sync_outbox o
           LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
           WHERE o.entity_id IN ($1, $2, $3)`,
          [dept.id, counter.id, t1.id]
        );
        assert.strictEqual(leftoverB.undelivered, 0, 'All restored operational events must be delivered');
        assert.strictEqual(leftoverB.quarantined, 0, 'Zero restored operational events may be quarantined');

        // Re-running syncOnce must be a clean no-op with zero duplicate deliveries
        const callsBeforeIdleB = portal.state.ingestCalls.length;
        const idleB = await pubB.syncOnce(50, dpapiCreds, null, { requestOptions: reqOpts });
        assert.strictEqual(idleB.status, 'up_to_date');
        assert.strictEqual(portal.state.ingestCalls.length, callsBeforeIdleB);
      } finally {
        if (prevTestBackupDir === undefined) delete process.env.TEST_BACKUP_DIR;
        else process.env.TEST_BACKUP_DIR = prevTestBackupDir;
        fs.rmSync(backupTmpDir, { recursive: true, force: true });
      }
    });
  } finally {
    await portal.stop().catch(() => {});
    await pool.end().catch(() => {});
    await superPool.end().catch(() => {});
    cluster.stop();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDisable === undefined) delete process.env.QMS_DISABLE_CLOUD_SYNC;
    else process.env.QMS_DISABLE_CLOUD_SYNC = prevDisable;
    if (prevAllowHttp === undefined) delete process.env.QMS_ALLOW_HTTP_HEAD_OFFICE;
    else process.env.QMS_ALLOW_HTTP_HEAD_OFFICE = prevAllowHttp;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test harness error:', err);
  process.exit(1);
});
