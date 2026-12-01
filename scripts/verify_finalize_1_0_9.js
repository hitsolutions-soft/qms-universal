/**
 * Finalization checks for HitzQMS 1.0.9 (isolated DB; does not wipe hospital_qms).
 * Notices, PDF/Excel, cold/warm Chromium PDF timing, receipt logo+Urdu/EN, offline audio.
 * Physical print/speakers + cloud migrations: NOT claimed.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');
const Migrator = require('../backend/db/migrator');

const ROOT = path.resolve(__dirname, '..');
const UNPACK = path.resolve(process.argv[2] || path.join(ROOT, 'dist-installer', 'win-unpacked'));
const PORT = Number(process.env.QMS_FINALIZE_PORT || 5031);
const DB_NAME = 'hospital_qms_finalize_109_test';
const outDir = path.join(ROOT, 'scratch', 'finalize_1_0_9');
fs.mkdirSync(outDir, { recursive: true });
const results = [];

function record(id, ok, detail) {
  results.push({ id, ok: Boolean(ok), detail: String(detail || '') });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getCreds() {
  return JSON.parse(fs.readFileSync(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'), 'utf8'));
}

function httpBin(method, urlPath, body, token) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      },
      timeout: 180000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHealth(max = 90) {
  for (let i = 0; i < max; i++) {
    try {
      const r = await httpBin('GET', '/api/health');
      const d = JSON.parse(r.text);
      if (d.service === 'HitzQMS' && (d.databaseStatus === 'CONNECTED' || d.status === 'ok')) return d;
    } catch (_) {}
    await sleep(400);
  }
  throw new Error('health timeout');
}

async function main() {
  console.log(`Finalize verify: ${UNPACK}`);
  const exe = path.join(UNPACK, 'Hospital-QMS.exe');
  const serverJs = path.join(UNPACK, 'resources', 'app', 'backend', 'server.js');
  const backendDir = path.join(UNPACK, 'resources', 'app', 'backend');
  const creds = getCreds();

  // Notices
  const chromiumLic = path.join(UNPACK, 'LICENSES.chromium.html');
  const electronLic = path.join(UNPACK, 'LICENSE.electron.txt');
  const appLic = path.join(UNPACK, 'resources', 'app', 'LICENSE');
  const third = path.join(UNPACK, 'resources', 'app', 'THIRD-PARTY-LICENSES.md');
  record('NOTICE-01', fs.existsSync(chromiumLic) && fs.statSync(chromiumLic).size > 10000,
    fs.existsSync(chromiumLic) ? `LICENSES.chromium.html bytes=${fs.statSync(chromiumLic).size}` : 'missing');
  record('NOTICE-02', fs.existsSync(electronLic), 'LICENSE.electron.txt');
  record('NOTICE-03', fs.existsSync(appLic), 'resources/app/LICENSE');
  record('NOTICE-04', fs.existsSync(third) && /LICENSES\.chromium\.html/.test(fs.readFileSync(third, 'utf8')),
    'THIRD-PARTY-LICENSES.md references LICENSES.chromium.html');

  // Find chrome
  let chromeExe = null;
  const puppeteerRoot = path.join(backendDir, 'dist', 'puppeteer');
  if (fs.existsSync(puppeteerRoot)) {
    const walk = (d) => {
      for (const n of fs.readdirSync(d)) {
        const f = path.join(d, n);
        if (n === 'chrome.exe') { chromeExe = f; return; }
        if (fs.statSync(f).isDirectory()) walk(f);
        if (chromeExe) return;
      }
    };
    walk(puppeteerRoot);
  }
  record('CHROME-01', Boolean(chromeExe), chromeExe || 'chrome.exe missing');
  if (chromeExe) {
    const locs = fs.readdirSync(path.join(path.dirname(chromeExe), 'locales'));
    record('CHROME-02', locs.length >= 1 && locs.every((n) => /^en-US/i.test(n)), `locales=${locs.join(',')}`);
    record('CHROME-03', !fs.existsSync(path.join(path.dirname(chromeExe), 'setup.exe')), 'setup.exe excluded');
  }

  // Isolated DB + admin
  const adminPool = new Pool({
    host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: 'postgres'
  });
  await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()`, [DB_NAME]).catch(() => {});
  await adminPool.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await adminPool.query(`CREATE DATABASE ${DB_NAME}`);
  await adminPool.end();

  const pool = new Pool({
    host: creds.host, port: +creds.port, user: creds.user, password: creds.password, database: DB_NAME
  });
  await new Migrator(pool).migrate();
  const hash = await bcrypt.hash('FinalizeTest!109', 10);
  await pool.query(
    `INSERT INTO users (username, password, role, is_active, permissions)
     VALUES ($1, $2, 'admin', TRUE, $3::jsonb)`,
    ['finalize_admin', hash, JSON.stringify({ all: true })]
  );
  await pool.query(`UPDATE system_settings SET is_setup_complete = TRUE, hospital_name = 'Finalize Hospital' WHERE TRUE`);
  await pool.end();

  const child = spawn(exe, [serverJs], {
    cwd: backendDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      NODE_PATH: path.join(backendDir, 'node_modules'),
      LOCAL_PG_HOST: creds.host || '127.0.0.1',
      LOCAL_PG_PORT: String(creds.port || 5433),
      LOCAL_PG_DATABASE: DB_NAME,
      LOCAL_PG_USER: creds.user,
      LOCAL_PG_PASSWORD: creds.password || '',
      QMS_CHROMIUM_WARMUP_MS: '999999',
      QMS_DISABLE_CLOUD_SYNC: '1',
      JWT_SECRET: 'finalize-109-secret'
    },
    stdio: 'ignore',
    windowsHide: true
  });

  try {
    const health = await waitHealth();
    record('BOOT', true, `version=${health.version} env=${health.environment} db=${health.databaseStatus}`);

    const login = await httpBin('POST', '/api/auth/login', {
      username: 'finalize_admin', password: 'FinalizeTest!109'
    });
    let token = null;
    try {
      const j = JSON.parse(login.text);
      token = j.accessToken || j.token || (j.data && j.data.accessToken);
    } catch (_) {}
    record('LOGIN', login.status === 200 && token, `status=${login.status}`);

    // Excel (exceljs — no Chromium)
    const tX = Date.now();
    const xlsx = await httpBin('POST', '/api/analytics/reports/export', {
      format: 'xlsx', startDate: '2020-01-01', endDate: '2030-12-31'
    }, token);
    const xlsxMs = Date.now() - tX;
    const xlsxOk = xlsx.status === 200 && xlsx.buf.length > 800 && xlsx.buf[0] === 0x50 && xlsx.buf[1] === 0x4b;
    fs.writeFileSync(path.join(outDir, 'export.xlsx'), xlsx.buf);
    record('EXPORT-XLSX', xlsxOk, `status=${xlsx.status} bytes=${xlsx.buf.length} ms=${xlsxMs}`);

    // Analytics PDF uses PDFKit (not Chromium) — still must work offline
    const tR = Date.now();
    const reportPdf = await httpBin('POST', '/api/analytics/reports/export', {
      format: 'pdf', startDate: '2020-01-01', endDate: '2030-12-31'
    }, token);
    const reportPdfMs = Date.now() - tR;
    const reportPdfOk = reportPdf.status === 200 && reportPdf.buf.slice(0, 4).toString() === '%PDF';
    fs.writeFileSync(path.join(outDir, 'export-report-pdfkit.pdf'), reportPdf.buf);
    record('EXPORT-PDF-PDFKIT', reportPdfOk,
      `status=${reportPdf.status} bytes=${reportPdf.buf.length} ms=${reportPdfMs} engine=pdfkit`);

    // Receipt Chromium path: measure cold launch after deferred warm-up (QMS_CHROMIUM_WARMUP_MS=999999)
    const { resolveLogoDataUri } = require('../backend/services/printingService');
    const logoPath = path.join(outDir, 'logo.png');
    fs.writeFileSync(logoPath, Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    ));
    const dataUri = resolveLogoDataUri(logoPath, outDir);
    record('LOGO-OFFLINE', Boolean(dataUri && dataUri.startsWith('data:image')), 'logo embedded as data URI');

    const puppeteer = require(path.join(backendDir, 'node_modules', 'puppeteer-core'));
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
      <style>body{font-family:Arial,Tahoma,'Noto Nastaliq Urdu',sans-serif;padding:12px}
      .ur{direction:rtl;font-size:20px}.en{font-size:16px}img{height:40px}</style></head>
      <body><img src="${dataUri}" alt="logo"/>
      <div class="en">Ticket O001 — Counter 1</div>
      <div class="ur">ٹکٹ او ۰۰۱ — کاؤنٹر ۱</div></body></html>`;

    const tCold = Date.now();
    const browser = await puppeteer.launch({
      executablePath: chromeExe,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    });
    const launchMs = Date.now() - tCold;
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const tPdf1 = Date.now();
    const receipt = Buffer.from(await page.pdf({ width: '80mm', height: '100mm', printBackground: true }));
    const firstPdfMs = Date.now() - tPdf1;
    const coldTotalMs = Date.now() - tCold;

    const tPdf2 = Date.now();
    const receipt2 = Buffer.from(await page.pdf({ width: '80mm', height: '100mm', printBackground: true }));
    const warmPdfMs = Date.now() - tPdf2;
    await browser.close();

    fs.writeFileSync(path.join(outDir, 'receipt-urdu-en-logo.pdf'), receipt);
    fs.writeFileSync(path.join(outDir, 'receipt-warm.pdf'), receipt2);
    const receiptOk = receipt.slice(0, 4).toString() === '%PDF' && receipt.length > 400;
    record('RECEIPT-PDF', receiptOk,
      `bytes=${receipt.length} urdu+english+logo with trimmed Chromium locales`);
    record('PRINT-LATENCY', receiptOk && receipt2.length > 400,
      `chromiumLaunchMs=${launchMs} firstReceiptPdfMs=${firstPdfMs} coldTotalMs=${coldTotalMs} warmReceiptPdfMs=${warmPdfMs} (deferred warm-up postpones Chromium cost to first receipt PDF; analytics PDF uses pdfkit)`);

    // Offline audio assets retained
    const ur = path.join(backendDir, 'audio', 'ur');
    const en = path.join(backendDir, 'audio', 'en');
    const countFiles = (d) => {
      if (!fs.existsSync(d)) return 0;
      let n = 0;
      const stack = [d];
      while (stack.length) {
        const cur = stack.pop();
        for (const name of fs.readdirSync(cur)) {
          const f = path.join(cur, name);
          if (fs.statSync(f).isDirectory()) stack.push(f);
          else n += 1;
        }
      }
      return n;
    };
    const urN = countFiles(ur);
    const enN = countFiles(en);
    // English announcements are TTS-generated; Urdu uses offline MP3 segment packs
    record('AUDIO-OFFLINE', urN > 20, `urMp3Files=${urN} enDirFiles=${enN} (English=TTS; Urdu=offline audio pack)`);

  } catch (err) {
    record('FATAL', false, err.stack || err.message);
  } finally {
    try { if (child.pid) process.kill(child.pid); } catch (_) {}
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (_) {}
  }

  const report = {
    at: new Date().toISOString(),
    UNPACK, PORT, DB_NAME, results,
    hardware: { physicalPrinting: 'NOT TESTED', speakers: 'NOT TESTED' },
    cloudMigrations: 'NOT VERIFIED'
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nSummary PASS ${results.length - failed} FAIL ${failed}`);
  console.log(`Report: ${path.join(outDir, 'report.json')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
