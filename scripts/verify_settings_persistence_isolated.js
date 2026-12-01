/**
 * Isolated Settings & Maintenance persistence verification.
 * Uses hospital_qms_settings_persist_test on port 5041 — never hospital_qms.
 * Does not touch production credentials, queues, printers, or Head Office cloud.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const TEST_DB = 'hospital_qms_settings_persist_test';
const TEST_PORT = 5041;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getPgCredentials() {
  const { getTestDbConfig } = require('../backend/tests/testDbConfig');
  return getTestDbConfig('postgres');
}

function pgConfig(database) {
  const { getTestDbConfig } = require('../backend/tests/testDbConfig');
  return getTestDbConfig(database);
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
      timeout: 25000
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
  if (!cond) throw new Error(msg);
}

async function waitHealth(attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await httpJson('GET', '/api/health');
      if (r.status && r.status < 500) return true;
    } catch (_) {}
    await sleep(500);
  }
  return false;
}

async function main() {
  const report = { passed: [], failed: [] };
  const pass = (name) => { report.passed.push(name); console.log('  PASS:', name); };
  const fail = (name, err) => { report.failed.push({ name, err: String(err) }); console.log('  FAIL:', name, '-', err); };

  console.log('Settings persistence isolated verify');
  console.log('DB:', TEST_DB, 'port:', TEST_PORT);

  const adminPool = new Pool(pgConfig('postgres'));
  try {
    await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [TEST_DB]);
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await adminPool.end();
  }

  const pool = new Pool(pgConfig(TEST_DB));
  const migrator = new Migrator(pool);
  await migrator.migrate();

  const hash = await bcrypt.hash('SettingsVerify!1', 10);
  await pool.query(
    `INSERT INTO users (username, password, role, is_active, permissions)
     VALUES ($1, $2, 'admin', TRUE, $3::jsonb)`,
    ['settings_admin', hash, JSON.stringify({ all: true })]
  );
  // Seed migration may already insert a settings row — update it instead of creating a second row
  const existingSettings = await pool.query('SELECT id FROM system_settings LIMIT 1');
  if (existingSettings.rows.length) {
    await pool.query(
      `UPDATE system_settings
       SET hospital_name = $1, is_setup_complete = TRUE, language = 'en',
           auto_call = TRUE, sound_notifications = TRUE, display_announcements = TRUE,
           max_wait_time = 30, priority_rules = 'emergency,priority,senior,child,normal',
           updated_at = NOW()
       WHERE id = $2`,
      ['Settings Persist Clinic', existingSettings.rows[0].id]
    );
  } else {
    await pool.query(
      `INSERT INTO system_settings (hospital_name, is_setup_complete, language, auto_call, sound_notifications, display_announcements, max_wait_time, priority_rules)
       VALUES ($1, TRUE, 'en', TRUE, TRUE, TRUE, 30, 'emergency,priority,senior,child,normal')`,
      ['Settings Persist Clinic']
    );
  }

  // Confirm migration columns exist
  const cols = await pool.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'system_settings'
      AND column_name IN ('hospital_tagline','timezone','counter_screen','individual_waiting','voice_settings')
  `);
  assert(cols.rows.length === 5, 'migration 029 columns missing: ' + cols.rows.map((r) => r.column_name).join(','));
  pass('migration_029_columns');

  const pgCreds = pgConfig(TEST_DB);
  const childEnv = {
    ...process.env,
    PORT: String(TEST_PORT),
    LOCAL_PG_HOST: pgCreds.host,
    LOCAL_PG_PORT: String(pgCreds.port),
    LOCAL_PG_USER: pgCreds.user,
    LOCAL_PG_PASSWORD: pgCreds.password,
    LOCAL_PG_DATABASE: TEST_DB,
    LOCAL_PG_DB: TEST_DB,
    PGDATABASE: TEST_DB,
    QMS_DISABLE_CLOUD_SYNC: '1',
    NODE_ENV: 'test'
  };
  const server = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
    cwd: path.join(__dirname, '../backend'),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });

  try {
    const ready = await waitHealth();
    assert(ready, 'test server health failed\n' + serverLog.slice(-2000));
    pass('isolated_server_ready');

    const login = await httpJson('POST', '/api/auth/login', {
      username: 'settings_admin',
      password: 'SettingsVerify!1'
    });
    assert(login.status === 200 && (login.body.token || login.body.accessToken), 'login failed');
    const token = login.body.token || login.body.accessToken;
    const auth = { Authorization: 'Bearer ' + token };
    pass('admin_login');

    const payload = {
      hospitalName: 'Acme Branch Persist',
      hospitalTagline: 'Care Without Delay',
      hospitalContact: '+92 51 111 000 111',
      address: '1 Test Avenue, Islamabad',
      timezone: 'Asia/Karachi',
      language: 'en',
      maxWaitTime: 45,
      autoCall: false,
      soundNotifications: false,
      displayAnnouncements: false,
      priorityRules: 'child,senior,emergency,priority,normal',
      voiceSettings: { volume: 0.55, rate: 0.9, pitch: 1.0, language: 'urdu', autoPlay: true, chimeType: 'bell' },
      counterScreen: { backgroundColor: '#112233', textColor: '#ffffff', queueLimit: 12, soundAlerts: true, showActivityLog: true },
      individualWaiting: { backgroundColor: '#223344', textColor: '#eeeeee', queueSize: 6, showTime: true },
      waitingScreen: { backgroundColor: '#1a5276', textColor: '#ffffff', showAds: true, customMessage: 'Please wait' },
      dispenserSettings: { backgroundColor: '#ffffff', textColor: '#000000', autoPrint: true, welcomeMessage: 'Welcome' },
      themes: { primaryColor: '#0284c7', secondaryColor: '#0f172a', backgroundColor: '#f8fafc', fontFamily: 'Segoe UI' },
      advertisements: [{ text: 'Welcome to Acme', duration: 25, active: true, type: 'text' }]
    };

    const put = await httpJson('PUT', '/api/settings', payload, auth);
    assert(put.status === 200, 'PUT /settings status ' + put.status + ' ' + JSON.stringify(put.body));
    pass('put_settings_200');

    assert(put.body.hospitalName === 'Acme Branch Persist', 'hospitalName not returned');
    assert((put.body.hospitalTagline || '') === 'Care Without Delay', 'hospitalTagline not returned');
    assert((put.body.hospitalContact || put.body.phone || '') === '+92 51 111 000 111', 'hospitalContact/phone not returned');
    assert((put.body.address || '') === '1 Test Avenue, Islamabad', 'address not returned');
    assert((put.body.timezone || '') === 'Asia/Karachi', 'timezone not returned');
    assert(put.body.autoCall === false, 'autoCall not persisted in response');
    assert(put.body.soundNotifications === false, 'soundNotifications not persisted');
    assert(put.body.displayAnnouncements === false, 'displayAnnouncements not persisted');
    assert(put.body.priorityRules === 'child,senior,emergency,priority,normal', 'priorityRules not persisted');
    assert(Number(put.body.maxWaitTime) === 45, 'maxWaitTime not persisted');
    assert(put.body.voiceSettings && Number(put.body.voiceSettings.volume) === 0.55, 'voiceSettings not persisted');
    assert(put.body.counterScreen && Number(put.body.counterScreen.queueLimit) === 12, 'counterScreen.queueLimit not persisted');
    assert(put.body.individualWaiting && Number(put.body.individualWaiting.queueSize) === 6, 'individualWaiting not persisted');
    pass('put_response_fields');

    // Kill and restart server to prove DB persistence across restart
    server.kill('SIGTERM');
    await sleep(1500);

    const server2 = spawn(process.execPath, [path.join(__dirname, '../backend/server.js')], {
      cwd: path.join(__dirname, '../backend'),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log2 = '';
    server2.stdout.on('data', (d) => { log2 += d.toString(); });
    server2.stderr.on('data', (d) => { log2 += d.toString(); });

    try {
      const ready2 = await waitHealth();
      assert(ready2, 'restart health failed\n' + log2.slice(-1500));
      pass('restart_ready');

      const get = await httpJson('GET', '/api/settings');
      assert(get.status === 200, 'GET /settings after restart failed');
      assert(get.body.hospitalName === 'Acme Branch Persist', 'hospitalName lost after restart');
      assert((get.body.hospitalTagline || '') === 'Care Without Delay', 'tagline lost after restart');
      assert((get.body.hospitalContact || get.body.phone || '') === '+92 51 111 000 111', 'contact lost after restart');
      assert((get.body.address || '') === '1 Test Avenue, Islamabad', 'address lost after restart');
      assert(get.body.voiceSettings && get.body.voiceSettings.language === 'urdu', 'voiceSettings lost after restart');
      assert(get.body.counterScreen && Number(get.body.counterScreen.queueLimit) === 12, 'queueLimit lost after restart');
      assert(get.body.priorityRules === 'child,senior,emergency,priority,normal', 'priorityRules lost after restart');
      assert(get.body.autoCall === false, 'autoCall lost after restart');
      pass('persist_after_restart');

      // Priority score trigger honors priority_rules order (child first => higher than emergency)
      const dept = await pool.query(
        `INSERT INTO departments (name, code, prefix, estimated_wait_time, active)
         VALUES ('General', 'GEN', 'G', 15, TRUE) RETURNING id`
      );
      const deptId = dept.rows[0].id;
      const child = await pool.query(
        `INSERT INTO tickets (ticket_number, department_id, priority, status)
         VALUES ('G001', $1, 'child', 'waiting') RETURNING priority_score`,
        [deptId]
      );
      const emergency = await pool.query(
        `INSERT INTO tickets (ticket_number, department_id, priority, status)
         VALUES ('G002', $1, 'emergency', 'waiting') RETURNING priority_score`,
        [deptId]
      );
      assert(
        Number(child.rows[0].priority_score) > Number(emergency.rows[0].priority_score),
        `child score ${child.rows[0].priority_score} should exceed emergency ${emergency.rows[0].priority_score} when child is first in priority_rules`
      );
      pass('priority_rules_affect_scores');

      const bad = await httpJson('PUT', '/api/settings', { hospitalName: '' }, auth);
      assert(bad.status === 400, 'empty hospitalName must return 400, got ' + bad.status);
      const again = await httpJson('GET', '/api/settings');
      assert(again.body.hospitalName === 'Acme Branch Persist', 'empty name must not clear persisted hospitalName');
      pass('empty_name_rejected');
    } finally {
      try { server2.kill('SIGTERM'); } catch (_) {}
      await sleep(500);
    }
  } catch (err) {
    fail('suite', err.message || err);
    try { server.kill('SIGTERM'); } catch (_) {}
  } finally {
    await pool.end().catch(() => {});
  }

  console.log('\nSummary: PASS', report.passed.length, 'FAIL', report.failed.length);
  if (report.failed.length) {
    report.failed.forEach((f) => console.log(' -', f.name, f.err));
    process.exit(1);
  }
  console.log('ALL SETTINGS PERSISTENCE CHECKS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
