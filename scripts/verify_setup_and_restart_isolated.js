/**
 * Isolated: (1) first-run setup security on blank DB
 *            (2) backend restart mid-queue preserves called ticket, no duplicate issue
 *
 * Setup token via QMS_SETUP_TOKEN_PATH (scratch file) — does not touch ProgramData ACLs.
 * Does NOT touch hospital_qms tickets or production queue data.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const Migrator = require('../backend/db/migrator');
const crypto = require('crypto');

const TEST_DB = 'hospital_qms_setup_restart_test';
const TEST_PORT = 5034;
const JWT_SECRET = 'setup-restart-secret';
const TOKEN_PATH = path.join(__dirname, '..', 'scratch', 'setup_restart', 'setup-token.txt');
const TOKEN_BACKUP = path.join(__dirname, '..', 'scratch', 'setup_restart', 'token_backup.txt');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function getCreds() {
  return JSON.parse(fs.readFileSync(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'), 'utf8'));
}
function httpJson(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port: TEST_PORT, path: p, method,
      headers: { 'Content-Type': 'application/json', ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      timeout: 30000
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let j = d; try { j = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function startBackend(creds) {
  return spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_DATABASE: TEST_DB,
      LOCAL_PG_USER: creds.user,
      LOCAL_PG_PASSWORD: creds.password || '',
      NODE_ENV: 'test',
      JWT_SECRET,
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_SETUP_TOKEN_PATH: TOKEN_PATH
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function waitHealth(max = 80) {
  for (let i = 0; i < max; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status === 200) return h;
    } catch (_) {}
    await sleep(400);
  }
  throw new Error('health timeout');
}

(async () => {
  const results = [];
  const note = (id, result, evidence) => {
    results.push({ id, result, evidence });
    console.log(`  ${result === 'PASS' ? '✅' : result === 'FAIL' ? '❌' : '⚪'} [${result}] ${id}: ${evidence}`);
  };

  const testToken = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, testToken, 'utf8');

  let child;
  try {
    const creds = getCreds();
    const admin = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
    await admin.end();

    const pool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: TEST_DB });
    if ((await pool.query('SELECT current_database() AS n')).rows[0].n !== TEST_DB) throw new Error('guard');
    await new Migrator(pool).migrate();
    await pool.query(`DELETE FROM users`);
    await pool.query(`DELETE FROM tickets`).catch(() => {});
    await pool.query(`DELETE FROM counters`).catch(() => {});
    await pool.query(`DELETE FROM departments`).catch(() => {});
    // Mark setup incomplete
    const ss = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name='system_settings'`);
    const cols = ss.rows.map((r) => r.column_name);
    if (cols.includes('is_setup_complete')) {
      await pool.query(`UPDATE system_settings SET is_setup_complete = FALSE`);
      const cnt = await pool.query(`SELECT COUNT(*)::int AS n FROM system_settings`);
      if (cnt.rows[0].n === 0) {
        await pool.query(`INSERT INTO system_settings (hospital_name, is_setup_complete) VALUES ('Unset', FALSE)`);
      }
    }

    child = startBackend(creds);
    await waitHealth();

    const status1 = await httpJson('GET', '/api/settings/setup-status');
    note('SETUP-STATUS-INCOMPLETE',
      status1.status === 200 && (status1.body?.isSetupComplete === false || status1.body?.needsSetup === true || !status1.body?.hasAdmin)
        ? 'PASS' : 'FAIL',
      JSON.stringify(status1.body).slice(0, 220));

    const badSetup = await httpJson('POST', '/api/settings/complete-setup', {
      hospitalInfo: { hospitalName: 'Audit Setup Hospital' },
      adminAccount: { username: 'setupadmin', password: 'SetupAdmin#12345' },
      setupToken: 'wrong-token-zzzzzzzzzzzzzzzzzzzzzzzzzzzz'
    });
    note('SETUP-REJECT-BAD-TOKEN', badSetup.status === 401 || badSetup.status === 403 ? 'PASS' : 'FAIL',
      `status=${badSetup.status} ${JSON.stringify(badSetup.body).slice(0, 140)}`);

    const emptySetup = await httpJson('POST', '/api/settings/complete-setup', {
      hospitalInfo: { hospitalName: '' },
      adminAccount: { username: 'setupadmin', password: 'SetupAdmin#12345' },
      setupToken: testToken
    });
    note('SETUP-REJECT-EMPTY-HOSPITAL', emptySetup.status >= 400 ? 'PASS' : 'FAIL',
      `status=${emptySetup.status} ${JSON.stringify(emptySetup.body).slice(0, 100)}`);

    const goodSetup = await httpJson('POST', '/api/settings/complete-setup', {
      hospitalInfo: { hospitalName: 'Audit Setup Hospital', city: 'Test City' },
      adminAccount: { username: 'setupadmin', password: 'SetupAdmin#12345', name: 'Setup Admin' },
      departments: [],
      counters: [],
      setupToken: testToken
    });
    note('SETUP-COMPLETE', goodSetup.status === 200 && (goodSetup.body?.success || goodSetup.body?.accessToken || goodSetup.body?.token) ? 'PASS' : 'FAIL',
      `status=${goodSetup.status} keys=${Object.keys(goodSetup.body || {}).join(',')} err=${goodSetup.body?.error || ''}`);

    const status2 = await httpJson('GET', '/api/settings/setup-status');
    note('SETUP-STATUS-COMPLETE', status2.body?.isSetupComplete || status2.body?.hasAdmin ? 'PASS' : 'FAIL',
      JSON.stringify(status2.body).slice(0, 180));

    const login = await httpJson('POST', '/api/auth/login', {
      username: 'setupadmin', password: 'SetupAdmin#12345', component: 'admin'
    });
    note('SETUP-ADMIN-LOGIN', login.status === 200 ? 'PASS' : 'FAIL', `status=${login.status}`);
    const auth = { Authorization: `Bearer ${login.body.token || login.body.accessToken}` };

    // Re-write scratch token to attempt replay after purge
    fs.writeFileSync(TOKEN_PATH, testToken, 'utf8');
    const replay = await httpJson('POST', '/api/settings/complete-setup', {
      hospitalInfo: { hospitalName: 'Hacked' },
      adminAccount: { username: 'hacker', password: 'Hacker#12345' },
      setupToken: testToken
    });
    note('SETUP-REPLAY-BLOCKED', replay.status >= 400 ? 'PASS' : 'FAIL', `status=${replay.status}`);

    let deptId, counterId;
    const dept = await httpJson('POST', '/api/departments', { name: 'OPD', code: 'OPD', prefix: 'O' }, auth);
    if (dept.status < 300) {
      deptId = dept.body?.id || dept.body?.department?.id;
    } else {
      deptId = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('OPD','OPD','O',TRUE) RETURNING id`)).rows[0].id;
    }
    const ctr = await httpJson('POST', '/api/counters', {
      name: 'Counter 1', counterNumber: 1, departmentId: deptId, username: 'c1'
    }, auth);
    if (ctr.status < 300) {
      counterId = ctr.body?.id || ctr.body?.counter?.id;
    } else {
      counterId = (await pool.query(
        `INSERT INTO counters (name,counter_number,department_id,status,enabled,username) VALUES ('C1',1,$1,'active',TRUE,'c1') RETURNING id`,
        [deptId]
      )).rows[0].id;
    }

    await httpJson('POST', '/api/tickets/generate', { departmentId: deptId, requestId: crypto.randomUUID() }, auth);
    const call1 = await httpJson('POST', `/api/counters/${counterId}/call-next`, {}, auth);
    note('PRE-RESTART-CALL', call1.status === 200 && call1.body?.ticket ? 'PASS' : 'FAIL',
      `ticket=${call1.body?.ticket?.ticketNumber || call1.body?.ticket?.ticket_number}`);

    const beforeRestart = await pool.query(
      `SELECT t.ticket_number, t.status, c.current_ticket_id, c.status AS cstatus
       FROM counters c LEFT JOIN tickets t ON t.id = c.current_ticket_id WHERE c.id=$1`,
      [counterId]
    );
    note('PRE-RESTART-DB', beforeRestart.rows[0]?.ticket_number ? 'PASS' : 'FAIL',
      JSON.stringify(beforeRestart.rows[0]));

    child.kill();
    await sleep(1200);

    child = startBackend(creds);
    await waitHealth();

    const dbAfter = await pool.query(
      `SELECT t.ticket_number, t.status, c.current_ticket_id IS NOT NULL AS has_current, c.status AS cstatus
       FROM counters c LEFT JOIN tickets t ON t.id = c.current_ticket_id WHERE c.id=$1`,
      [counterId]
    );
    note('POST-RESTART-STATE',
      dbAfter.rows[0]?.ticket_number === beforeRestart.rows[0]?.ticket_number &&
      (dbAfter.rows[0]?.status === 'called' || dbAfter.rows[0]?.status === 'serving' || dbAfter.rows[0]?.has_current)
        ? 'PASS' : 'FAIL',
      JSON.stringify(dbAfter.rows[0]));

    const reqId = crypto.randomUUID();
    const a = await httpJson('POST', '/api/tickets/generate', { departmentId: deptId, requestId: reqId }, auth);
    const b = await httpJson('POST', '/api/tickets/generate', { departmentId: deptId, requestId: reqId }, auth);
    const na = a.body?.ticket?.ticketNumber || a.body?.ticketNumber;
    const nb = b.body?.ticket?.ticketNumber || b.body?.ticketNumber;
    note('IDEMPOTENT-AFTER-RESTART', a.status === 200 && b.status === 200 && na && na === nb ? 'PASS' : 'FAIL',
      `${na} vs ${nb} statuses=${a.status}/${b.status}`);

    const c = await httpJson('POST', '/api/tickets/generate', { departmentId: deptId, requestId: crypto.randomUUID() }, auth);
    const nc = c.body?.ticket?.ticketNumber || c.body?.ticketNumber;
    note('DISTINCT-AFTER-RESTART', c.status === 200 && nc && nc !== na ? 'PASS' : 'FAIL', `${na} -> ${nc}`);

    await pool.end();
  } finally {
    try { if (child) child.kill(); } catch (_) {}
    try { if (fs.existsSync(TOKEN_PATH)) fs.unlinkSync(TOKEN_PATH); } catch (_) {}
  }

  const a2Creds = getCreds();
  const a2 = new Pool({ host: a2Creds.host, port: +a2Creds.port, user: a2Creds.user, password: a2Creds.password, database: 'postgres' });
  await a2.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await a2.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a2.end();

  const summary = {
    PASS: results.filter((r) => r.result === 'PASS').length,
    FAIL: results.filter((r) => r.result === 'FAIL').length,
    results
  };
  fs.mkdirSync(path.join(__dirname, '..', 'scratch', 'setup_restart'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'scratch', 'setup_restart', 'report.json'), JSON.stringify(summary, null, 2));
  console.log('SUMMARY', summary.PASS, 'PASS', summary.FAIL, 'FAIL');
  process.exit(summary.FAIL ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
