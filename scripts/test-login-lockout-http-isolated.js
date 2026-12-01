#!/usr/bin/env node
/**
 * HTTP-level login-policy authorization checks against isolated Peshawar backend.
 * Starts a temporary server on an unused port; never uses Branch 1.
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
const PORT = 5117;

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

function request(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
      timeout: 10000,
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

function waitHealth(timeoutMs = 45000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await request('GET', '/api/health');
        if (r.status === 200) return resolve(r);
      } catch (_) {}
      if (Date.now() - start > timeoutMs) return reject(new Error('health timeout'));
      setTimeout(tick, 500);
    };
    tick();
  });
}

async function main() {
  console.log('\n🧪 Isolated login-lockout HTTP auth tests (port ' + PORT + ')\n');

  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '', PORT: String(PORT), HOST: '127.0.0.1', QMS_PESHAWAR_DEV: '1', QMS_RUNTIME_ROOT: RUNTIME, QMS_DISABLE_CLOUD_SYNC: '1', LOCAL_PG_HOST: creds.host, LOCAL_PG_PORT: String(creds.port), LOCAL_PG_DATABASE: creds.database, LOCAL_PG_USER: creds.user, LOCAL_PG_PASSWORD: creds.password };

  if (fs.existsSync(ENV_FILE)) {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      if (!line || line.trim().startsWith('#')) continue;
      const m = line.match(/^([^=]+)=(.*)$/);
      if (m) env[m[1]] = m[2];
    }
  }
  env.PORT = String(PORT);
  env.HOST = '127.0.0.1';
  env.QMS_PESHAWAR_DEV = '1';
  env.QMS_RUNTIME_ROOT = RUNTIME;
  env.QMS_DISABLE_CLOUD_SYNC = '1';

  const child = spawn(process.execPath, [path.join(WORKSPACE, 'backend', 'server.js')], {
    cwd: path.join(WORKSPACE, 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.on('data', () => {});

  try {
    await waitHealth();
    assert(true, 'Isolated backend health OK on ' + PORT);

    const page = await request('GET', '/api/auth/login-lockout-settings');
    assert(page.status === 200 && /lockout|attempts|Login/i.test(page.raw), 'Standalone lockout HTML route returns page');

    const unauthGet = await request('GET', '/api/auth/login-policy');
    assert(unauthGet.status === 401 || unauthGet.status === 403, 'GET login-policy rejects unauthenticated', String(unauthGet.status));

    const unauthPut = await request('PUT', '/api/auth/login-policy', { maxAttempts: 4, lockMinutes: 2 });
    assert(unauthPut.status === 401 || unauthPut.status === 403, 'PUT login-policy rejects unauthenticated', String(unauthPut.status));

    // Find an admin user in isolated DB for authenticated checks
    const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
    const bcrypt = require(path.join(WORKSPACE, 'backend', 'node_modules', 'bcryptjs'));
    const pool = new Pool({ host: creds.host, port: Number(creds.port), database: creds.database, user: creds.user, password: creds.password });
    const marker = crypto.randomBytes(3).toString('hex');
    const userId = crypto.randomUUID();
    const username = `http_lock_${marker}`;
    const password = 'HttpLockPass9!';
    const hash = await bcrypt.hash(password, 8);
    await pool.query(
      `INSERT INTO users (id, username, password, role, is_active, is_deleted, permissions)
       VALUES ($1,$2,$3,'admin',TRUE,FALSE,'{}'::jsonb)`,
      [userId, username, hash]
    );

    const login = await request('POST', '/api/auth/login', { username, password, component: 'admin' });
    const token = login.json?.accessToken || login.json?.token;
    assert(login.status === 200 && Boolean(token), 'Admin login succeeds for policy test', String(login.status));

    if (token) {
      const getPolicy = await request('GET', '/api/auth/login-policy', null, token);
      assert(getPolicy.status === 200 && Number.isInteger(getPolicy.json?.maxAttempts), 'Authenticated GET login-policy works');

      const putBad = await request('PUT', '/api/auth/login-policy', { maxAttempts: 1, lockMinutes: 2 }, token);
      assert(putBad.status === 400, 'Validation rejects maxAttempts < 3', String(putBad.status));

      const putOk = await request('PUT', '/api/auth/login-policy', { maxAttempts: 4, lockMinutes: 2 }, token);
      assert(putOk.status === 200 && putOk.json?.maxAttempts === 4 && putOk.json?.lockMinutes === 2, 'Authenticated PUT saves configurable duration');

      // restore defaults
      await request('PUT', '/api/auth/login-policy', { maxAttempts: 5, lockMinutes: 5 }, token);
    }

    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  } finally {
    try { process.kill(child.pid); } catch (_) {}
    try { child.kill(); } catch (_) {}
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    if (stderr) console.error(stderr.slice(-2000));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('❌ HTTP lockout test crashed:', e);
  process.exit(1);
});
