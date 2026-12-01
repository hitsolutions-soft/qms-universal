/**
 * Regression: transfer → immediate call-next must succeed (no 409 debounce mask).
 * Also verifies concurrent call-next cannot double-claim.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_xfer_immediate_test';
const TEST_PORT = 5032;
const JWT_SECRET = 'xfer-immediate-secret';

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
      timeout: 20000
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

(async () => {
  const creds = getCreds();
  const admin = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const pool = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: TEST_DB });
  if ((await pool.query('SELECT current_database() AS n')).rows[0].n !== TEST_DB) throw new Error('guard');
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('admin123', 10);
  await pool.query(`INSERT INTO users (username,password,role,is_active) VALUES ('admin',$1,'admin',TRUE) ON CONFLICT (username) DO UPDATE SET password=EXCLUDED.password`, [hash]);
  await pool.query('DELETE FROM tickets'); await pool.query('DELETE FROM counters'); await pool.query('DELETE FROM departments');
  const dA = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('OPD','OPD','A',TRUE) RETURNING id`)).rows[0];
  const dB = (await pool.query(`INSERT INTO departments (name,code,prefix,active) VALUES ('LAB','LAB','B',TRUE) RETURNING id`)).rows[0];
  const cA = (await pool.query(`INSERT INTO counters (name,counter_number,department_id,status,enabled,username) VALUES ('C1',1,$1,'active',TRUE,'op') RETURNING id`, [dA.id])).rows[0];

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..', 'backend'),
    env: {
      ...process.env, PORT: String(TEST_PORT), LOCAL_PG_HOST: creds.host || '127.0.0.1', LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_DATABASE: TEST_DB, LOCAL_PG_USER: creds.user, LOCAL_PG_PASSWORD: creds.password || '',
      NODE_ENV: 'test', JWT_SECRET, QMS_DISABLE_CLOUD_SYNC: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await httpJson('GET', '/api/health')).status === 200) break; } catch (_) {}
    await sleep(400);
  }
  const login = await httpJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123', component: 'admin' });
  const auth = { Authorization: `Bearer ${login.body.token || login.body.accessToken}` };

  const crypto = require('crypto');
  await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: crypto.randomUUID() }, auth);
  const call1 = await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth);
  const tr = await httpJson('POST', `/api/counters/${cA.id}/transfer`, { newDepartmentId: dB.id }, auth);
  // Transfer releases call-next lock; generate remaining waiter with unique requestId (avoid generate debounce 409)
  const gen2 = await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: crypto.randomUUID() }, auth);
  const call2 = await httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth); // 0ms delay — product must allow immediate call-next

  const db = await pool.query(`SELECT status, current_ticket_id FROM counters WHERE id=$1`, [cA.id]);
  console.log(JSON.stringify({
    call1: call1.status,
    transfer: tr.status,
    gen2: gen2.status,
    call2Immediate: { status: call2.status, code: call2.body?.code, ticket: call2.body?.ticket?.ticketNumber, error: call2.body?.error },
    db: db.rows[0]
  }, null, 2));

  // Concurrent duplicate claim prevention (after complete frees counter + clears call-next debounce)
  const st = await pool.query(`SELECT current_ticket_id FROM counters WHERE id=$1`, [cA.id]);
  if (st.rows[0].current_ticket_id) await httpJson('POST', `/api/counters/${cA.id}/complete`, {}, auth);
  await httpJson('POST', '/api/tickets/generate', { departmentId: dA.id, requestId: crypto.randomUUID() }, auth);
  await sleep(700); // past DEBOUNCE_WINDOW_MS so both requests compete on a free lock, not a stale debounce
  const [a, b] = await Promise.all([
    httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth),
    httpJson('POST', `/api/counters/${cA.id}/call-next`, {}, auth)
  ]);
  const tickets = [
    a.body?.ticket?.ticketNumber || a.body?.ticket?.ticket_number,
    b.body?.ticket?.ticketNumber || b.body?.ticket?.ticket_number
  ].filter(Boolean);
  const unique = new Set(tickets);
  console.log('concurrent', {
    a: a.status, b: b.status, tickets, uniqueClaims: unique.size,
    blocked: [a, b].some((r) => r.status === 409),
    aMsg: a.body?.message || a.body?.code || a.body?.error,
    bMsg: b.body?.message || b.body?.code || b.body?.error
  });

  // Accept concurrent: one success + one 409 OR both same ticket (idempotent)
  const concurrentOk =
    (a.status === 200 && b.status === 409) ||
    (b.status === 200 && a.status === 409) ||
    (a.status === 200 && b.status === 200 && a.body?.ticket?.ticketNumber === b.body?.ticket?.ticketNumber && unique.size === 1);

  const ok = call2.status === 200 && !!call2.body?.ticket?.ticketNumber && concurrentOk;
  console.log(ok ? '✅ TRANSFER→CALL-NEXT IMMEDIATE PASS' : '❌ FAIL');

  child.kill();
  await sleep(400);
  await pool.end();
  const a2 = new Pool({ host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres' });
  await a2.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
  await a2.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a2.end();
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
