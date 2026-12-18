'use strict';

/**
 * ============================================================================
 * QMS Universal — M2.4-D Stage A2 Data Integrity & Publisher Reliability Suite
 * ============================================================================
 * Exercises A2-01 through A2-07 against both deterministic fake clocks / mocks
 * and a disposable local PostgreSQL 15.19 instance initialized with all repo
 * migrations (zero writes to port 5432 / 5435 or production credentials).
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
module.paths.push(path.join(ROOT, 'backend', 'node_modules'));

const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const INITDB_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
const PG_CTL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
const PSQL_EXE = path.join(PG_BIN_DIR, process.platform === 'win32' ? 'psql.exe' : 'psql');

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

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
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
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          srv.close();
          let parsed = raw;
          try { parsed = JSON.parse(raw); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      });
      req.on('error', (err) => { srv.close(); reject(err); });
      if (body !== null) {
        req.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      req.end();
    });
  });
}

/**
 * Deterministic fake clock for testing timer-driven retry deadlines and backoff
 * without sleeping for multi-second real intervals.
 */
function installFakeClock(initialNowMs = 1_700_000_000_000) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const tasks = new Map();

  const origNow = Date.now;
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;

  Date.now = () => nowMs;
  global.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++;
    const safeDelay = Math.max(0, Number(delay) || 0);
    tasks.set(id, { id, fn, args, runAt: nowMs + safeDelay, intervalMs: null });
    return id;
  };
  // Fake ids are numbers. A real Timeout object armed before install (e.g. a pg-pool idle-client
  // timer) must still be cleared for real; ignoring it let that timer end a pooled client mid-query
  // later ("Connection terminated").
  global.clearTimeout = (id) => {
    if (id !== null && typeof id === 'object') {
      origClearTimeout(id);
      return;
    }
    tasks.delete(id);
  };
  global.setInterval = (fn, delay = 0, ...args) => {
    const id = nextId++;
    const safeDelay = Math.max(1, Number(delay) || 1);
    tasks.set(id, { id, fn, args, runAt: nowMs + safeDelay, intervalMs: safeDelay });
    return id;
  };
  global.clearInterval = (id) => {
    if (id !== null && typeof id === 'object') {
      origClearInterval(id);
      return;
    }
    tasks.delete(id);
  };

  // Optional busy probe: while it returns true (e.g. a syncOnce still awaiting real PostgreSQL
  // I/O), keep yielding on the REAL timer, bounded, so assertions never race database latency.
  let busyProbe = null;
  function setBusyProbe(fn) { busyProbe = typeof fn === 'function' ? fn : null; }

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await new Promise((resolve) => origSetTimeout(resolve, 0));
    }
    if (busyProbe) {
      const deadline = origNow() + 5000;
      while (busyProbe() && origNow() < deadline) {
        await new Promise((resolve) => origSetTimeout(resolve, 5));
      }
      for (let i = 0; i < rounds; i++) {
        await new Promise((resolve) => origSetTimeout(resolve, 0));
      }
    }
  }

  async function advanceBy(ms) {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (task.runAt <= target && (!earliest || task.runAt < earliest.runAt || (task.runAt === earliest.runAt && task.id < earliest.id))) {
          earliest = task;
        }
      }
      if (!earliest) break;

      nowMs = Math.max(nowMs, earliest.runAt);
      if (earliest.intervalMs !== null) {
        earliest.runAt = nowMs + earliest.intervalMs;
      } else {
        tasks.delete(earliest.id);
      }

      const ret = earliest.fn(...earliest.args);
      if (ret && typeof ret.then === 'function') {
        await ret;
      }
      await flushMicrotasks();
    }
    nowMs = Math.max(nowMs, target);
    await flushMicrotasks();
  }

  function restore() {
    Date.now = origNow;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
    tasks.clear();
    busyProbe = null;
  }

  const pendingDelays = () => [...tasks.values()].map((t) => t.runAt - nowMs).sort((a, b) => a - b);
  return { advanceBy, flushMicrotasks, getNow: () => nowMs, pendingDelays, setBusyProbe, restore };
}

/**
 * Start a disposable real PostgreSQL 15 cluster on 127.0.0.1:<ephemeralPort>
 * and apply every schema migration in backend/db/migrations.
 */
async function startEphemeralPostgres(baseTmpDir) {
  assert.ok(fs.existsSync(INITDB_EXE), `initdb binary missing at ${INITDB_EXE}`);
  assert.ok(fs.existsSync(PG_CTL_EXE), `pg_ctl binary missing at ${PG_CTL_EXE}`);

  const pgDataDir = path.join(baseTmpDir, 'pgdata');
  const pgSocketDir = path.join(baseTmpDir, 'pgsock');
  const pgLogFile = path.join(baseTmpDir, 'postgres.log');
  fs.mkdirSync(pgSocketDir, { recursive: true });

  const port = await getFreePort();
  execFileSync(INITDB_EXE, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale'], {
    stdio: 'ignore',
    timeout: 20000,
    windowsHide: true
  });

  const pgOpts = process.platform === 'win32'
    ? `-p ${port} -h 127.0.0.1 -F`
    : `-p ${port} -k "${pgSocketDir}" -h 127.0.0.1 -F`;

  try {
    // stdio: 'ignore' is mandatory on Windows so detached postgres.exe does not hold Node pipes open
    execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-l', pgLogFile, '-o', pgOpts, '-w', 'start'], {
      stdio: 'ignore',
      timeout: 20000,
      windowsHide: true
    });
  } catch (pgStartErr) {
    const logOut = fs.existsSync(pgLogFile) ? fs.readFileSync(pgLogFile, 'utf8') : '';
    throw new Error(`pg_ctl start failed: ${pgStartErr.message}\n${logOut}`);
  }

  if (fs.existsSync(PSQL_EXE)) {
    execFileSync(PSQL_EXE, [
      '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres',
      '-c', "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_lahore_dev') THEN CREATE ROLE qms_lahore_dev WITH LOGIN PASSWORD 'test'; END IF; END $$;",
      '-c', 'CREATE DATABASE hospital_qms_lahore_dev OWNER qms_lahore_dev;'
    ], {
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true
    });
  }

  const pool = new Pool({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    database: 'hospital_qms_lahore_dev',
    max: 10
  });

  const Migrator = require('../backend/db/migrator');
  const migrator = new Migrator(pool);
  await migrator.migrate();

  return {
    port,
    pgDataDir,
    pool,
    async stop() {
      try { await pool.end(); } catch (_) {}
      try {
        execFileSync(PG_CTL_EXE, ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
          stdio: 'ignore',
          timeout: 10000,
          windowsHide: true
        });
      } catch (_) {}
    }
  };
}

async function main() {
  console.log('\n====================================================================');
  console.log('  M2.4-D STAGE A2: DATA INTEGRITY & PUBLISHER RELIABILITY SUITE');
  console.log('====================================================================');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-stage-a2-'));
  const runtimeDir = path.join(tmpRoot, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, '.env'), 'QMS_DISABLE_CLOUD_SYNC=0\n', 'utf8');

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    QMS_RUNTIME_ROOT: process.env.QMS_RUNTIME_ROOT,
    QMS_LAHORE_DEV: process.env.QMS_LAHORE_DEV,
    QMS_DISABLE_CLOUD_SYNC: process.env.QMS_DISABLE_CLOUD_SYNC,
    QMS_ALLOW_HTTP_HEAD_OFFICE: process.env.QMS_ALLOW_HTTP_HEAD_OFFICE
  };

  process.env.NODE_ENV = 'test';
  process.env.QMS_RUNTIME_ROOT = runtimeDir;
  process.env.QMS_LAHORE_DEV = '1';
  delete process.env.QMS_DISABLE_CLOUD_SYNC;

  let pgCluster = null;

  try {
    const branchVault = require('../backend/services/branchVault');
    const publisherSingleton = require('../backend/services/headOfficeSyncPublisher');
    const { HeadOfficeSyncPublisher } = publisherSingleton;
    const { mapOutboxToDomainEvent } = require('../backend/services/branchEventMapper');
    const jwtSecretService = require('../backend/services/jwtSecretService');
    const dal = require('../backend/config/dal');
    const syncRouter = require('../backend/routes/sync');

    branchVault.resetCache();

    // C-4 watermark gating (Universal migrations 054/055) fails closed before any heartbeat or
    // batch when the local sync schema state is unknown. These publisher-reliability scenarios
    // mock the transport, not the watermark bootstrap, so treat the branch as reconciled —
    // the same stub headOfficeHeartbeatLoop / headOfficeLifecycle25b use.
    HeadOfficeSyncPublisher.prototype._getWatermarkReconciliationState = async () => ({
      schemaState: 'post_055',
      reconciled: true
    });

    // ========================================================================
    // GROUP A2-01: Publisher Lifecycle Race Resolution
    // ========================================================================
    console.log('\n[Group A2-01: Publisher Lifecycle Race Resolution]');

    await runAsyncTest('A2-01.1: Unstarted burst requestImmediateSync coalesces to 1 syncOnce even with async checkConnectivity latency', async () => {
      const pub = new HeadOfficeSyncPublisher();
      let syncCount = 0;
      let pingCount = 0;

      pub.isConfigured = () => true;
      pub._postBatchToEndpoint = async (_creds, events) => {
        if (events.length === 0) {
          pingCount++;
          await new Promise((r) => setTimeout(r, 25));
          return { statusCode: 200, body: { success: true } };
        }
        return { statusCode: 200, body: { success: true, accepted_ids: [] } };
      };

      const origGetCreds = branchVault.getCredentials;
      branchVault.getCredentials = () => ({
        installationId: '11111111-1111-4111-8111-111111111111',
        branchId: '22222222-2222-4222-8222-222222222222',
        apiKey: 'inst_live_' + 'a'.repeat(32),
        endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
      });

      const origSyncOnce = pub.syncOnce.bind(pub);
      pub.syncOnce = async () => {
        syncCount++;
        return { status: 'up_to_date', delivered: 0 };
      };

      try {
        for (let i = 0; i < 10; i++) {
          pub.requestImmediateSync(`burst_${i}`);
        }
        await new Promise((r) => setTimeout(r, 150));
        if (pub._immediateInFlight) {
          await pub._immediateInFlight;
        }
        assert.strictEqual(pingCount, 1, `Expected 1 initial ping inside immediate path, observed ${pingCount}`);
        assert.strictEqual(syncCount, 1, `Expected 1 coalesced syncOnce call, observed ${syncCount} (lastError=${pub._lastError})`);
      } finally {
        pub.syncOnce = origSyncOnce;
        branchVault.getCredentials = origGetCreds;
        pub.stop();
      }
    });

    await runAsyncTest('A2-01.2: stop() during pending checkConnectivity cancels late syncOnce execution and timer re-arming', async () => {
      const pub = new HeadOfficeSyncPublisher();
      let syncCount = 0;
      let resolvePing;

      pub.isConfigured = () => true;
      pub.checkConnectivity = () => new Promise((resolve) => {
        resolvePing = resolve;
      });
      pub.syncOnce = async () => {
        syncCount++;
        return { status: 'up_to_date', delivered: 0 };
      };

      pub.start(5000);
      assert.notStrictEqual(pub._syncTimer, null);
      assert.notStrictEqual(pub._probeTimer, null);

      pub.stop();
      assert.strictEqual(pub._syncTimer, null);
      assert.strictEqual(pub._probeTimer, null);
      assert.strictEqual(pub._immediateTimer, null);

      // Simulate late connectivity promise resolving AFTER stop()
      resolvePing(true);
      await new Promise((r) => setTimeout(r, 40));

      assert.strictEqual(syncCount, 0, 'Late connectivity resolution after stop() must never invoke syncOnce()');
      assert.strictEqual(pub._syncTimer, null, 'stop() must keep _syncTimer cleared');
      assert.strictEqual(pub._probeTimer, null, 'stop() must keep _probeTimer cleared');
    });

    await runAsyncTest('A2-01.3: requestImmediateSync before stop() cannot fire late after stop() even with delayed ping', async () => {
      const pub = new HeadOfficeSyncPublisher();
      let syncCalls = 0;
      pub.isConfigured = () => true;
      pub._isOnline = true;
      pub.syncOnce = async () => {
        syncCalls++;
        return { status: 'up_to_date', delivered: 0 };
      };

      try {
        pub.requestImmediateSync('before_stop');
        assert.notStrictEqual(pub._immediateTimer, null);
        pub.stop();
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(syncCalls, 0, 'Cancelled debounce callback must never invoke syncOnce after stop()');
      } finally {
        pub.stop();
      }
    });

    await runAsyncTest('A2-01.4: Repeated start/stop/start cycles cleanly reset stopped guard and resume singleton timers', async () => {
      const pub = new HeadOfficeSyncPublisher();
      pub.isConfigured = () => true;
      pub.checkConnectivity = async () => false;

      pub.start(5000);
      const t1 = pub._syncTimer;
      const p1 = pub._probeTimer;
      pub.start(5000);
      assert.strictEqual(pub._syncTimer, t1);
      assert.strictEqual(pub._probeTimer, p1);

      pub.stop();
      assert.strictEqual(pub._syncTimer, null);
      assert.strictEqual(pub._probeTimer, null);

      pub.start(4000);
      assert.notStrictEqual(pub._syncTimer, null, 'Restart after stop() must re-arm _syncTimer');
      assert.notStrictEqual(pub._probeTimer, null, 'Restart after stop() must re-arm _probeTimer');
      pub.stop();
    });

    // ========================================================================
    // Boot Disposable Real PostgreSQL 15 Cluster for A2-02 .. A2-07 DB Tests
    // ========================================================================
    console.log('\n[Initializing Disposable Real PostgreSQL 15.19 Test Cluster]');
    pgCluster = await startEphemeralPostgres(tmpRoot);
    const pool = pgCluster.pool;
    console.log(`  READY: Ephemeral PostgreSQL running on 127.0.0.1:${pgCluster.port} (all migrations applied)`);

    // Seed clean reference data cleanly (hospital, users, department, counter)
    const { rows: [hospital] } = await pool.query(
      `INSERT INTO hospitals (name, code) VALUES ('Lahore Test Hospital', 'LHR_TEST') RETURNING id`
    );
    const hospitalId = hospital.id;

    const { rows: [adminUser] } = await pool.query(
      `INSERT INTO users (hospital_id, username, password, role, is_active)
       VALUES ($1, 'stage_a2_admin', '$2b$10$dummyhash000000000000000000000000000000000000', 'admin', true)
       RETURNING id, username, role`,
      [hospitalId]
    );
    const { rows: [staffUser] } = await pool.query(
      `INSERT INTO users (hospital_id, username, password, role, is_active)
       VALUES ($1, 'stage_a2_staff', '$2b$10$dummyhash000000000000000000000000000000000000', 'operator', true)
       RETURNING id, username, role`,
      [hospitalId]
    );
    const { rows: [dept] } = await pool.query(
      `INSERT INTO departments (hospital_id, name, code, prefix)
       VALUES ($1, 'Cardiology', 'CARD', 'C') RETURNING id`,
      [hospitalId]
    );
    const { rows: [counter] } = await pool.query(
      `INSERT INTO counters (hospital_id, counter_number, name, department_id)
       VALUES ($1, 1, 'Counter 1', $2) RETURNING id`,
      [hospitalId, dept.id]
    );

    const testCreds = {
      installationId: 'aaaaaaaa-1111-4111-8111-111111111111',
      branchId: 'bbbbbbbb-2222-4222-8222-222222222222',
      apiKey: 'inst_live_' + 'b'.repeat(32),
      endpoint: 'https://portal.example.org/functions/v1/branch-sync-ingest'
    };

    // ========================================================================
    // GROUP A2-02: system_settings Mapping Fix + Real Trigger Verification
    // ========================================================================
    console.log('\n[Group A2-02: system_settings Mapping Fix & Reset Immutability]');

    runTest('A2-02.1: mapOutboxToDomainEvent returns null for routine system_settings INSERT/UPDATE/DELETE and branch_reset_boundaries DELETE', () => {
      const ctx = { branchId: testCreds.branchId, installationId: testCreds.installationId, timezone: 'Asia/Karachi' };
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        const res = mapOutboxToDomainEvent({
          operation_id: crypto.randomUUID(),
          entity_type: 'system_settings',
          entity_id: crypto.randomUUID(),
          operation: op,
          payload: { counter_prefix_mode: 'dept', daily_reset_time: '00:00' },
          created_at: new Date().toISOString()
        }, ctx);
        assert.strictEqual(res, null, `Routine system_settings ${op} must map to null (never sequence.global_reset)`);
      }

      const deletedBoundary = mapOutboxToDomainEvent({
        operation_id: crypto.randomUUID(),
        entity_type: 'branch_reset_boundaries',
        entity_id: crypto.randomUUID(),
        operation: 'DELETE',
        payload: { id: crypto.randomUUID() },
        created_at: new Date().toISOString()
      }, ctx);
      assert.strictEqual(deletedBoundary, null, 'branch_reset_boundaries DELETE must map to null');
    });

    await runAsyncTest('A2-02.2: Real PostgreSQL system_settings INSERT/UPDATE triggers write outbox rows without sending false sequence.global_reset', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      await pool.query('UPDATE head_office_sync_progress SET last_delivered_outbox_id = 0, total_delivered_events = 0 WHERE id = 1');

      const { rows: [settings] } = await pool.query(
        `INSERT INTO system_settings (hospital_id, hospital_name) VALUES ($1, 'IBCC Lahore') RETURNING id`,
        [hospitalId]
      );
      await pool.query(
        `UPDATE system_settings SET hospital_name = 'IBCC Lahore Updated', max_wait_time = 25 WHERE id = $1`,
        [settings.id]
      );

      const { rows: outboxRows } = await pool.query(
        `SELECT id, entity_type, operation FROM sync_outbox WHERE entity_type = 'system_settings' ORDER BY id ASC`
      );
      assert.strictEqual(outboxRows.length, 2, 'Trigger trg_outbox_system_settings must capture INSERT + UPDATE');

      const pub = new HeadOfficeSyncPublisher({ pool });
      const postedBatches = [];
      pub._postBatchToEndpoint = async (_creds, batch) => {
        postedBatches.push(batch);
        return { statusCode: 200, body: { success: true, accepted_ids: batch.map((e) => e.event_id) } };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'up_to_date');
      assert.strictEqual(postedBatches.length, 0, 'Routine system_settings outbox rows must NEVER post HTTP batches');

      const { rows: deliveryRows } = await pool.query(
        `SELECT outbox_id, status FROM head_office_sync_delivery ORDER BY outbox_id ASC`
      );
      assert.strictEqual(deliveryRows.length, 2);
      assert.ok(deliveryRows.every((r) => r.status === 'delivered'));
    });

    await runAsyncTest('A2-02.3: Authentic RESET_ALL_TICKETS and SEQUENCE_RESET continue mapping properly with immutable outbox payloads', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const resetAllPayload = {
        ticketsResetCount: 14,
        departmentId: null,
        resetBoundaryId: crypto.randomUUID(),
        reason: 'end_of_day',
        sequenceStart: 1
      };
      const deptResetPayload = {
        department_id: dept.id,
        department_code: 'CARD',
        reset_boundary_id: crypto.randomUUID(),
        sequence_start: 1
      };

      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', '00000000-0000-0000-0000-000000000000', 'RESET_ALL_TICKETS', $1::jsonb),
           ('system_settings', $2, 'SEQUENCE_RESET', $3::jsonb)`,
        [JSON.stringify(resetAllPayload), dept.id, JSON.stringify(deptResetPayload)]
      );

      const pub = new HeadOfficeSyncPublisher({ pool });
      const sentEvents = [];
      pub._postBatchToEndpoint = async (_creds, batch) => {
        sentEvents.push(...batch);
        return { statusCode: 200, body: { success: true, accepted_ids: batch.map((e) => e.event_id) } };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'success');
      assert.strictEqual(sentEvents.length, 2);
      assert.strictEqual(sentEvents[0].event_type, 'sequence.global_reset');
      assert.strictEqual(sentEvents[1].event_type, 'sequence.reset');

      // Verify outbox rows remain immutable
      const { rows: stored } = await pool.query(`SELECT operation, payload FROM sync_outbox ORDER BY id ASC`);
      assert.strictEqual(stored[0].operation, 'RESET_ALL_TICKETS');
      assert.strictEqual(stored[0].payload.ticketsResetCount, 14);
      assert.strictEqual(stored[1].operation, 'SEQUENCE_RESET');
      assert.strictEqual(stored[1].payload.department_code, 'CARD');
    });

    // ========================================================================
    // GROUP A2-03: Per-Aggregate FIFO Ordering & Partial-Failure Fencing
    // ========================================================================
    console.log('\n[Group A2-03: Per-Aggregate FIFO Ordering & Partial-Failure Fencing]');

    await runAsyncTest('A2-03.1: Blocked/failed/backoff head row fences same normalized aggregate (ticket vs tickets) while unrelated aggregates proceed', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      const ticketA = crypto.randomUUID();
      const ticketB = crypto.randomUUID();
      const counterC = counter.id;

      // Insert Ticket A #1 ('tickets'), Ticket A #2 ('ticket' alias), Ticket B #1 ('tickets'), Counter C ('counters')
      const { rows: inserted } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', $1, 'INSERT', $4::jsonb),
           ('ticket',  $1, 'UPDATE', $5::jsonb),
           ('tickets', $2, 'INSERT', $6::jsonb),
           ('counters', $3, 'UPDATE', $7::jsonb)
         RETURNING id, operation_id`,
        [
          ticketA,
          ticketB,
          counterC,
          JSON.stringify({ id: ticketA, ticket_number: 'C001', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', priority: 'normal', created_at: new Date().toISOString() }),
          JSON.stringify({ id: ticketA, ticket_number: 'C001', department_id: dept.id, department_name: 'Cardiology', status: 'called', assigned_counter_id: counterC, assigned_counter_number: 1, created_at: new Date().toISOString() }),
          JSON.stringify({ id: ticketB, ticket_number: 'C002', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', priority: 'normal', created_at: new Date().toISOString() }),
          JSON.stringify({ id: counterC, counter_number: 1, name: 'Counter 1', department_id: dept.id, status: 'busy', enabled: true })
        ]
      );

      const [rowA1, rowA2, rowB1, rowC1] = inserted;

      // Mark rowA1 as in backoff (next_retry_at in future)
      await pool.query(
        `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, next_retry_at, last_error)
         VALUES ($1, $2, 'pending', 1, NOW() + INTERVAL '5 minutes', 'Temporary failure')`,
        [rowA1.id, rowA1.operation_id]
      );

      const pub = new HeadOfficeSyncPublisher({ pool });
      let pending = await pub.getPendingOutboxForHeadOffice(25);
      assert.deepStrictEqual(
        pending.map((r) => Number(r.id)),
        [Number(rowB1.id), Number(rowC1.id)],
        'Ticket A #2 must stay fenced behind Ticket A #1 in backoff while Ticket B and Counter C proceed'
      );

      // Even targeted specificOutboxIds=[rowA2.id] must NOT bypass rowA1
      const targeted = await pub.getPendingOutboxForHeadOffice(25, [rowA2.id]);
      assert.strictEqual(targeted.length, 0, 'specificOutboxIds must never leapfrog an earlier unfinished aggregate event');

      // Test 'blocked' and 'failed' fence states too
      await pool.query(`UPDATE head_office_sync_delivery SET status = 'blocked', next_retry_at = NULL WHERE outbox_id = $1`, [rowA1.id]);
      pending = await pub.getPendingOutboxForHeadOffice(25);
      assert.deepStrictEqual(pending.map((r) => Number(r.id)), [Number(rowB1.id), Number(rowC1.id)], 'Blocked Ticket A #1 must fence Ticket A #2');

      await pool.query(`UPDATE head_office_sync_delivery SET status = 'failed', next_retry_at = NULL WHERE outbox_id = $1`, [rowA1.id]);
      pending = await pub.getPendingOutboxForHeadOffice(25);
      assert.deepStrictEqual(pending.map((r) => Number(r.id)), [Number(rowB1.id), Number(rowC1.id)], 'Failed Ticket A #1 must fence Ticket A #2');

      // Once Ticket A #1 becomes 'delivered', Ticket A #2 is released!
      await pub.markEventsDelivered([{ outbox_id: rowA1.id, operation_id: rowA1.operation_id }]);
      pending = await pub.getPendingOutboxForHeadOffice(25);
      assert.strictEqual(Number(pending[0].id), Number(rowA2.id), 'Delivering Ticket A #1 must release Ticket A #2 in FIFO order');

      // Also verify counter / counters / counter_heartbeat alias normalization fences correctly
      const { rows: [cUpdate, cHeartbeat] } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('counter', $1, 'UPDATE', $2::jsonb),
           ('counter_heartbeat', $1, 'HEARTBEAT', $3::jsonb)
         RETURNING id, operation_id`,
        [
          counterC,
          JSON.stringify({ id: counterC, counter_number: 1, name: 'Counter 1', department_id: dept.id, status: 'available' }),
          JSON.stringify({ id: counterC, counter_number: 1, department_id: dept.id, heartbeat_at: new Date().toISOString() })
        ]
      );
      await pool.query(
        `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, last_error)
         VALUES ($1, $2, 'blocked', 10, 'Blocked counters row')`,
        [rowC1.id, rowC1.operation_id]
      );
      pending = await pub.getPendingOutboxForHeadOffice(25);
      const pendingIds = pending.map((r) => Number(r.id));
      assert.strictEqual(pendingIds.includes(Number(cUpdate.id)), false, 'counter update must fence behind blocked counters row');
      assert.strictEqual(pendingIds.includes(Number(cHeartbeat.id)), false, 'counter_heartbeat must fence behind blocked counters row');
    });

    await runAsyncTest('A2-03.2: Partial batch acknowledgment holds back same-aggregate followers and records failure only on head', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      const ticketA = crypto.randomUUID();
      const ticketB = crypto.randomUUID();
      const { rows } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', $1, 'INSERT', $3::jsonb),
           ('tickets', $1, 'UPDATE', $4::jsonb),
           ('tickets', $2, 'INSERT', $5::jsonb)
         RETURNING id, operation_id`,
        [
          ticketA,
          ticketB,
          JSON.stringify({ id: ticketA, ticket_number: 'A10', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', priority: 'normal', created_at: new Date().toISOString() }),
          JSON.stringify({ id: ticketA, ticket_number: 'A10', department_id: dept.id, department_name: 'Cardiology', status: 'serving', created_at: new Date().toISOString() }),
          JSON.stringify({ id: ticketB, ticket_number: 'B10', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', priority: 'normal', created_at: new Date().toISOString() })
        ]
      );
      const [rowA1, rowA2, rowB1] = rows;

      const pub = new HeadOfficeSyncPublisher({ pool });
      pub._postBatchToEndpoint = async () => ({
        statusCode: 200,
        body: {
          success: true,
          accepted_ids: [rowB1.operation_id],
          rejected_ids: [{ event_id: rowA1.operation_id, reason: 'Transient head conflict', permanent: false }]
        }
      });

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'partial_success');
      assert.strictEqual(res.delivered, 1);
      assert.strictEqual(res.heldBack, 1);

      const { rows: states } = await pool.query(
        `SELECT o.id, d.status, d.attempts, d.next_retry_at
         FROM sync_outbox o
         LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
         ORDER BY o.id ASC`
      );
      // rowA1: failure attempt=1, pending with future next_retry_at
      assert.strictEqual(states[0].status, 'pending');
      assert.strictEqual(states[0].attempts, 1);
      assert.ok(states[0].next_retry_at !== null);
      // rowA2: held back untouched (not falsely delivered or penalized)
      assert.strictEqual(states[1].status, null);
      assert.strictEqual(states[1].attempts, null);
      // rowB1: delivered
      assert.strictEqual(states[2].status, 'delivered');
    });

    await runAsyncTest('A2-03.3: In-batch mapping error on earlier aggregate event skips later same-aggregate event in same batch', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      const ticketBad = crypto.randomUUID();
      const ticketGood = crypto.randomUUID();
      // Deliberately insert NULL/invalid payload shape for ticketBad #1 to throw in mapper? Wait: pass primitive string/corrupted payload if mapper requires object, OR ticket without id/payload throwing Error
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', $1, 'INSERT', '"corrupt_non_object_payload"'::jsonb),
           ('tickets', $1, 'UPDATE', $3::jsonb),
           ('tickets', $2, 'INSERT', $4::jsonb)`,
        [
          ticketBad,
          ticketGood,
          JSON.stringify({ id: ticketBad, ticket_number: 'BAD2', department_id: dept.id, department_name: 'Cardiology', status: 'called', created_at: new Date().toISOString() }),
          JSON.stringify({ id: ticketGood, ticket_number: 'OK1', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })
        ]
      );

      const sentBatches = [];
      const pub = new HeadOfficeSyncPublisher({ pool });
      pub._postBatchToEndpoint = async (_c, batch) => {
        sentBatches.push(batch);
        return { statusCode: 200, body: { success: true, accepted_ids: batch.map((e) => e.event_id) } };
      };

      const res = await pub.syncOnce(25, testCreds);
      assert.strictEqual(res.status, 'success');
      assert.strictEqual(sentBatches.length, 1);
      assert.strictEqual(sentBatches[0].length, 1, 'Only unrelated OK1 event should be dispatched');
      assert.strictEqual(sentBatches[0][0].payload.ticket_id, ticketGood);
    });

    // ========================================================================
    // GROUP A2-04: Retry Scheduling, Backoff Deadlines, 422 vs 5xx, Pause
    // ========================================================================
    console.log('\n[Group A2-04: Retry Scheduling, Backoff Enforcement, 422 vs 5xx & Pause]');

    await runAsyncTest('A2-04.1: Fake clock proves automated timers never retry before _nextRetryAttemptAt and reschedule from earliest retry', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const ticketId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'INSERT', $2::jsonb)`,
        [ticketId, JSON.stringify({ id: ticketId, ticket_number: 'FC01', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })]
      );

      const clock = installFakeClock(1_700_000_000_000);
      const origGetCreds = branchVault.getCredentials;
      const origHasCreds = branchVault.hasCredentials;
      branchVault.hasCredentials = () => true;
      branchVault.getCredentials = () => testCreds;

      let pub = null;
      try {
        pub = new HeadOfficeSyncPublisher({ pool });
        const activePub = pub;
        clock.setBusyProbe(() => Boolean(activePub._isSyncing || activePub._immediateInFlight || activePub._inFlightConnectivityPromise));
        let postAttempts = 0;
        let returnStatus = 503;

        pub._postBatchToEndpoint = async (_creds, batch) => {
          if (batch.length === 0) return { statusCode: 200, body: { success: true } };
          postAttempts++;
          if (returnStatus !== 200) {
            return { statusCode: returnStatus, body: { error: 'Service temporarily unavailable' } };
          }
          return { statusCode: 200, body: { success: true, accepted_ids: batch.map((e) => e.event_id) } };
        };

        pub.start(1000); // 1s polling interval vs >= 2s..10s backoff!
        await clock.flushMicrotasks();
        assert.strictEqual(postAttempts, 1, `Initial start probe+sync executes attempt #1 (online=${pub._isOnline}, syncing=${pub._isSyncing}, lastError=${pub._lastError}, pendingFakeTimers=${JSON.stringify(clock.pendingDelays())})`);
        assert.strictEqual(pub._consecutiveErrors, 1);

        // Clear per-row next_retry_at once to isolate publisher-level _nextRetryAttemptAt enforcement during attempt #2
        await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL`);

        // Force direct syncOnce before deadline -> MUST NOT fire HTTP
        const earlyDirect = await pub.syncOnce();
        assert.strictEqual(earlyDirect.status, 'backoff_active');
        assert.strictEqual(postAttempts, 1, 'Direct syncOnce must honor _nextRetryAttemptAt');

        // Compute remaining time strictly below deadline (should stay at 1 attempt across multiple 1s intervals)
        const waitMs1 = Date.parse(pub._nextRetryAttemptAt) - clock.getNow();
        assert.ok(waitMs1 >= 2000 && waitMs1 <= 2500, `Expected attempt #1 backoff in [2000,2500]ms, got ${waitMs1}`);
        await clock.advanceBy(waitMs1 - 100);
        assert.strictEqual(postAttempts, 1, 'Blind 1s timer must NOT fire before _nextRetryAttemptAt');

        // Cross attempt #1 deadline (still 503 -> triggers attempt #2 backoff [4000, 5000]ms)
        await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL`);
        await clock.advanceBy(200);
        assert.strictEqual(postAttempts, 2, 'Retry must execute once _nextRetryAttemptAt expires');
        assert.strictEqual(pub._consecutiveErrors, 2);

        assert.ok(pub._backoffDelayMs >= 4000 && pub._backoffDelayMs <= 5000, `Expected attempt #2 exponential backoff in [4000,5000]ms, got ${pub._backoffDelayMs}`);
        const waitMs2 = Date.parse(pub._nextRetryAttemptAt) - clock.getNow();
        assert.ok(waitMs2 >= 3800 && waitMs2 <= 5000, `Expected remaining attempt #2 delay in [3800,5000]ms, got ${waitMs2}`);

        // Advance past 50% of attempt #2 backoff -> ZERO premature attempts across 1s ticks!
        await clock.advanceBy(waitMs2 - 150);
        assert.strictEqual(postAttempts, 2, 'No premature retry allowed while attempt #2 backoff active');

        // Now gateway recovers -> 200 OK
        returnStatus = 200;
        await pool.query(`UPDATE head_office_sync_delivery SET next_retry_at = NULL`);
        await clock.advanceBy(300);
        assert.strictEqual(postAttempts, 3, 'Recovery retry executes immediately after attempt #2 deadline');
        assert.strictEqual(pub._consecutiveErrors, 0);
        assert.strictEqual(pub._nextRetryAttemptAt, null);
      } finally {
        // Always stop, even on failure: a leaked publisher keeps running startup reconciliation
        // against the shared database and corrupts later tests (A2-04.2).
        if (pub) pub.stop();
        clock.restore();
        branchVault.getCredentials = origGetCreds;
        branchVault.hasCredentials = origHasCreds;
      }
    });

    await runAsyncTest('A2-04.2: Offline -> online transition clears network outage backoff; permanent 422/4xx does not block healthy aggregates', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');

      const badTicket = crypto.randomUUID();
      const goodTicket = crypto.randomUUID();
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', $1, 'INSERT', $3::jsonb),
           ('tickets', $2, 'INSERT', $4::jsonb)`,
        [
          badTicket,
          goodTicket,
          JSON.stringify({ id: badTicket, ticket_number: 'Q422', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() }),
          JSON.stringify({ id: goodTicket, ticket_number: 'G200', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })
        ]
      );

      const pub = new HeadOfficeSyncPublisher({ pool });
      pub._isOnline = true;

      // Step 1: Isolated 422 quarantine on badTicket only (batchSize = 1)
      pub._postBatchToEndpoint = async () => ({
        statusCode: 422,
        body: { error: 'Payload failed PII quarantine' }
      });
      const r422 = await pub.syncOnce(1, testCreds);
      assert.strictEqual(r422.status, 'quarantine_rejected');
      assert.strictEqual(r422.retryable, false);
      assert.strictEqual(pub._isOnline, true, 'HTTP 422 must not flip publisher offline');
      assert.strictEqual(pub._consecutiveErrors, 0, 'HTTP 422 must not trigger global gateway outage backoff');
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      const { rows: [badRow] } = await pool.query(
        `SELECT status, next_retry_at FROM head_office_sync_delivery WHERE outbox_id = (SELECT MIN(id) FROM sync_outbox)`
      );
      assert.strictEqual(badRow.status, 'blocked', 'Single-event HTTP 422 must quarantine row immediately to blocked');
      assert.strictEqual(badRow.next_retry_at, null);

      // Step 2: Good ticket delivers immediately with zero gateway backoff blocking it!
      pub._postBatchToEndpoint = async (_c, batch) => ({
        statusCode: 200,
        body: { success: true, accepted_ids: batch.map((e) => e.event_id) }
      });
      const rOk = await pub.syncOnce(25, testCreds);
      assert.strictEqual(rOk.status, 'success');
      assert.strictEqual(rOk.delivered, 1);

      // Step 2b: Permanent HTTP 400 Bad Request vs Transient HTTP 429 with Retry-After classification
      const bad400Ticket = crypto.randomUUID();
      const rateLimitTicket = crypto.randomUUID();
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'INSERT', $2::jsonb)`,
        [bad400Ticket, JSON.stringify({ id: bad400Ticket, ticket_number: 'B400', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })]
      );
      pub._postBatchToEndpoint = async () => ({
        statusCode: 400,
        body: { error: 'Malformed schema contract' }
      });
      const r400 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(r400.status, 'permanent_rejected');
      assert.strictEqual(r400.classification, 'permanent_client_error');
      assert.strictEqual(r400.retryable, false);
      assert.strictEqual(pub._consecutiveErrors, 0);
      assert.strictEqual(pub._nextRetryAttemptAt, null);

      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'INSERT', $2::jsonb)`,
        [rateLimitTicket, JSON.stringify({ id: rateLimitTicket, ticket_number: 'R429', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })]
      );
      pub._postBatchToEndpoint = async () => ({
        statusCode: 429,
        headers: { 'retry-after': '7' },
        body: { error: 'Rate limit exceeded' }
      });
      const r429 = await pub.syncOnce(25, testCreds);
      assert.strictEqual(r429.status, 'error');
      assert.strictEqual(r429.classification, 'transient_http_error');
      assert.strictEqual(r429.retryable, true);
      assert.ok(r429.backoffDelayMs >= 7000, `Expected Retry-After >= 7000ms, got ${r429.backoffDelayMs}`);
      pub._nextRetryAttemptAt = null;
      pub._backoffDelayMs = 0;
      pub._consecutiveErrors = 0;
      pub._lastFailureKind = null;
      await pool.query(`DELETE FROM sync_outbox WHERE entity_id IN ($1, $2)`, [bad400Ticket, rateLimitTicket]);

      // Step 3: Network outage -> offline -> online transition
      pub._postBatchToEndpoint = async () => { throw new Error('ECONNREFUSED'); };
      const netTicket = crypto.randomUUID();
      await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'INSERT', $2::jsonb)`,
        [netTicket, JSON.stringify({ id: netTicket, ticket_number: 'NET1', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })]
      );
      const rNet = await pub.syncOnce(25, testCreds);
      assert.strictEqual(rNet.status, 'network_error');
      assert.strictEqual(pub._isOnline, false);
      assert.strictEqual(pub._lastFailureKind, 'network');
      assert.ok(pub._nextRetryAttemptAt !== null);

      // Simulate connectivity probe success restoring online state
      const origHas = branchVault.hasCredentials;
      const origGet = branchVault.getCredentials;
      branchVault.hasCredentials = () => true;
      branchVault.getCredentials = () => testCreds;
      pub._postBatchToEndpoint = async (_c, batch) => ({
        statusCode: 200,
        body: { success: true, accepted_ids: batch.map((e) => e.event_id) }
      });

      const clock = installFakeClock();
      try {
        pub.start(5000);
        // Let initial connectivity probe complete cleanly
        await clock.flushMicrotasks();
        assert.strictEqual(pub._isOnline, true);
        assert.strictEqual(pub._lastFailureKind, null);
        assert.strictEqual(pub._consecutiveErrors, 0);
        assert.strictEqual(pub._nextRetryAttemptAt, null);
      } finally {
        pub.stop();
        clock.restore();
        branchVault.hasCredentials = origHas;
        branchVault.getCredentials = origGet;
      }
    });

    await runAsyncTest('A2-04.3: Transient failures >10 attempts stay pending with prolonged-retry visibility; only confirmed semantic rejections block; QMS_DISABLE_CLOUD_SYNC=1 produces zero outbound traffic', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const retryTicket = crypto.randomUUID();
      const semanticTicket = crypto.randomUUID();
      const { rows: [ins, semanticIns] } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', $1, 'INSERT', $3::jsonb),
           ('tickets', $2, 'INSERT', $4::jsonb)
         RETURNING id, operation_id`,
        [
          retryTicket,
          semanticTicket,
          JSON.stringify({ id: retryTicket, ticket_number: 'TRAN12', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() }),
          JSON.stringify({ id: semanticTicket, ticket_number: 'SEM422', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })
        ]
      );

      const pub = new HeadOfficeSyncPublisher({ pool });
      const prolongedEvents = [];
      pub.on('prolongedRetry', (ev) => prolongedEvents.push(ev));

      for (let attempt = 1; attempt <= 12; attempt++) {
        await pub.recordEventDeliveryFailure(ins.id, ins.operation_id, `Simulated 503 failure #${attempt}`);
      }
      const { rows: [retrying] } = await pool.query(
        `SELECT status, attempts, next_retry_at FROM head_office_sync_delivery WHERE outbox_id = $1`,
        [ins.id]
      );
      assert.strictEqual(retrying.attempts, 12);
      assert.strictEqual(retrying.status, 'pending', 'Transient failures beyond 10 attempts must NEVER permanently block valid events');
      assert.ok(retrying.next_retry_at !== null && new Date(retrying.next_retry_at).getTime() > Date.now(), 'Transient failures must keep a scheduled future next_retry_at');
      assert.ok(prolongedEvents.length >= 1, 'Prolonged retry operational event must be emitted once threshold is reached');
      assert.strictEqual(pub.getStatus().prolongedRetryWarning, true);

      const diagBeforeSemantic = await pub.getDiagnostics();
      assert.strictEqual(diagBeforeSemantic.prolongedRetryWarning, true);
      assert.strictEqual(diagBeforeSemantic.outboxStats.prolongedRetryCount, 1);
      assert.strictEqual(diagBeforeSemantic.outboxStats.blockedCount, 0);

      // Confirmed individual semantic rejection MUST still quarantine immediately to blocked
      await pub.recordEventDeliveryFailure(
        semanticIns.id,
        semanticIns.operation_id,
        'Cloud 422 Quarantine: PROHIBITED_PII_OR_SECRET',
        { permanent: true }
      );
      const { rows: [blocked] } = await pool.query(
        `SELECT status, attempts, next_retry_at FROM head_office_sync_delivery WHERE outbox_id = $1`,
        [semanticIns.id]
      );
      assert.strictEqual(blocked.attempts, 1);
      assert.strictEqual(blocked.status, 'blocked', 'Confirmed individual semantic rejection must quarantine to blocked');
      assert.strictEqual(blocked.next_retry_at, null);

      // Pause mode silence verification
      let httpCalls = 0;
      pub.isConfigured = () => true;
      pub._postBatchToEndpoint = async () => {
        httpCalls++;
        return { statusCode: 200, body: { success: true } };
      };
      process.env.QMS_DISABLE_CLOUD_SYNC = '1';
      try {
        pub.start(50);
        pub.requestImmediateSync('paused_commit');
        const pauseRes = await pub.syncOnce(25, testCreds);
        assert.strictEqual(pauseRes.status, 'paused');
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(httpCalls, 0, 'QMS_DISABLE_CLOUD_SYNC=1 must emit ZERO HTTP requests');
        assert.strictEqual(pub._syncTimer, null);
        assert.strictEqual(pub._probeTimer, null);
      } finally {
        delete process.env.QMS_DISABLE_CLOUD_SYNC;
        pub.stop();
      }
    });

    // ========================================================================
    // GROUP A2-05: Admin Blocked-Event Inspection, Recovery & Audit Trail
    // ========================================================================
    console.log('\n[Group A2-05: Blocked-Event Inspection & Safe Requeue]');

    dal.isReady = () => true;
    dal.getUserById = async (id) => {
      if (id === adminUser.id) {
        return { id: adminUser.id, username: adminUser.username, role: 'admin', isActive: true, token_version: 1 };
      }
      if (id === staffUser.id) {
        return { id: staffUser.id, username: staffUser.username, role: 'operator', isActive: true, token_version: 1 };
      }
      return null;
    };

    const jwtSecret = jwtSecretService.getJwtSecret();
    const adminJwt = jwt.sign({ userId: adminUser.id, username: adminUser.username, role: 'admin', tokenVersion: 1 }, jwtSecret, { expiresIn: '1h' });
    const staffJwt = jwt.sign({ userId: staffUser.id, username: staffUser.username, role: 'operator', tokenVersion: 1 }, jwtSecret, { expiresIn: '1h' });

    const app = express();
    app.use(express.json());
    app.use('/api/sync', syncRouter);

    // Wire singleton publisher pool cleanly for route tests
    const prevSingletonPool = publisherSingleton._pool;
    publisherSingleton.setPool(pool);

    try {
      await runAsyncTest('A2-05.1: /api/sync/blocked & /blocked/requeue enforce 401/403 auth, omit PII, and reject invalid/wildcard/missing targets', async () => {
        await pool.query('TRUNCATE sync_outbox, activities RESTART IDENTITY CASCADE');

        const blockedTicket = crypto.randomUUID();
        const deliveredTicket = crypto.randomUUID();
        const pendingTicket = crypto.randomUUID();

        const { rows: [blkRow] } = await pool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('tickets', $1, 'INSERT', $2::jsonb)
           RETURNING id, operation_id, entity_type, entity_id, operation, payload, created_at`,
          [blockedTicket, JSON.stringify({ id: blockedTicket, ticket_number: 'BLK1', patient_phone: '+923001234567', patient_name: 'Secret Patient' })]
        );
        const { rows: [delRow] } = await pool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('tickets', $1, 'INSERT', $2::jsonb)
           RETURNING id, operation_id`,
          [deliveredTicket, JSON.stringify({ id: deliveredTicket, ticket_number: 'DEL1' })]
        );
        const { rows: [penRow] } = await pool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('tickets', $1, 'INSERT', $2::jsonb)
           RETURNING id, operation_id`,
          [pendingTicket, JSON.stringify({ id: pendingTicket, ticket_number: 'PEN1' })]
        );

        await pool.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, last_error)
           VALUES
             ($1, $2, 'blocked', 10, 'Cloud 422 Quarantine: failed with key inst_live_secret12345678901234567890'),
             ($3, $4, 'delivered', 1, NULL)`,
          [blkRow.id, blkRow.operation_id, delRow.id, delRow.operation_id]
        );

        // Auth enforcement
        const r401List = await makeHttpRequest(app, 'GET', '/api/sync/blocked');
        assert.strictEqual(r401List.status, 401);
        const r403List = await makeHttpRequest(app, 'GET', '/api/sync/blocked', { Authorization: `Bearer ${staffJwt}` });
        assert.strictEqual(r403List.status, 403);
        const r401Requeue = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', {}, { outboxId: blkRow.id });
        assert.strictEqual(r401Requeue.status, 401);
        const r403Requeue = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${staffJwt}` }, { outboxId: blkRow.id });
        assert.strictEqual(r403Requeue.status, 403);

        // Admin blocked list returns metadata without raw payload/PII/secrets
        const rList = await makeHttpRequest(app, 'GET', '/api/sync/blocked', { Authorization: `Bearer ${adminJwt}` });
        assert.strictEqual(rList.status, 200);
        assert.strictEqual(rList.body.total, 1);
        assert.strictEqual(rList.body.items[0].outboxId, Number(blkRow.id));
        const serializedList = JSON.stringify(rList.body);
        assert.strictEqual(serializedList.includes('Secret Patient'), false, 'Blocked list must not expose raw payload PII');
        assert.strictEqual(serializedList.includes('+923001234567'), false, 'Blocked list must not expose patient phone');
        assert.strictEqual(serializedList.includes('inst_live_secret123456'), false, 'Blocked list must redact secret strings');

        // Reject missing / wildcard / invalid identifiers -> 400
        for (const badBody of [{}, { outboxIds: [] }, { all: true }, { outboxId: '*' }, { operationId: 'not-a-uuid' }]) {
          const rBad = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, badBody);
          assert.strictEqual(rBad.status, 400, `Expected 400 for body ${JSON.stringify(badBody)}, got ${rBad.status}`);
        }

        // Reject non-existent outboxId -> 404
        const rMissing = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, { outboxId: 9999999 });
        assert.strictEqual(rMissing.status, 404);

        // Reject non-blocked (delivered or never-blocked pending) -> 409
        const rDel = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, { outboxId: delRow.id });
        assert.strictEqual(rDel.status, 409);
        const rPen = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, { outboxId: penRow.id });
        assert.strictEqual(rPen.status, 409);

        // Valid admin requeue by outboxId -> 200
        const rOk = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, { outboxId: blkRow.id });
        assert.strictEqual(rOk.status, 200);
        assert.strictEqual(rOk.body.requeuedCount, 1);

        // Verify delivery state reset ONLY on head_office_sync_delivery while sync_outbox remained immutable
        const { rows: [afterDelivery] } = await pool.query(
          `SELECT status, attempts, last_error, next_retry_at FROM head_office_sync_delivery WHERE outbox_id = $1`,
          [blkRow.id]
        );
        assert.strictEqual(afterDelivery.status, 'pending');
        assert.strictEqual(afterDelivery.attempts, 0);
        assert.strictEqual(afterDelivery.last_error, null);
        assert.ok(afterDelivery.next_retry_at !== null);

        const { rows: [afterOutbox] } = await pool.query(
          `SELECT id, operation_id, entity_type, entity_id, operation, payload, created_at FROM sync_outbox WHERE id = $1`,
          [blkRow.id]
        );
        assert.deepStrictEqual(afterOutbox.payload, blkRow.payload, 'sync_outbox payload must stay untouched');
        assert.strictEqual(String(afterOutbox.created_at), String(blkRow.created_at), 'sync_outbox created_at must stay untouched');

        // Verify auditable record in activities
        const { rows: auditRows } = await pool.query(
          `SELECT user_id, action, details, "user", metadata FROM activities WHERE action = 'HEAD_OFFICE_OUTBOX_BLOCKED_REQUEUE'`
        );
        assert.strictEqual(auditRows.length, 1);
        assert.strictEqual(auditRows[0].user_id, adminUser.id);
        assert.strictEqual(auditRows[0].user, adminUser.username);
        assert.deepStrictEqual(auditRows[0].metadata.outboxIds, [Number(blkRow.id)]);

        // Re-running requeue on the now-pending row fails cleanly with 409 and no duplicate audit entry
        const rRepeat = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, { outboxId: blkRow.id });
        assert.strictEqual(rRepeat.status, 409);
        const { rows: auditAfter } = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM activities WHERE action = 'HEAD_OFFICE_OUTBOX_BLOCKED_REQUEUE'`
        );
        assert.strictEqual(auditAfter[0].cnt, 1);

        // Multi-event explicit batch recovery using outboxIds + status count check
        const blk2 = crypto.randomUUID();
        const blk3 = crypto.randomUUID();
        const { rows: [b2, b3] } = await pool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('tickets', $1, 'INSERT', '{}'::jsonb), ('tickets', $2, 'INSERT', '{}'::jsonb)
           RETURNING id, operation_id`,
          [blk2, blk3]
        );
        await pool.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, last_error)
           VALUES ($1, $2, 'blocked', 10, 'PII 2'), ($3, $4, 'blocked', 10, 'PII 3')`,
          [b2.id, b2.operation_id, b3.id, b3.operation_id]
        );
        const rStatusBefore = await makeHttpRequest(app, 'GET', '/api/sync/status', { Authorization: `Bearer ${adminJwt}` });
        assert.strictEqual(rStatusBefore.status, 200);
        assert.strictEqual(rStatusBefore.body.blockedCount, 2);

        const rBatchRequeue = await makeHttpRequest(app, 'POST', '/api/sync/blocked/requeue', { Authorization: `Bearer ${adminJwt}` }, { outboxIds: [Number(b2.id), Number(b3.id)] });
        assert.strictEqual(rBatchRequeue.status, 200);
        assert.strictEqual(rBatchRequeue.body.requeuedCount, 2);
      });

      await runAsyncTest('A2-05.2: Requeue transaction rolls back cleanly if activities audit insert fails', async () => {
        await pool.query('TRUNCATE sync_outbox, activities RESTART IDENTITY CASCADE');
        const rollbackTicket = crypto.randomUUID();
        const { rows: [rbRow] } = await pool.query(
          `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
           VALUES ('tickets', $1, 'INSERT', '{"id":"rb"}'::jsonb)
           RETURNING id, operation_id`,
          [rollbackTicket]
        );
        await pool.query(
          `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, last_error)
           VALUES ($1, $2, 'blocked', 10, 'PII blocked')`,
          [rbRow.id, rbRow.operation_id]
        );

        // Wrap pool.connect to force failure on INSERT INTO activities inside the same transaction
        const failingPool = {
          async connect() {
            const client = await pool.connect();
            const origQuery = client.query.bind(client);
            const origRelease = client.release.bind(client);
            client.query = (sql, params) => {
              if (typeof sql === 'string' && sql.includes('INSERT INTO activities')) {
                return Promise.reject(new Error('Simulated audit log failure'));
              }
              return origQuery(sql, params);
            };
            client.release = (...args) => {
              client.query = origQuery;
              client.release = origRelease;
              return origRelease(...args);
            };
            return client;
          }
        };

        const pub = new HeadOfficeSyncPublisher({ pool: failingPool });
        await assert.rejects(
          () => pub.requeueBlockedEvents({ operationId: rbRow.operation_id, adminUser }),
          /Simulated audit log failure/
        );

        const { rows: [stillBlocked] } = await pool.query(
          `SELECT status, attempts FROM head_office_sync_delivery WHERE outbox_id = $1`,
          [rbRow.id]
        );
        assert.strictEqual(stillBlocked.status, 'blocked', 'Rollback must preserve blocked status on audit error');
        assert.strictEqual(stillBlocked.attempts, 10, 'Rollback must preserve original attempts count');
      });
    } finally {
      publisherSingleton.setPool(prevSingletonPool);
    }

    // ========================================================================
    // GROUP A2-06: Delivery Counter Idempotency
    // ========================================================================
    console.log('\n[Group A2-06: Delivery Counter Idempotency]');

    await runAsyncTest('A2-06.1: total_delivered_events increments once per logical outbox_id across duplicates, retries, and restarts', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      await pool.query('UPDATE head_office_sync_progress SET last_delivered_outbox_id = 0, total_delivered_events = 0 WHERE id = 1');

      const { rows } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES
           ('tickets', gen_random_uuid(), 'INSERT', '{}'::jsonb),
           ('tickets', gen_random_uuid(), 'INSERT', '{}'::jsonb),
           ('tickets', gen_random_uuid(), 'INSERT', '{}'::jsonb),
           ('tickets', gen_random_uuid(), 'INSERT', '{}'::jsonb)
         RETURNING id, operation_id`
      );
      const [r1, r2, r3, r4] = rows;

      // Simulate r2 having prior retry attempts before eventual delivery
      await pool.query(
        `INSERT INTO head_office_sync_delivery (outbox_id, operation_id, status, attempts, last_error)
         VALUES ($1, $2, 'pending', 3, 'Previous transient timeout')`,
        [r2.id, r2.operation_id]
      );

      const pub1 = new HeadOfficeSyncPublisher({ pool });
      const c1 = await pub1.markEventsDelivered([
        { outbox_id: r1.id, operation_id: r1.operation_id },
        { outbox_id: r2.id, operation_id: r2.operation_id },
        { outbox_id: r2.id, operation_id: r2.operation_id }, // duplicate in same call!
        { outbox_id: r3.id, operation_id: r3.operation_id }
      ]);
      assert.strictEqual(c1, 3, 'First delivery of 3 unique rows (+1 duplicate) must return 3');

      const { rows: [prog1] } = await pool.query(`SELECT last_delivered_outbox_id, total_delivered_events FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(Number(prog1.total_delivered_events), 3);
      assert.strictEqual(Number(prog1.last_delivered_outbox_id), Number(r3.id));

      // Repeat delivery ack + brand new restarted publisher instance acknowledging [r1, r2, r3, r4]
      const pubRestarted = new HeadOfficeSyncPublisher({ pool });
      const c2 = await pubRestarted.markEventsDelivered([
        { outbox_id: r1.id, operation_id: r1.operation_id },
        { outbox_id: r2.id, operation_id: r2.operation_id },
        { outbox_id: r3.id, operation_id: r3.operation_id },
        { outbox_id: r4.id, operation_id: r4.operation_id }
      ]);
      assert.strictEqual(c2, 1, 'Restarted publisher re-acking r1..r3 + new r4 must count only r4 (+1)');

      const { rows: [prog2] } = await pool.query(`SELECT last_delivered_outbox_id, total_delivered_events FROM head_office_sync_progress WHERE id = 1`);
      assert.strictEqual(Number(prog2.total_delivered_events), 4, 'total_delivered_events must stay strictly 4');
      assert.strictEqual(Number(prog2.last_delivered_outbox_id), Number(r4.id));

      const { rows: [r2Row] } = await pool.query(`SELECT attempts, status FROM head_office_sync_delivery WHERE outbox_id = $1`, [r2.id]);
      assert.strictEqual(r2Row.status, 'delivered');
      assert.strictEqual(r2Row.attempts, 3, 'Prior attempts history should remain intact on delivery');
    });

    // ========================================================================
    // GROUP A2-07: Graceful Publisher Shutdown & Server Integration
    // ========================================================================
    console.log('\n[Group A2-07: Graceful Publisher Shutdown & Server Integration]');

    await runAsyncTest('A2-07.1: shutdown() drains bounded in-flight delivery before resolution, is idempotent, and supports restart', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const tId = crypto.randomUUID();
      const { rows: [row] } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'INSERT', $2::jsonb)
         RETURNING id, operation_id`,
        [tId, JSON.stringify({ id: tId, ticket_number: 'SD01', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })]
      );

      const pub = new HeadOfficeSyncPublisher({ pool });
      pub._isOnline = true;
      pub.isConfigured = () => true;
      const origGetCreds = branchVault.getCredentials;
      branchVault.getCredentials = () => testCreds;

      let resolvePost;
      let signalPostInFlight;
      const postInFlight = new Promise((r) => { signalPostInFlight = r; });
      pub._postBatchToEndpoint = (_creds, batch) => {
        if (batch.length === 0) return Promise.resolve({ statusCode: 200, body: { success: true } });
        return new Promise((resolve) => {
          resolvePost = () => resolve({ statusCode: 200, body: { success: true, accepted_ids: batch.map((e) => e.event_id) } });
          signalPostInFlight();
        });
      };

      try {
        const syncPromise = pub.syncOnce();
        // Shut down only once the batch POST is actually in flight (a fixed delay raced under load).
        await Promise.race([
          postInFlight,
          new Promise((_, reject) => setTimeout(() => reject(new Error('syncOnce() never issued the batch POST within 15s')), 15000).unref())
        ]);

        const s1 = pub.shutdown({ drainTimeoutMs: 1500 });
        const s2 = pub.shutdown({ drainTimeoutMs: 1500 });
        assert.strictEqual(s1, s2, 'Concurrent shutdown calls must reuse the same promise cleanly');

        // Complete slow HTTP batch mid-shutdown
        setTimeout(() => resolvePost(), 40);
        const shutdownRes = await s1;
        await syncPromise;

        assert.strictEqual(shutdownRes.status, 'drained');
        assert.strictEqual(shutdownRes.drained, true);
        assert.strictEqual(pub._syncTimer, null);
        assert.strictEqual(pub._probeTimer, null);

        const { rows: [dRow] } = await pool.query(
          `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
          [row.id]
        );
        assert.strictEqual(dRow.status, 'delivered', 'In-flight ack during bounded drain must commit before pool close');

        // Verify clean restart after shutdown
        pub.start(5000);
        assert.notStrictEqual(pub._syncTimer, null, 'start() after shutdown must re-enable sync timer');
        assert.notStrictEqual(pub._probeTimer, null, 'start() after shutdown must re-enable probe timer');
        await pub.shutdown({ drainTimeoutMs: 500 });
      } finally {
        branchVault.getCredentials = origGetCreds;
      }
    });

    await runAsyncTest('A2-07.2: shutdown() timeout never falsely marks unacknowledged event as delivered', async () => {
      await pool.query('TRUNCATE sync_outbox RESTART IDENTITY CASCADE');
      const tId = crypto.randomUUID();
      const { rows: [row] } = await pool.query(
        `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload)
         VALUES ('tickets', $1, 'INSERT', $2::jsonb)
         RETURNING id`,
        [tId, JSON.stringify({ id: tId, ticket_number: 'TO01', department_id: dept.id, department_name: 'Cardiology', status: 'waiting', created_at: new Date().toISOString() })]
      );

      const pub = new HeadOfficeSyncPublisher({ pool });
      let unblockHungHttp;
      pub._postBatchToEndpoint = () => new Promise((resolve) => {
        unblockHungHttp = () => resolve({ statusCode: 500, body: { error: 'aborted' } });
      });

      const pendingSync = pub.syncOnce(25, testCreds);
      await new Promise((r) => setTimeout(r, 20));

      const res = await pub.shutdown({ drainTimeoutMs: 60 });
      assert.strictEqual(res.status, 'timed_out');
      assert.strictEqual(res.drained, false);

      const { rows } = await pool.query(
        `SELECT status FROM head_office_sync_delivery WHERE outbox_id = $1`,
        [row.id]
      );
      assert.ok(rows.length === 0 || rows[0].status !== 'delivered', 'Timed-out unacknowledged row must NEVER be marked delivered');

      if (unblockHungHttp) unblockHungHttp();
      await pendingSync;
    });

    await runAsyncTest('A2-07.3: Live backend/server.js handleShutdown drains publisher BEFORE dbManager.close() and honors QMS_DISABLE_CLOUD_SYNC=1 pause', async () => {
      const serverRuntime = path.join(tmpRoot, 'server-e2e-runtime');
      fs.mkdirSync(serverRuntime, { recursive: true });
      fs.writeFileSync(path.join(serverRuntime, '.env'), 'QMS_DISABLE_CLOUD_SYNC=1\n', 'utf8');

      // Ensure pause mode code path in server.js contains zero proactive checkConnectivity() calls
      const serverCode = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
      const pauseIdx = serverCode.indexOf("if (process.env.QMS_DISABLE_CLOUD_SYNC === '1')");
      const elseIdx = serverCode.indexOf('else if (headOfficeSyncPublisher.isConfigured())', pauseIdx);
      const pauseBranch = serverCode.slice(pauseIdx, elseIdx);
      assert.strictEqual(pauseBranch.includes('checkConnectivity'), false, 'server.js paused boot path must not invoke checkConnectivity()');

      const httpPort = await getFreePort();
      let cloudHitsWhilePaused = 0;
      const mockCloudSrv = http.createServer((_req, res) => {
        cloudHitsWhilePaused++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, accepted_ids: [] }));
      });
      await new Promise((r) => mockCloudSrv.listen(0, '127.0.0.1', r));
      const cloudPort = mockCloudSrv.address().port;

      const scriptPath = path.join(tmpRoot, 'server-shutdown-harness.js');
      fs.writeFileSync(scriptPath, `
        'use strict';
        const Module = require('module');
        const assert = require('assert');
        const branchVault = require(${JSON.stringify(path.join(ROOT, 'backend', 'services', 'branchVault.js'))});
        branchVault.resetCache();
        branchVault.saveCredentials({
          installationId: 'cccccccc-3333-4333-8333-333333333333',
          branchId: 'dddddddd-4444-4444-8444-444444444444',
          apiKey: 'inst_live_' + 'c'.repeat(32),
          endpoint: 'http://127.0.0.1:${cloudPort}/functions/v1/branch-sync-ingest'
        });
        const srvMod = require(${JSON.stringify(path.join(ROOT, 'backend', 'server.js'))});
        const dbManager = require(${JSON.stringify(path.join(ROOT, 'backend', 'config', 'database.js'))});

        const sequence = [];
        const pub = srvMod.headOfficeSyncPublisher;
        const origPubShutdown = pub.shutdown.bind(pub);
        pub.shutdown = async (opts) => {
          sequence.push('publisher.shutdown:start');
          const r = await origPubShutdown(opts);
          sequence.push('publisher.shutdown:end');
          return r;
        };
        const origDbClose = dbManager.close.bind(dbManager);
        dbManager.close = async () => {
          sequence.push('dbManager.close');
          return origDbClose();
        };

        const http = require('http');
        const waitForReadyAndShutdown = async () => {
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            const ready = await new Promise((resolve) => {
              const req = http.get('http://127.0.0.1:${httpPort}/api/health', { timeout: 1000 }, (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c; });
                res.on('end', () => {
                  try {
                    const body = JSON.parse(raw);
                    resolve(body && body.database === 'Connected');
                  } catch (_) {
                    resolve(false);
                  }
                });
              });
              req.on('error', () => resolve(false));
            });
            if (ready) break;
            await new Promise((r) => setTimeout(r, 150));
          }
          try {
            const p1 = srvMod.handleShutdown('SIGTERM', { exitOnComplete: false, drainTimeoutMs: 1000 });
            const p2 = srvMod.handleShutdown('SIGINT', { exitOnComplete: false, drainTimeoutMs: 1000 });
            assert.strictEqual(p1, p2, 'Repeated handleShutdown calls must be idempotent');
            await p1;
            console.log('HARNESS_SEQUENCE=' + JSON.stringify(sequence));
            process.exit(0);
          } catch (err) {
            console.error(err);
            process.exit(1);
          }
        };
        setTimeout(waitForReadyAndShutdown, 300);
      `, 'utf8');

      try {
        const res = execFileSync(process.execPath, [scriptPath], {
          cwd: path.join(ROOT, 'backend'),
          env: {
            ...process.env,
            NODE_ENV: 'test',
            QMS_LAHORE_DEV: '1',
            QMS_RUNTIME_ROOT: serverRuntime,
            PORT: String(httpPort),
            HOST: '127.0.0.1',
            LOCAL_PG_HOST: '127.0.0.1',
            LOCAL_PG_PORT: String(pgCluster.port),
            LOCAL_PG_DATABASE: 'hospital_qms_lahore_dev',
            LOCAL_PG_USER: 'postgres',
            LOCAL_PG_PASSWORD: '',
            QMS_DISABLE_CLOUD_SYNC: '1',
            QMS_ALLOW_HTTP_HEAD_OFFICE: '1',
            HEADLESS: '1'
          },
          encoding: 'utf8',
          timeout: 25000,
          windowsHide: true
        });

        const match = res.match(/HARNESS_SEQUENCE=(\[.*\])/);
        assert.ok(match, `Expected HARNESS_SEQUENCE output from server harness, got:\n${res}`);
        const seq = JSON.parse(match[1]);
        const pubEndIdx = seq.indexOf('publisher.shutdown:end');
        const dbCloseIdx = seq.indexOf('dbManager.close');
        assert.ok(pubEndIdx !== -1 && dbCloseIdx !== -1, `Missing shutdown steps in ${JSON.stringify(seq)}`);
        assert.ok(pubEndIdx < dbCloseIdx, `Publisher shutdown must finish before dbManager.close(), got ${JSON.stringify(seq)}`);
        assert.strictEqual(cloudHitsWhilePaused, 0, 'Booting server.js with QMS_DISABLE_CLOUD_SYNC=1 must issue ZERO cloud requests');
      } finally {
        await new Promise((r) => mockCloudSrv.close(r));
      }
    });
  } finally {
    if (pgCluster) {
      await pgCluster.stop();
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  }

  console.log('\n====================================================================');
  console.log(`  STAGE A2 RELIABILITY SUITE COMPLETE: ${passed} PASSED, ${failed} FAILED`);
  console.log('====================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL STAGE A2 TEST ERROR:', err);
  process.exit(1);
});
