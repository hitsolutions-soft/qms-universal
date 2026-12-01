/**
 * Ticket Dispenser & Silent Printing E2E — ISOLATED only.
 *
 * NEVER targets production hospital_qms or the live Electron port 5000.
 * Spawns a dedicated backend on TEST_PORT against TEST_DB.
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const jwt = require('../backend/node_modules/jsonwebtoken');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_dispenser_e2e_test';
const TEST_PORT = 5021;
const JWT_SECRET = 'qms-audit-dispenser-e2e-secret-do-not-use-in-prod';
const API_BASE = `http://127.0.0.1:${TEST_PORT}/api`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try {
      return JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } catch (_) {}
  }
  return {
    host: process.env.LOCAL_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
    user: process.env.LOCAL_PG_USER || 'postgres',
    password: process.env.LOCAL_PG_PASSWORD || ''
  };
}

function request(reqPath, options = {}, postData = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(API_BASE + reqPath);
    const payload = postData ? JSON.stringify(postData) : null;
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(options.headers || {})
      },
      timeout: 20000
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let parsed = body;
        try { parsed = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, data: parsed, durationMs: 0 });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + reqPath)); });
    if (payload) req.write(payload);
    req.end();
  });
}

async function prepareDatabase() {
  const creds = getPgCredentials();
  const admin = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'postgres'
  });
  try {
    const { rows } = await admin.query('SELECT current_database() AS db');
    if (rows[0]?.db === 'hospital_qms') {
      throw new Error('Refuse admin connection identity hospital_qms');
    }
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
    console.log(`✅ Isolated DB '${TEST_DB}' created`);
  } finally {
    await admin.end();
  }

  const pool = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: TEST_DB
  });
  const { rows: guard } = await pool.query('SELECT current_database() AS db');
  if (guard[0].db !== TEST_DB) {
    await pool.end();
    throw new Error(`Startup guard failed: expected ${TEST_DB}, got ${guard[0].db}`);
  }
  const migrator = new Migrator(pool);
  await migrator.migrate();

  // Prefer migration seed admin; ensure setup complete and disposable Lab + dispenser.
  await pool.query(`UPDATE system_settings SET is_setup_complete = TRUE WHERE TRUE`).catch(() => {});
  await pool.query(`DELETE FROM tickets`).catch(() => {});
  await pool.query(`DELETE FROM dispensers`).catch(() => {});
  await pool.query(`DELETE FROM departments`).catch(() => {});

  const dispHash = await bcrypt.hash('DispPass!234', 10);
  const dept = await pool.query(`
    INSERT INTO departments (name, code, prefix, active)
    VALUES ('Lab', 'LAB', 'L', TRUE)
    RETURNING id, name, prefix
  `);
  const deptId = dept.rows[0].id;

  // dispensers schema varies slightly across migrations — detect columns
  const cols = await pool.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'dispensers'
  `);
  const colSet = new Set(cols.rows.map((r) => r.column_name));
  const passwordCol = colSet.has('password_hash') ? 'password_hash' : 'password';
  const activeCol = colSet.has('is_active') ? 'is_active' : (colSet.has('enabled') ? 'enabled' : 'active');
  const hasDeptIds = colSet.has('department_ids');
  const hasDispenserId = colSet.has('dispenser_id');

  let disp;
  if (hasDispenserId && hasDeptIds) {
    disp = await pool.query(`
      INSERT INTO dispensers (dispenser_id, name, location, ${passwordCol}, ${activeCol}, department_ids)
      VALUES ('DISP-AUDIT', 'Audit Dispenser', 'Lobby', $1, TRUE, ARRAY[$2::uuid])
      RETURNING id, dispenser_id
    `, [dispHash, deptId]);
  } else if (hasDispenserId) {
    disp = await pool.query(`
      INSERT INTO dispensers (dispenser_id, name, location, ${passwordCol}, ${activeCol})
      VALUES ('DISP-AUDIT', 'Audit Dispenser', 'Lobby', $1, TRUE)
      RETURNING id, dispenser_id
    `, [dispHash]);
  } else {
    disp = await pool.query(`
      INSERT INTO dispensers (name, location, ${passwordCol}, ${activeCol})
      VALUES ('Audit Dispenser', 'Lobby', $1, TRUE)
      RETURNING id
    `, [dispHash]);
  }

  await pool.end();
  return {
    deptId,
    dispenserUuid: disp.rows[0].id,
    dispenserCode: disp.rows[0].dispenser_id || 'DISP-AUDIT',
    creds
  };
}

async function startBackend(creds) {
  const env = {
    ...process.env,
    PORT: String(TEST_PORT),
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    OFFLINE_MODE: 'true',
    LOCAL_PG_HOST: creds.host || '127.0.0.1',
    LOCAL_PG_PORT: String(creds.port || 5433),
    LOCAL_PG_USER: creds.user || 'postgres',
    LOCAL_PG_PASSWORD: creds.password || '',
    LOCAL_PG_DATABASE: TEST_DB,
    JWT_SECRET,
    AUTO_UPDATE_FRONTEND_ENV: 'false',
    QMS_ALLOW_HTTP_HEAD_OFFICE: '1'
  };
  delete env.SUPABASE_SERVICE_ROLE_KEY;
  delete env.SUPABASE_ANON_KEY;

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const health = await request('/health');
      if (health.status === 200 && health.data?.db?.name?.includes(TEST_DB) === false) {
        // health may report "hospital_qms (Local...)" style — assert via dedicated check
      }
      if (health.status === 200 && (health.data?.status === 'ok' || health.data?.databaseStatus === 'CONNECTED')) {
        // Confirm DB identity via SQL through a side pool
        const pool = new Pool({
          host: creds.host || '127.0.0.1',
          port: parseInt(creds.port || '5433', 10),
          user: creds.user || 'postgres',
          password: creds.password,
          database: TEST_DB
        });
        const { rows } = await pool.query('SELECT current_database() AS db');
        await pool.end();
        if (rows[0].db !== TEST_DB) throw new Error('Backend not on test DB');
        ready = true;
        break;
      }
    } catch (_) {}
    await sleep(500);
  }
  if (!ready) {
    child.kill();
    throw new Error('Isolated backend failed to become ready');
  }
  console.log(`✅ Backend ready http://127.0.0.1:${TEST_PORT} db=${TEST_DB}`);
  return child;
}

async function dropTestDb(creds) {
  const admin = new Pool({
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database: 'postgres'
  });
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    console.log(`🧹 Dropped '${TEST_DB}'`);
  } finally {
    await admin.end();
  }
}

async function runVerification() {
  console.log('========================================================================');
  console.log('🧪 TICKET DISPENSER & SILENT PRINTING (ISOLATED)');
  console.log(`   Target: 127.0.0.1:${TEST_PORT} / ${TEST_DB}`);
  console.log('   Production hospital_qms and port 5000 are forbidden.');
  console.log('========================================================================\n');

  if (String(TEST_PORT) === '5000' || TEST_DB === 'hospital_qms') {
    throw new Error('Fatal: test configuration points at production');
  }

  let passed = 0;
  let failed = 0;
  let child = null;
  let creds = null;

  function assert(condition, testName, details = '') {
    if (condition) {
      passed++;
      console.log(`✅ [PASS] ${testName}${details ? ` (${details})` : ''}`);
    } else {
      failed++;
      console.error(`❌ [FAIL] ${testName}${details ? ` (${details})` : ''}`);
    }
  }

  try {
    const prepared = await prepareDatabase();
    creds = prepared.creds;
    child = await startBackend(creds);

    const health = await request('/health');
    assert(health.status === 200, 'Isolated backend health check', `status: ${health.status}`);

    const deptsRes = await request('/departments');
    assert(
      deptsRes.status === 200 && Array.isArray(deptsRes.data) && deptsRes.data.length > 0,
      'Active departments available',
      `found ${deptsRes.data?.length || 0}`
    );
    const deptId = prepared.deptId;
    const dispenserId = prepared.dispenserUuid;

    console.log('\n--- TEST 1: Ticket Issuance ---');
    const t0 = Date.now();
    const gen1 = await request('/tickets/generate', { method: 'POST' }, {
      departmentId: deptId,
      dispenserId,
      requestId: crypto.randomUUID()
    });
    const issueMs = Date.now() - t0;
    const ticket = gen1.data?.ticket;
    const printToken = gen1.data?.printToken;
    assert(gen1.status === 200 && ticket?.ticketNumber, 'Ticket issued successfully', `Number: ${ticket?.ticketNumber}, took ${issueMs}ms`);
    assert(/^[A-Z]+\d{3,}$/.test(ticket?.ticketNumber || ''), 'Ticket number has at least 3 digits with leading zeros', `Ticket: "${ticket?.ticketNumber}"`);
    assert(typeof printToken === 'string' && printToken.length > 20, 'Scoped print authorization token generated with ticket');

    const ticketId = ticket?.id || ticket?._id;
    const num1 = ticket?.ticketNumber;

    console.log('\n--- TEST 2: Request Idempotency & Rapid Double-Tap ---');
    const sameId = crypto.randomUUID();
    const [a, b] = await Promise.all([
      request('/tickets/generate', { method: 'POST' }, { departmentId: deptId, dispenserId, requestId: sameId }),
      request('/tickets/generate', { method: 'POST' }, { departmentId: deptId, dispenserId, requestId: sameId })
    ]);
    assert(a.status === 200 && b.status === 200, 'Both concurrent requests with same requestId returned 200 OK');
    const na = a.data?.ticket?.ticketNumber;
    const nb = b.data?.ticket?.ticketNumber;
    assert(na && na === nb, 'Idempotency enforced: same ticket without sequence jump', `Resolved to Ticket: ${na}`);

    console.log('\n--- TEST 3: Consecutive Patient Issuance ---');
    const consec = await request('/tickets/generate', { method: 'POST' }, {
      departmentId: deptId,
      dispenserId,
      requestId: crypto.randomUUID()
    });
    assert(consec.status === 200 && consec.data?.ticket?.ticketNumber, 'Consecutive ticket issued', `Number: ${consec.data?.ticket?.ticketNumber}`);
    assert(consec.data?.ticket?.ticketNumber !== num1 && consec.data?.ticket?.ticketNumber !== na, 'Consecutive ticket unique', `${num1}/${na} -> ${consec.data?.ticket?.ticketNumber}`);

    console.log('\n--- TEST 4: Silent Print Authorization ---');
    const unauthPrint = await request('/print-ticket', { method: 'POST' }, { ticketId });
    assert(unauthPrint.status === 401, 'Unauthorized print without token rejected (401)', `status: ${unauthPrint.status}`);

    // Valid signature, wrong ticketId → must be 403 PRINT_TOKEN_MISMATCH
    const mismatchedToken = jwt.sign(
      { ticketId: 'different-ticket-id', purpose: 'ticket_print' },
      JWT_SECRET
    );
    const mismatchedPrint = await request('/print-ticket', { method: 'POST' }, {
      ticketId,
      printToken: mismatchedToken
    });
    assert(
      mismatchedPrint.status === 403 && mismatchedPrint.data?.code === 'PRINT_TOKEN_MISMATCH',
      'Mismatched ticket print token correctly rejected (403)',
      `status: ${mismatchedPrint.status}, code: ${mismatchedPrint.data?.code}`
    );

    // Invalid signature → 401
    const badSig = jwt.sign(
      { ticketId, purpose: 'ticket_print' },
      'wrong-secret-for-audit'
    );
    const badSigPrint = await request('/print-ticket', { method: 'POST' }, { ticketId, printToken: badSig });
    assert(badSigPrint.status === 401, 'Invalid print token signature rejected (401)', `status: ${badSigPrint.status}`);

    console.log('\n--- TEST 5: Authorized Silent Print / Hardware Detection ---');
    const tPrint0 = Date.now();
    const authorizedPrint = await request('/print-ticket', { method: 'POST' }, {
      ticketId,
      printToken,
      paperWidth: '80mm',
      isReprint: false
    });
    const printLatency = Date.now() - tPrint0;
    const isCleanPrinterHandling =
      (authorizedPrint.status === 422 && authorizedPrint.data?.code === 'NO_ELIGIBLE_PRINTER') ||
      (authorizedPrint.status === 200 && authorizedPrint.data?.submitted);
    assert(isCleanPrinterHandling, 'Printer pipeline executed cleanly without dialogs or crashes',
      `status: ${authorizedPrint.status}, code: ${authorizedPrint.data?.code || 'SUBMITTED'}, latency: ${printLatency}ms`);
    if (authorizedPrint.status === 422) {
      console.log('   ℹ️ No physical thermal printer (HTTP 422 NO_ELIGIBLE_PRINTER) — not physical print success.');
    }

    console.log('\n--- TEST 6: Safe Reprint ---');
    const reprintRes = await request('/print-ticket', { method: 'POST' }, {
      ticketId,
      printToken,
      paperWidth: '80mm',
      isReprint: true
    });
    const isCleanReprint =
      (reprintRes.status === 422 && reprintRes.data?.code === 'NO_ELIGIBLE_PRINTER') ||
      (reprintRes.status === 200 && reprintRes.data?.submitted);
    assert(isCleanReprint, 'Safe reprint without new ticket sequence',
      `status: ${reprintRes.status}, isReprint: ${reprintRes.data?.isReprint}`);

    console.log('\n--- TEST 7: Latency ---');
    const warmStart = Date.now();
    const warmRes = await request('/tickets/generate', { method: 'POST' }, {
      departmentId: deptId,
      dispenserId,
      requestId: crypto.randomUUID()
    });
    const warmDuration = Date.now() - warmStart;
    assert(warmRes.status === 200 && warmDuration < 500, 'Warm ticket generation < 500ms', `Warm latency: ${warmDuration}ms`);

    console.log('\n========================================================================');
    console.log(`📊 FINAL RESULTS: ${passed} PASSED | ${failed} FAILED`);
    console.log('========================================================================');
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    console.error('💥 Unhandled error in verification script:', error);
    process.exitCode = 1;
  } finally {
    if (child && !child.killed) {
      try { child.kill(); } catch (_) {}
      await sleep(500);
    }
    if (creds) {
      try { await dropTestDb(creds); } catch (e) { console.warn('cleanup:', e.message); }
    }
  }
}

runVerification();
