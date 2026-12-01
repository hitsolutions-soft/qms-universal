/**
 * Isolated checks for renewable station sessions, lost refresh responses,
 * and the forward session-revocation migration.
 * Database hospital_qms_session_policy_test, port 5035.
 * Never touches hospital_qms or production credentials.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const jwt = require('../backend/node_modules/jsonwebtoken');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_session_policy_test';
const TEST_PORT = 5035;
const JWT_SECRET = 'qms-session-policy-isolated-secret';
const REFRESH_SECRET = JWT_SECRET + '-refresh';
const ADMIN_PASSWORD = 'Admin#Policy1';
const OPERATOR_PASSWORD = 'Op#Policy1';
const DISPENSER_PASSWORD = 'Disp#Policy1';
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getPgCredentials() {
  const credPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json');
  if (fs.existsSync(credPath)) {
    try { return JSON.parse(fs.readFileSync(credPath, 'utf8')); } catch (_) {}
  }
  return {
    host: process.env.LOCAL_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.LOCAL_PG_PORT || '5433', 10),
    user: process.env.LOCAL_PG_USER || 'postgres',
    password: process.env.LOCAL_PG_PASSWORD || ''
  };
}

function pgConfig(database) {
  const creds = getPgCredentials();
  return {
    host: creds.host || '127.0.0.1',
    port: parseInt(creds.port || '5433', 10),
    user: creds.user || 'postgres',
    password: creds.password,
    database
  };
}

function httpJson(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      },
      timeout: 20000
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + method + ' ' + urlPath)); });
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✅', msg);
}

function attemptProof() {
  return require('crypto').randomBytes(32).toString('hex');
}

function payloadOf(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

function resign(token, absoluteExpiry, expiresIn) {
  const payload = payloadOf(token);
  return jwt.sign({
    userId: payload.userId,
    familyId: payload.familyId,
    absoluteExpiry,
    tokenVersion: payload.tokenVersion,
    jti: payload.jti + '-t'
  }, REFRESH_SECRET, { expiresIn });
}

async function freshDatabase() {
  const admin = new Pool(pgConfig('postgres'));
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  const pool = new Pool(pgConfig(TEST_DB));
  const guard = await pool.query('SELECT current_database() AS n');
  assert(guard.rows[0].n === TEST_DB && guard.rows[0].n !== 'hospital_qms', 'Isolated database guard');
  return pool;
}

async function assertSessionTable(pool) {
  const rel = await pool.query(`SELECT to_regclass('public.revoked_session_families') AS name`);
  assert(rel.rows[0].name === 'revoked_session_families', 'revoked_session_families exists');
  const col = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'user_refresh_tokens' AND column_name = 'revocation_reason'
  `);
  assert(col.rowCount === 1, 'user_refresh_tokens.revocation_reason exists');
}

async function verifyMigrations(pool) {
  console.log('--- fresh install ---');
  const fresh = await new Migrator(pool).migrate();
  assert(fresh.applied.includes('025_session_revocation.sql'), 'fresh install applies 025_session_revocation.sql');
  assert(fresh.applied.includes('026_refresh_attempt_proof.sql'), 'fresh install applies 026_refresh_attempt_proof.sql');
  await assertSessionTable(pool);
  const proofCol = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'user_refresh_tokens' AND column_name = 'rotation_proof_hash'
  `);
  assert(proofCol.rowCount === 1, 'user_refresh_tokens.rotation_proof_hash exists');

  console.log('--- upgrade from a database that predates 025 ---');
  const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
  await pool.query(
    `INSERT INTO users (username, password, role, is_active) VALUES ('upgrade_marker', $1, 'admin', TRUE)`,
    [hash]
  );
  await pool.query('DROP TABLE revoked_session_families');
  await pool.query(`ALTER TABLE user_refresh_tokens DROP COLUMN IF EXISTS revocation_reason`);
  await pool.query(`DELETE FROM schema_migrations WHERE filename = '025_session_revocation.sql'`);
  const upgrade = await new Migrator(pool).migrate();
  assert(upgrade.applied.includes('025_session_revocation.sql'), 'upgrade applies only the new session migration');
  assert(upgrade.applied.length === 1, 'upgrade does not replay earlier migrations');
  await assertSessionTable(pool);
  const marker = await pool.query(`SELECT username FROM users WHERE username = 'upgrade_marker'`);
  assert(marker.rowCount === 1, 'upgrade keeps existing accounts');
  const once = await pool.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE filename = '025_session_revocation.sql'`);
  assert(once.rows[0].n === 1, '025 is recorded once');

  console.log('--- upgrade from a database that predates 026 ---');
  await pool.query('ALTER TABLE user_refresh_tokens DROP COLUMN IF EXISTS rotation_proof_hash');
  await pool.query(`DELETE FROM schema_migrations WHERE filename = '026_refresh_attempt_proof.sql'`);
  const proofUpgrade = await new Migrator(pool).migrate();
  assert(proofUpgrade.applied.includes('026_refresh_attempt_proof.sql'), 'upgrade applies only the attempt-proof migration');
  assert(proofUpgrade.applied.length === 1, 'attempt-proof upgrade does not replay earlier migrations');
  const proofColAgain = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'user_refresh_tokens' AND column_name = 'rotation_proof_hash'
  `);
  assert(proofColAgain.rowCount === 1, 'rotation_proof_hash exists after upgrade');
  const markerAfter = await pool.query(`SELECT username FROM users WHERE username = 'upgrade_marker'`);
  assert(markerAfter.rowCount === 1, 'attempt-proof upgrade keeps existing accounts');
}

function startServer() {
  const creds = getPgCredentials();
  return spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      LOCAL_PG_DATABASE: TEST_DB,
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_USER: creds.user || 'postgres',
      LOCAL_PG_PASSWORD: creds.password || '',
      JWT_SECRET,
      JWT_REFRESH_SECRET: REFRESH_SECRET,
      JWT_EXPIRES_IN: '15m',
      NODE_ENV: 'test',
      QMS_DISABLE_CLOUD_SYNC: '1',
      QMS_SKIP_VOICE: '1'
    },
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'ignore', 'inherit']
  });
}

async function waitReady(child) {
  for (let i = 0; i < 60; i++) {
    try {
      const h = await httpJson('GET', '/api/health');
      if (h.status && h.status < 500) return;
    } catch (_) {}
    await sleep(400);
  }
  try { child.kill(); } catch (_) {}
  throw new Error('server not ready');
}

async function login(username, password, component) {
  const res = await httpJson('POST', '/api/auth/login', { username, password, component });
  if (res.status !== 200) throw new Error('login failed ' + username + ' ' + res.status + ' ' + JSON.stringify(res.body));
  return {
    accessToken: res.body.accessToken || res.body.token,
    refreshToken: res.body.refreshToken,
    user: res.body.user
  };
}

async function familyCount(pool, familyId) {
  const res = await pool.query('SELECT count(*)::int AS n FROM user_refresh_tokens WHERE family_id = $1', [familyId]);
  return res.rows[0].n;
}

async function main() {
  if (TEST_PORT === 5000 || TEST_DB === 'hospital_qms') throw new Error('Refusing production target');
  console.log('=== Session policy (isolated) ===');
  const pool = await freshDatabase();
  let server = null;
  try {
    await verifyMigrations(pool);
    server = startServer();
    await waitReady(server);

    const admin = await login('upgrade_marker', ADMIN_PASSWORD, 'admin');
    const authAdmin = { Authorization: `Bearer ${admin.accessToken}` };
    const dept = await httpJson('POST', '/api/departments', { name: 'Policy Lab', code: 'PL', prefix: 'P' }, authAdmin);
    assert(dept.status === 201 || dept.status === 200, 'department created');
    const deptId = dept.body.department?.id || dept.body.id || dept.body.data?.id;
    const counterRes = await httpJson('POST', '/api/counters', {
      name: 'Policy Desk', counterNumber: 31, department: deptId, username: 'op_policy', password: OPERATOR_PASSWORD
    }, authAdmin);
    assert(counterRes.status === 201, 'counter created');
    const counterId = counterRes.body.counter.id || counterRes.body.counter._id;
    const dispRes = await httpJson('POST', '/api/dispensers', {
      name: 'Policy Kiosk', dispenserId: 'PK1', username: 'disp_policy', password: DISPENSER_PASSWORD, departments: deptId ? [deptId] : []
    }, authAdmin);
    assert(dispRes.status === 201 || dispRes.status === 200, 'dispenser created');

    const operator = await login('op_policy', OPERATOR_PASSWORD, 'counter');
    const opProof = attemptProof();
    const first = await httpJson('POST', '/api/auth/refresh-token', {
      refreshToken: operator.refreshToken,
      refreshProof: opProof
    });
    assert(first.status === 200, 'operator rotation succeeds');
    const predecessor = operator.refreshToken;
    const active = first.body.refreshToken;
    const familyId = payloadOf(active).familyId;
    const beforeTokens = await familyCount(pool, familyId);
    const beforeTickets = await pool.query('SELECT count(*)::int AS n FROM tickets');
    const storedProof = await pool.query(
      'SELECT rotation_proof_hash FROM user_refresh_tokens WHERE token = $1',
      [predecessor]
    );
    assert(
      storedProof.rows[0].rotation_proof_hash && storedProof.rows[0].rotation_proof_hash !== opProof,
      'the server stores a hash of the attempt proof, not the proof itself'
    );

    await pool.query(
      `UPDATE user_refresh_tokens SET revoked_at = NOW() - INTERVAL '120 seconds' WHERE token = $1`,
      [predecessor]
    );
    const stolen = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: predecessor });
    assert(stolen.status === 401 && stolen.body.code === 'REFRESH_PROOF_REQUIRED', 'the old token alone cannot recover the replacement');
    assert(!stolen.body.refreshToken, 'a token-only request does not receive a refresh token');
    const wrong = await httpJson('POST', '/api/auth/refresh-token', {
      refreshToken: predecessor,
      refreshProof: attemptProof()
    });
    assert(wrong.status === 401 && wrong.body.code === 'REFRESH_PROOF_REQUIRED', 'a different proof cannot recover the replacement');
    const familyStillActive = await pool.query('SELECT 1 FROM revoked_session_families WHERE family_id = $1', [familyId]);
    assert(familyStillActive.rowCount === 0, 'a token-only attempt does not revoke the session family');
    const tokensAfterTheft = await familyCount(pool, familyId);
    assert(tokensAfterTheft === beforeTokens, 'a token-only attempt does not mint a refresh token');
    const ticketsAfterTheft = await pool.query('SELECT count(*)::int AS n FROM tickets');
    assert(ticketsAfterTheft.rows[0].n === beforeTickets.rows[0].n, 'a token-only attempt does not change the queue');

    const lost = await httpJson('POST', '/api/auth/refresh-token', {
      refreshToken: predecessor,
      refreshProof: opProof
    });
    assert(lost.status === 200, 'lost refresh response recovers after 120 seconds with the original proof');
    assert(lost.body.refreshToken === active, 'recovery returns the unused replacement, not a new refresh token');
    assert(String(lost.body.user.id) === String(operator.user.id), 'recovery keeps the station identity');
    const afterTokens = await familyCount(pool, familyId);
    assert(afterTokens === beforeTokens, 'lost-response recovery does not mint another refresh token');
    const afterTickets = await pool.query('SELECT count(*)::int AS n FROM tickets');
    assert(afterTickets.rows[0].n === beforeTickets.rows[0].n, 'lost-response recovery does not issue a ticket');

    const consumed = await httpJson('POST', '/api/auth/refresh-token', {
      refreshToken: active,
      refreshProof: attemptProof()
    });
    assert(consumed.status === 200, 'the replacement can still be rotated by the station');
    const replay = await httpJson('POST', '/api/auth/refresh-token', {
      refreshToken: predecessor,
      refreshProof: opProof
    });
    assert(replay.status === 401 && replay.body.code === 'SESSION_REVOKED', 'an older token is a replay after the replacement was used');
    const familyRevoked = await pool.query('SELECT 1 FROM revoked_session_families WHERE family_id = $1', [familyId]);
    assert(familyRevoked.rowCount === 1, 'replay revokes that session family');
    const ticketsAfterReplay = await pool.query('SELECT count(*)::int AS n FROM tickets');
    assert(ticketsAfterReplay.rows[0].n === beforeTickets.rows[0].n, 'replay revocation does not change the queue');

    const dispenser = await login('disp_policy', DISPENSER_PASSWORD, 'dispenser');
    const aged = resign(dispenser.refreshToken, Date.now() - 60 * 1000, '2h');
    await pool.query(
      `UPDATE user_refresh_tokens SET token = $2, expires_at = NOW() + INTERVAL '2 hours' WHERE token = $1`,
      [dispenser.refreshToken, aged]
    );
    const renewed = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: aged });
    assert(renewed.status === 200, 'dispenser renews after the original 7-day mark');
    const renewedAbs = payloadOf(renewed.body.refreshToken).absoluteExpiry;
    assert(renewedAbs > Date.now() + WINDOW_MS - 60 * 1000, 'renewed dispenser window is a fresh 7 days');
    assert(String(renewed.body.user.dispenserId) === String(dispenser.user.dispenserId), 'renewal keeps the dispenser identity');

    const expiredWindow = resign(renewed.body.refreshToken, Date.now() + WINDOW_MS, '-10s');
    await pool.query(
      `UPDATE user_refresh_tokens SET token = $2, expires_at = NOW() - INTERVAL '10 seconds' WHERE token = $1`,
      [renewed.body.refreshToken, expiredWindow]
    );
    const missed = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: expiredWindow });
    assert(missed.status === 401 && missed.body.code === 'TOKEN_EXPIRED', 'a station that misses the current window must log in');

    const adminAged = resign(admin.refreshToken, Date.now() - 1000, '2h');
    await pool.query(
      `UPDATE user_refresh_tokens SET token = $2, expires_at = NOW() + INTERVAL '2 hours' WHERE token = $1`,
      [admin.refreshToken, adminAged]
    );
    const adminCap = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: adminAged });
    assert(adminCap.status === 401 && adminCap.body.code === 'TOKEN_EXPIRED', 'admin session stops at the original 7-day cap');

    const admin2 = await login('upgrade_marker', ADMIN_PASSWORD, 'admin');
    const operator2 = await login('op_policy', OPERATOR_PASSWORD, 'counter');
    const reset = await httpJson('POST', `/api/auth/users/${operator2.user.id}/reset-password`, {
      password: 'Op#Policy2'
    }, { Authorization: `Bearer ${admin2.accessToken}` });
    assert(reset.status === 200, 'administrator password change succeeds');
    const oldOp = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: operator2.refreshToken });
    assert(oldOp.status === 401 && ['TOKEN_REVOKED', 'SESSION_REVOKED'].includes(oldOp.body.code), 'password change rejects the previous station session');

    const disp2 = await login('disp_policy', DISPENSER_PASSWORD, 'dispenser');
    const disable = await httpJson('PATCH', `/api/auth/users/${disp2.user.id}/status`, { isActive: false }, {
      Authorization: `Bearer ${admin2.accessToken}`
    });
    assert(disable.status === 200, 'dispenser account disabled');
    const disabled = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: disp2.refreshToken });
    assert(disabled.status === 401 && ['USER_DISABLED', 'SESSION_REVOKED', 'TOKEN_REVOKED'].includes(disabled.body.code), 'disabled dispenser cannot refresh');

    const logout = await httpJson('POST', '/api/auth/logout', { refreshToken: admin2.refreshToken }, {
      Authorization: `Bearer ${admin2.accessToken}`
    });
    assert(logout.status === 200, 'explicit admin logout');
    const loggedOut = await httpJson('POST', '/api/auth/refresh-token', { refreshToken: admin2.refreshToken });
    assert(loggedOut.status === 401 && loggedOut.body.code === 'SESSION_REVOKED', 'logged-out refresh token stays revoked');

    console.log('Session policy checks passed');
  } finally {
    try { await pool.end(); } catch (_) {}
    try { if (server) server.kill(); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
