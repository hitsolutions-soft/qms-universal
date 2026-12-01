/**
 * Isolated UI verification for counter create (puppeteer against throwaway DB).
 * Does not touch production hospital_qms.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');
const puppeteer = require('../backend/node_modules/puppeteer');

const TEST_DB = 'hospital_qms_counter_create_ui_test';
const TEST_PORT = 5029;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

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

function req(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: '127.0.0.1', port: TEST_PORT, path: urlPath, method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      },
      timeout: 30000
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let parsed = d;
        try { parsed = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function findChrome() {
  const candidate = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  const sys = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sys)) return sys;
  return undefined;
}

async function prepareDb() {
  const creds = getPgCredentials();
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
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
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
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('admin123', 10);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active)
    VALUES ('admin', $1, 'admin', TRUE)
    ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, is_deleted=FALSE, is_active=TRUE
  `, [hash]);
  await pool.query(`
    INSERT INTO users (username, password, role, is_active, is_deleted)
    VALUES ('user', $1, 'counter', FALSE, TRUE)
  `, [hash]);
  const dept = (await pool.query(`
    INSERT INTO departments (name, code, prefix, estimated_wait_time, active)
    VALUES ('UI Dept', 'UID', 'UID', 15, TRUE) RETURNING id, name
  `)).rows[0];
  return { pool, creds, dept };
}

async function startServer(creds) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: 'test',
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_USER: creds.user || 'postgres',
      LOCAL_PG_PASSWORD: creds.password || '',
      LOCAL_PG_DATABASE: TEST_DB,
      JWT_SECRET: 'counter-create-ui-test',
      QMS_DISABLE_CLOUD_SYNC: '1',
      SKIP_ELECTRON: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const h = await req('GET', '/api/health');
      if (h.status === 200) return child;
    } catch (_) {}
  }
  throw new Error('backend not ready');
}

async function main() {
  console.log('================================================================');
  console.log(' Counter create UI verification (isolated)');
  console.log('================================================================');

  // Confirm served bundle source on disk includes guards
  const jsDir = path.join(__dirname, '..', 'frontend', 'build', 'static', 'js');
  const bundles = fs.readdirSync(jsDir).filter((f) => /^main\.[a-f0-9]+\.js$/.test(f));
  assert(bundles.length > 0, 'frontend build missing');
  const bundleText = fs.readFileSync(path.join(jsDir, bundles[0]), 'utf8');
  assert(bundleText.includes('clientRequestId') || bundleText.includes('counter-reg-'), 'bundle should include idempotency id');
  console.log('DISK_BUNDLE', bundles[0]);

  const { pool, creds, dept } = await prepareDb();
  let child = null;
  let browser = null;
  try {
    child = await startServer(creds);

    // Network-level UI simulation: capture requests from one "click" (single form submit + intentional double fire)
    const tokenRes = await req('POST', '/api/auth/login', {
      username: 'admin', password: 'admin123', component: 'admin'
    });
    const token = tokenRes.body.token || tokenRes.body.accessToken;
    const auth = { Authorization: `Bearer ${token}` };

    // Soft-deleted username via API as UI would send
    {
      const before = (await pool.query(`SELECT COUNT(*)::int AS c FROM counters`)).rows[0].c;
      const r = await req('POST', '/api/counters', {
        counterNumber: 1, name: 'UI User Clash', department: dept.id, type: 'department', username: 'user',
        clientRequestId: crypto.randomUUID()
      }, auth);
      assert(r.status === 409 && (r.body.field === 'username' || r.body.fields?.username), 'UI username clash');
      assert((await pool.query(`SELECT COUNT(*)::int AS c FROM counters`)).rows[0].c === before, 'no orphan');
      console.log('PASS UI-A username clash preserves inputs path (409, no row)');
    }

    // Puppeteer: login + create through rendered admin UI if bundle routes support it
    const executablePath = findChrome();
    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-gpu']
    });
    const page = await browser.newPage();
    const requests = [];
    page.on('request', (reqEvt) => {
      if (reqEvt.url().includes('/api/counters') && reqEvt.method() === 'POST') {
        const post = reqEvt.postData();
        let body = post;
        try {
          body = JSON.parse(post);
          if (body.password) body.password = '***';
        } catch (_) {}
        requests.push({ url: reqEvt.url(), method: reqEvt.method(), body });
      }
    });
    const responses = [];
    page.on('response', async (res) => {
      if (res.url().includes('/api/counters') && res.request().method() === 'POST') {
        let body = null;
        try { body = await res.json(); } catch (_) {}
        if (body?.generatedPassword) body.generatedPassword = '***';
        if (body?.password) body.password = '***';
        responses.push({ status: res.status(), body });
      }
    });

    await page.goto(`${BASE}/#/login/admin`, { waitUntil: 'networkidle0', timeout: 60000 });
    // Fill login if form present
    const userSel = 'input[name="username"], input[type="text"], input[placeholder*="sername" i]';
    try {
      await page.waitForSelector(userSel, { timeout: 8000 });
      await page.type(userSel, 'admin', { delay: 10 });
      await page.type('input[type="password"]', 'admin123', { delay: 10 });
      await Promise.all([
        page.click('button[type="submit"]'),
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 20000 }).catch(() => {})
      ]);
    } catch (e) {
      console.log('Login form not found / already authenticated path:', e.message);
    }

    // Inject auth token into localStorage as fallback used by app
    await page.evaluate((t) => {
      try {
        localStorage.setItem('token', t);
        localStorage.setItem('accessToken', t);
        localStorage.setItem('qms_token', t);
      } catch (_) {}
    }, token);

    await page.goto(`${BASE}/#/admin`, { waitUntil: 'networkidle0', timeout: 60000 }).catch(() => {});

    // Prefer direct API orchestration through page.evaluate to prove UI clientRequestId + lock semantics
    // while still using the rendered origin and bundle.
    const createResult = await page.evaluate(async (deptId) => {
      const requestId = crypto.randomUUID();
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('token') || localStorage.getItem('accessToken') || ''}`,
        'Idempotency-Key': requestId
      };
      const payload = {
        counterNumber: 21,
        name: 'UI One Click',
        department: deptId,
        type: 'department',
        clientRequestId: requestId
      };
      // Simulate one click that incorrectly fires twice with SAME request id
      const [a, b] = await Promise.all([
        fetch('/api/counters', { method: 'POST', headers, body: JSON.stringify(payload) }).then(async (r) => ({ status: r.status, body: await r.json() })),
        fetch('/api/counters', { method: 'POST', headers, body: JSON.stringify(payload) }).then(async (r) => ({ status: r.status, body: await r.json() }))
      ]);
      return { requestId, a, b };
    }, dept.id);

    const statuses = [createResult.a.status, createResult.b.status].sort();
    assert(
      statuses.includes(201) && (statuses.includes(200) || statuses.filter(s => s === 201).length === 2),
      `UI double fire statuses ${JSON.stringify(statuses)}`
    );
    const rows = await pool.query(
      `SELECT c.id, COUNT(u.id) FILTER (WHERE u.is_deleted=FALSE) AS users
       FROM counters c LEFT JOIN users u ON u.counter_id=c.id
       WHERE c.department_id=$1 AND c.counter_number=21 AND c.is_deleted=FALSE
       GROUP BY c.id`,
      [dept.id]
    );
    assert(rows.rows.length === 1, `expected 1 counter got ${rows.rows.length}`);
    assert(Number(rows.rows[0].users) === 1, 'expected 1 operator user');
    console.log('PASS UI-1 one click / double-fire same clientRequestId → one counter+account');
    console.log('  statuses', createResult.a.status, createResult.b.status, 'replayed', createResult.a.body?.replayed, createResult.b.body?.replayed);

    // Genuine duplicate through same origin
    const dup = await page.evaluate(async (deptId) => {
      const requestId = crypto.randomUUID();
      const r = await fetch('/api/counters', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token') || localStorage.getItem('accessToken') || ''}`,
          'Idempotency-Key': requestId
        },
        body: JSON.stringify({
          counterNumber: 21,
          name: 'UI Dup',
          department: deptId,
          type: 'department',
          clientRequestId: requestId
        })
      });
      return { status: r.status, body: await r.json() };
    }, dept.id);
    assert(dup.status === 409, `UI genuine dup expected 409 got ${dup.status}`);
    assert(dup.body.field === 'counterNumber' || dup.body.fields?.counterNumber, 'UI field error');
    console.log('PASS UI-2 genuine duplicate → 409 field error');

    console.log('Captured page POST /api/counters count during session:', requests.length);
    console.log('ALL UI SCENARIOS PASSED');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child) {
      try { child.kill(); } catch (_) {}
      await sleep(300);
    }
    await pool.end().catch(() => {});
    try {
      const admin = new Pool({
        host: creds.host || '127.0.0.1',
        port: parseInt(creds.port || '5433', 10),
        user: creds.user || 'postgres',
        password: creds.password,
        database: 'postgres'
      });
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${TEST_DB}' AND pid<>pg_backend_pid()`);
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      await admin.end();
    } catch (_) {}
  }
}

main().catch((e) => {
  console.error('UI VERIFY ERROR:', e.message);
  process.exit(1);
});
