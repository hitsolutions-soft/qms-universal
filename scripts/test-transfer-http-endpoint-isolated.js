#!/usr/bin/env node
/**
 * Direct HTTP tests for POST /api/counters/:id/transfer on isolated Peshawar only.
 * Covers auth rejection, number/id retention, destination queue, idempotent retry.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const WORKSPACE = path.resolve(__dirname, '..');
const RUNTIME = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
const CREDENTIALS = path.join(RUNTIME, 'credentials.json');
const ENV_FILE = path.join(RUNTIME, '.env');
const PORT = 5118;

function fail(msg) {
  console.error('❌ ' + msg);
  process.exit(1);
}

if (!fs.existsSync(CREDENTIALS)) fail('Missing isolated credentials');
const creds = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8'));
if (Number(creds.port) === 5433 || creds.database === 'hospital_qms') fail('Refusing Branch 1');

let passed = 0;
let failed = 0;
function assert(cond, name, detail = '') {
  if (cond) { passed += 1; console.log('  ✅ ' + name); }
  else { failed += 1; console.error('  ❌ ' + name + (detail ? ' — ' + detail : '')); }
}

function request(method, urlPath, body, token, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
      ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
    };
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: urlPath, method, headers, timeout: 15000,
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}

function waitHealth(timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await request('GET', '/api/health');
        if (r.status === 200) return resolve(r);
      } catch (_) {}
      if (Date.now() - start > timeoutMs) return reject(new Error('health timeout'));
      setTimeout(tick, 400);
    };
    tick();
  });
}

async function main() {
  console.log('\n🧪 Isolated HTTP transfer endpoint tests (port ' + PORT + ')\n');

  const env = { ...process.env };
  if (fs.existsSync(ENV_FILE)) {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      if (!line || line.trim().startsWith('#')) continue;
      const m = line.match(/^([^=]+)=(.*)$/);
      if (m) env[m[1]] = m[2];
    }
  }
  Object.assign(env, {
    PORT: String(PORT),
    HOST: '127.0.0.1',
    QMS_PESHAWAR_DEV: '1',
    QMS_RUNTIME_ROOT: RUNTIME,
    QMS_DISABLE_CLOUD_SYNC: '1',
    LOCAL_PG_HOST: creds.host,
    LOCAL_PG_PORT: String(creds.port),
    LOCAL_PG_DATABASE: creds.database,
    LOCAL_PG_USER: creds.user,
    LOCAL_PG_PASSWORD: creds.password,
    ELECTRON_RUN_AS_NODE: '',
  });

  const child = spawn(process.execPath, [path.join(WORKSPACE, 'backend', 'server.js')], {
    cwd: path.join(WORKSPACE, 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
  const bcrypt = require(path.join(WORKSPACE, 'backend', 'node_modules', 'bcryptjs'));
  const pool = new Pool({
    host: creds.host, port: Number(creds.port), database: creds.database,
    user: creds.user, password: creds.password,
  });

  const marker = crypto.randomBytes(3).toString('hex');
  const srcDeptId = crypto.randomUUID();
  const dstDeptId = crypto.randomUUID();
  const counterId = crypto.randomUUID();
  const ticketId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const issuedNumber = 'O1001';
  const username = `xfer_http_${marker}`;
  const password = 'XferHttpPass9!';
  const requestId = `req-xfer-http-${marker}`;

  try {
    await waitHealth();
    assert(true, 'Isolated backend health OK');

    const hash = await bcrypt.hash(password, 8);
    await pool.query(`
      INSERT INTO departments (id, name, code, prefix, current_sequence, sequence_date, active, estimated_wait_time)
      VALUES
        ($1, $3, $5, 'O', 1001, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 5),
        ($2, $4, $6, 'D', 50, (NOW() AT TIME ZONE 'Asia/Karachi')::DATE, TRUE, 5)
    `, [
      srcDeptId, dstDeptId,
      `HTTP Src ${marker}`, `HTTP Dentist ${marker}`,
      `HTTP-SRC-${marker}`, `HTTP-DST-${marker}`,
    ]);

    await pool.query(`
      INSERT INTO tickets (id, ticket_number, department_id, status, patient_name, generated_at)
      VALUES ($1, 'D0050', $2, 'waiting', 'Existing Dest', NOW())
    `, [crypto.randomUUID(), dstDeptId]);

    await pool.query(`
      INSERT INTO counters (id, counter_number, name, department_id, status, enabled)
      VALUES ($1, 902, 'HTTP Xfer Counter', $2, 'busy', TRUE)
    `, [counterId, srcDeptId]);

    await pool.query(`
      INSERT INTO tickets (
        id, ticket_number, department_id, status, patient_name,
        assigned_counter_id, assigned_counter_number, called_at, generated_at
      ) VALUES ($1, $2, $3, 'called', 'HTTP Transfer Patient', $4, 902, NOW(), NOW())
    `, [ticketId, issuedNumber, srcDeptId, counterId]);
    await pool.query(`UPDATE counters SET current_ticket_id = $1, status = 'busy' WHERE id = $2`, [ticketId, counterId]);

    // Admin user assigned to this counter so requireCounterAccess passes
    await pool.query(`
      INSERT INTO users (id, username, password, role, is_active, is_deleted, permissions, counter_id)
      VALUES ($1, $2, $3, 'admin', TRUE, FALSE, '{}'::jsonb, $4)
    `, [userId, username, hash, counterId]);

    // Unauthorized
    const unauth = await request('POST', `/api/counters/${counterId}/transfer`, {
      newDepartmentId: dstDeptId,
      requestId,
    });
    assert(unauth.status === 401 || unauth.status === 403,
      'Unauthorized transfer rejected', String(unauth.status));

    const login = await request('POST', '/api/auth/login', {
      username, password, component: 'admin',
    });
    const token = login.json?.accessToken || login.json?.token;
    assert(login.status === 200 && Boolean(token), 'Authenticated login for transfer actor', String(login.status));
    if (!token) throw new Error('No token');

    const transfer = await request('POST', `/api/counters/${counterId}/transfer`, {
      newDepartmentId: dstDeptId,
      requestId,
    }, token);

    assert(transfer.status === 200 && transfer.json?.success === true,
      'Authenticated transfer returns 200 success', `${transfer.status} ${transfer.raw?.slice(0, 200)}`);

    const newTicket = transfer.json?.newTicket || {};
    const newNumber = newTicket.ticketNumber || newTicket.ticket_number;
    const newId = newTicket.id;
    const destDept = transfer.json?.newDepartment || {};
    const destDeptIdResp = destDept.id || destDept.departmentId;

    assert(newId === ticketId, 'HTTP transfer retains original ticket ID', String(newId));
    assert(newNumber === issuedNumber, 'HTTP transfer retains original ticket number O1001', String(newNumber));
    assert(String(destDeptIdResp) === String(dstDeptId), 'HTTP transfer destination department matches', String(destDeptIdResp));

    const { rows: dbTicket } = await pool.query(
      'SELECT id, ticket_number, department_id, status FROM tickets WHERE id = $1', [ticketId]
    );
    assert(dbTicket[0]?.ticket_number === issuedNumber, 'DB ticket_number still O1001');
    assert(dbTicket[0]?.id === ticketId, 'DB ticket id unchanged');
    assert(String(dbTicket[0]?.department_id) === String(dstDeptId), 'DB department_id is destination');
    assert(dbTicket[0]?.status === 'waiting', 'DB status is waiting in destination queue');

    const { rows: destWaiting } = await pool.query(
      `SELECT ticket_number FROM tickets WHERE department_id = $1 AND status = 'waiting'`,
      [dstDeptId]
    );
    assert(destWaiting.some((r) => r.ticket_number === 'O1001'), 'O1001 present in destination waiting queue');
    assert(destWaiting.some((r) => r.ticket_number === 'D0050'), 'Existing destination ticket still present');

    // Idempotent retry with same requestId
    const retry = await request('POST', `/api/counters/${counterId}/transfer`, {
      newDepartmentId: dstDeptId,
      requestId,
    }, token);
    assert(retry.status === 200 && (retry.json?.idempotent === true || retry.json?.recovered === true),
      'Idempotent retry returns recovered/idempotent response', `${retry.status} ${JSON.stringify(retry.json)?.slice(0, 180)}`);
    const retryNumber = retry.json?.newTicket?.ticketNumber || retry.json?.newTicket?.ticket_number;
    const retryId = retry.json?.newTicket?.id;
    assert(retryNumber === issuedNumber, 'Idempotent retry still shows O1001', String(retryNumber));
    assert(retryId === ticketId, 'Idempotent retry still shows same ticket id', String(retryId));

  } finally {
    try {
      await pool.query('DELETE FROM activities WHERE ticket_id = $1 OR counter_id = $1 OR department_id IN ($2,$3)', [ticketId, srcDeptId, dstDeptId]).catch(() => {});
      await pool.query('DELETE FROM tickets WHERE department_id IN ($1,$2) OR id = $3', [srcDeptId, dstDeptId, ticketId]);
      await pool.query('DELETE FROM counters WHERE id = $1', [counterId]);
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      await pool.query('DELETE FROM departments WHERE id IN ($1,$2)', [srcDeptId, dstDeptId]);
    } catch (e) {
      console.warn('Cleanup warning:', e.message);
    }
    await pool.end();
    try { process.kill(child.pid); } catch (_) {}
    try { child.kill(); } catch (_) {}
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    if (stderr) console.error(stderr.slice(-2500));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('❌ HTTP transfer endpoint test crashed:', e);
  process.exit(1);
});
