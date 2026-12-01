/**
 * Isolated checks that waiting-area advertisement videos stay silent.
 * Database hospital_qms_ad_silence_test, port 5036.
 * Checks element mute state in software. It does not measure a physical speaker.
 * Never touches hospital_qms or production credentials.
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');

const TEST_DB = 'hospital_qms_ad_silence_test';
const TEST_PORT = 5036;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const JWT_SECRET = 'qms-ad-silence-isolated-secret';
const ADMIN_PASSWORD = 'Admin#AdSilent1';
const OPERATOR_PASSWORD = 'Op#AdSilent1';
const DISPENSER_PASSWORD = 'Disp#AdSilent1';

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

function httpRaw(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: TEST_PORT,
      path: urlPath,
      method: 'GET',
      timeout: 10000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          contentType: String(res.headers['content-type'] || ''),
          length: body.length,
          start: body.slice(0, 20).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout GET ' + urlPath)); });
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✅', msg);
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
      JWT_REFRESH_SECRET: JWT_SECRET + '-refresh',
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

async function videoState(page) {
  return page.evaluate(() => {
    const video = document.querySelector('video[data-ad-silent="true"]');
    if (!video) return null;
    const unmute = Array.from(document.querySelectorAll('button')).some((button) => {
      const text = (button.innerText || '') + ' ' + (button.getAttribute('title') || '');
      return /unmute|ad sound|sound on/i.test(text);
    });
    return {
      muted: video.muted,
      volume: video.volume,
      paused: video.paused,
      readyState: video.readyState,
      error: video.error ? video.error.code : null,
      src: video.currentSrc || video.src || '',
      unmute
    };
  });
}

async function waitForVideo(page) {
  await page.waitForSelector('video[data-ad-silent="true"]', { timeout: 20000 });
  await page.evaluate(() => {
    const video = document.querySelector('video[data-ad-silent="true"]');
    if (video && video.paused) {
      const play = video.play();
      if (play && play.catch) play.catch(() => {});
    }
  });
  let last = null;
  for (let i = 0; i < 25; i++) {
    last = await videoState(page);
    if (last && last.muted === true && last.volume === 0 && last.readyState >= 1 && !last.error) return last;
    await sleep(200);
  }
  throw new Error('video did not stay silent while loaded: ' + JSON.stringify(last));
}

async function main() {
  if (TEST_PORT === 5000 || TEST_DB === 'hospital_qms') throw new Error('Refusing production target');
  console.log('=== Advertisement silence (isolated) ===');
  console.log('Software playback checks only. Physical speakers are not measured.');
  const pool = await freshDatabase();
  let server = null;
  let browser = null;
  try {
    const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    const Migrator = require('../backend/db/migrator');
    await new Migrator(pool).migrate();
    await pool.query(
      `INSERT INTO users (username, password, role, is_active) VALUES ('ad_admin', $1, 'admin', TRUE)`,
      [hash]
    );
    server = startServer();
    await waitReady(server);

    const admin = await login('ad_admin', ADMIN_PASSWORD, 'admin');
    const auth = { Authorization: `Bearer ${admin.accessToken}` };
    const deptA = await httpJson('POST', '/api/departments', { name: 'Silence Lab A', code: 'SLA', prefix: 'A' }, auth);
    const deptB = await httpJson('POST', '/api/departments', { name: 'Silence Lab B', code: 'SLB', prefix: 'B' }, auth);
    assert(deptA.status === 201 || deptA.status === 200, 'department A created');
    assert(deptB.status === 201 || deptB.status === 200, 'department B created');
    const deptAId = deptA.body.department?.id || deptA.body.id || deptA.body.data?.id;
    const deptBId = deptB.body.department?.id || deptB.body.id || deptB.body.data?.id;

    const counterRes = await httpJson('POST', '/api/counters', {
      name: 'Silence Desk', counterNumber: 41, department: deptAId, username: 'op_adsilent', password: OPERATOR_PASSWORD
    }, auth);
    assert(counterRes.status === 201, 'counter created');
    const counterId = counterRes.body.counter.id || counterRes.body.counter._id;
    const dispRes = await httpJson('POST', '/api/dispensers', {
      name: 'Silence Kiosk', dispenserId: 'SK1', username: 'disp_adsilent', password: DISPENSER_PASSWORD, departments: [deptAId]
    }, auth);
    assert(dispRes.status === 201 || dispRes.status === 200, 'dispenser created');

    const displayA = await httpJson('POST', '/api/displays', {
      displayId: 'AD1',
      name: 'Lobby A',
      type: 'universal',
      departments: [deptAId],
      settings: {
        layout: 'universal',
        videoSound: true,
        soundNotifications: true,
        videoUrl: `${BASE}/ad-silence-a.webm`,
        colorTheme: 'navy'
      }
    }, auth);
    assert(displayA.status === 201, 'announcement-enabled display created');
    assert(displayA.body.display.settings.videoSound === false, 'create stores advertisement audio as silent');
    assert(displayA.body.display.settings.soundNotifications === true, 'create keeps queue announcements enabled');

    const displayB = await httpJson('POST', '/api/displays', {
      displayId: 'AD2',
      name: 'Lobby B',
      type: 'universal',
      departments: [deptBId],
      settings: {
        layout: 'universal',
        videoSound: true,
        soundNotifications: false,
        videoUrl: `${BASE}/ad-silence-b.webm`,
        colorTheme: 'teal'
      }
    }, auth);
    assert(displayB.status === 201, 'second display created on a different department');
    assert(displayB.body.display.settings.videoSound === false, 'second display advertisement audio is silent');
    assert(displayB.body.display.settings.soundNotifications === false, 'second display keeps its own announcement setting');

    const forced = await httpJson('PUT', `/api/displays/${displayA.body.display.id || displayA.body.display._id}`, {
      settings: { videoSound: true, soundNotifications: true, videoUrl: `${BASE}/ad-silence-a.webm` }
    }, auth);
    assert(forced.status === 200 && forced.body.display.settings.videoSound === false, 'an unmute save is stored as silent');
    assert(forced.body.display.settings.soundNotifications === true, 'unmute rejection does not change announcement setting');

    await pool.query(
      `UPDATE displays SET settings = settings || '{"videoSound": true}'::jsonb WHERE UPPER(display_id) = 'AD1'`
    );
    const raw = await pool.query(`SELECT settings->>'videoSound' AS sound FROM displays WHERE UPPER(display_id) = 'AD1'`);
    assert(raw.rows[0].sound === 'true', 'database row can still contain an old unmute flag');
    const live = await httpJson('GET', '/api/displays/AD1/data');
    assert(live.status === 200 && live.body.display.settings.videoSound === false, 'waiting-area data reports advertisement audio silent');
    assert(live.body.display.settings.soundNotifications === true, 'waiting-area data keeps announcement control');
    const liveB = await httpJson('GET', '/api/displays/AD2/data');
    const routedA = JSON.stringify(live.body.display.departments || []);
    const routedB = JSON.stringify(liveB.body.display.departments || []);
    assert(routedA !== routedB, 'displays keep separate department routing');

    const puppeteer = require('../backend/node_modules/puppeteer');
    const chrome = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
    browser = await puppeteer.launch({
      headless: true,
      executablePath: fs.existsSync(chrome) ? chrome : undefined,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required']
    });
    const clipPage = await browser.newPage();
    const clip = await clipPage.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 90;
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      let frame = 0;
      const painter = setInterval(() => {
        ctx.fillStyle = frame % 2 === 0 ? '#112233' : '#224466';
        ctx.fillRect(0, 0, 160, 90);
        frame += 1;
      }, 50);
      const stream = canvas.captureStream(20);
      const audioCtx = new AudioContext();
      await audioCtx.resume();
      const osc = audioCtx.createOscillator();
      const dest = audioCtx.createMediaStreamDestination();
      osc.frequency.value = 440;
      osc.connect(dest);
      osc.start();
      const mixed = new MediaStream([...stream.getVideoTracks(), ...dest.stream.getAudioTracks()]);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
        ? 'video/webm;codecs=vp8,opus'
        : 'video/webm';
      const recorder = new MediaRecorder(mixed, { mimeType: mime });
      const chunks = [];
      recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
      const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
      recorder.start(100);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      recorder.stop();
      osc.stop();
      clearInterval(painter);
      await stopped;
      await audioCtx.close();
      const blob = new Blob(chunks, { type: mime });
      const objectUrl = URL.createObjectURL(blob);
      const probe = document.createElement('video');
      probe.muted = true;
      probe.src = objectUrl;
      const loaded = await new Promise((resolve) => {
        probe.onloadedmetadata = () => resolve(true);
        probe.onerror = () => resolve(false);
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      return { mime, b64: btoa(binary), bytes: bytes.length, loaded };
    });
    assert(clip.loaded === true && clip.bytes > 1000, `playable test clip (${clip.bytes} bytes)`);
    await clipPage.close();
    const clipBuffer = Buffer.from(clip.b64, 'base64');
    const buildDir = path.join(__dirname, '../frontend/build');
    const clipA = path.join(buildDir, 'ad-silence-a.webm');
    const clipB = path.join(buildDir, 'ad-silence-b.webm');
    fs.writeFileSync(clipA, clipBuffer);
    fs.writeFileSync(clipB, clipBuffer);
    const probe = await httpRaw('/ad-silence-a.webm');
    assert(probe.status === 200 && !probe.contentType.includes('html') && probe.length > 100, `clip is served as media (${probe.status} ${probe.contentType} ${probe.length} ${probe.start})`);

    const page = await browser.newPage();

    await page.goto(`${BASE}/?boot=${Date.now()}#/waiting/AD1`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    let state = await waitForVideo(page);
    assert(state && state.muted === true && state.volume === 0, 'advertisement starts silent');
    assert(state.unmute === false, 'waiting display has no advertisement unmute control');
    assert(state.src.includes('ad-silence-a.webm'), 'first advertisement is the configured video');

    const changed = await httpJson('PUT', `/api/displays/${displayA.body.display.id || displayA.body.display._id}`, {
      settings: { videoSound: true, soundNotifications: true, videoUrl: `${BASE}/ad-silence-b.webm`, colorTheme: 'navy' }
    }, auth);
    assert(changed.status === 200 && changed.body.display.settings.videoSound === false, 'video change cannot enable advertisement audio');
    assert(String(changed.body.display.settings.videoUrl).includes('ad-silence-b.webm'), 'the replacement advertisement is saved');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    state = await waitForVideo(page);
    assert(state && state.muted === true && state.volume === 0 && !state.error, `a changed advertisement stays silent (${JSON.stringify(state)})`);

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    state = await waitForVideo(page);
    assert(state.muted === true && state.volume === 0, 'advertisement stays silent after reload');

    await page.setOfflineMode(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await sleep(300);
    await page.setOfflineMode(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await sleep(500);
    state = await waitForVideo(page);
    assert(state.muted === true && state.volume === 0, 'advertisement stays silent after reconnect');

    const snapped = await page.evaluate(async () => {
      const video = document.querySelector('video[data-ad-silent="true"]');
      video.muted = false;
      video.volume = 1;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { muted: video.muted, volume: video.volume };
    });
    assert(snapped.muted === true && snapped.volume === 0, 'an unmute attempt is forced silent again');

    const operator = await login('op_adsilent', OPERATOR_PASSWORD, 'counter');
    const opAuth = { Authorization: `Bearer ${operator.accessToken}` };
    const issued = await httpJson('POST', '/api/tickets/generate', {
      departmentId: deptAId,
      dispenserId: 'SK1'
    }, auth);
    assert(issued.status === 200 || issued.status === 201, 'one ticket issued');
    const beforeCount = await pool.query('SELECT count(*)::int AS n FROM tickets');
    const call1 = await httpJson('POST', `/api/counters/${counterId}/call-next`, {}, opAuth);
    assert(call1.status === 200, 'intentional call succeeds');
    const call2 = await httpJson('POST', `/api/counters/${counterId}/call-next`, {}, opAuth);
    const afterCount = await pool.query('SELECT count(*)::int AS n FROM tickets');
    assert(afterCount.rows[0].n === beforeCount.rows[0].n, 'a second call does not create a duplicate ticket');
    const called = await pool.query(`SELECT count(*)::int AS n FROM tickets WHERE status IN ('called', 'serving')`);
    assert(called.rows[0].n === 1, 'one ticket remains called');
    const recall = await httpJson('POST', `/api/counters/${counterId}/recall`, {}, opAuth);
    assert(recall.status === 200, 'intentional recall succeeds');
    const stillOne = await pool.query('SELECT count(*)::int AS n FROM tickets');
    assert(stillOne.rows[0].n === 1, 'recall does not add a ticket');
    state = await waitForVideo(page);
    assert(state.muted === true && state.volume === 0, 'advertisement stays silent after the call and recall');
    assert(call2.status !== 201, 'duplicate call is not accepted as a new action');

    const patient = await browser.newPage();
    await patient.goto(`${BASE}/?boot=${Date.now()}#/waiting/counter/${counterId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(800);
    const patientState = await patient.evaluate(() => ({
      silent: document.querySelector('[data-no-audio="true"]') != null,
      videos: document.querySelectorAll('video').length,
      unmute: Array.from(document.querySelectorAll('button')).some((button) => /unmute|ad sound/i.test((button.innerText || '') + ' ' + (button.title || '')))
    }));
    assert(patientState.silent === true && patientState.videos === 0 && patientState.unmute === false, 'patient counter screen stays silent');

    const adminPage = await browser.newPage();
    await adminPage.evaluateOnNewDocument((session) => {
      sessionStorage.setItem('token', session.accessToken);
      sessionStorage.setItem('accessToken', session.accessToken);
      sessionStorage.setItem('authToken', session.accessToken);
      sessionStorage.setItem('refreshToken', session.refreshToken);
      sessionStorage.setItem('user', JSON.stringify(session.user));
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, admin);
    await adminPage.goto(`${BASE}/?boot=${Date.now()}#/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await adminPage.waitForFunction(() => Array.from(document.querySelectorAll('button, a, [role="button"]')).some((el) => /Waiting Displays/i.test(el.textContent || '')), { timeout: 20000 });
    await adminPage.evaluate(() => {
      const el = Array.from(document.querySelectorAll('button, a, [role="button"]')).find((node) => /Waiting Displays/i.test(node.textContent || ''));
      el.click();
    });
    await adminPage.waitForFunction(() => /Announcements/i.test(document.body.innerText), { timeout: 15000 });
    const adminText = await adminPage.evaluate(() => document.body.innerText);
    assert(/Announcements/i.test(adminText), 'queue announcement control remains');
    assert(!/Ad Sound/i.test(adminText) && !/Advertisement Sound/i.test(adminText), 'advertisement unmute control is removed');

    console.log('Advertisement silence checks passed');
    console.log('These checks read video.muted and video.volume. They do not measure a physical speaker.');
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
    try { if (server) server.kill(); } catch (_) {}
    for (const clipName of ['ad-silence-a.webm', 'ad-silence-b.webm']) {
      try { fs.unlinkSync(path.join(__dirname, '../frontend/build', clipName)); } catch (_) {}
    }
  }
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
