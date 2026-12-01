/**
 * Live admin-authenticated export verification against running server.
 * Uses DB admin user + JWT_SECRET. Read-only for tickets; writes files under scratch/.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../backend/.env') });
const http = require('http');
const fs = require('fs');
const path = require('path');
const jwt = require('../backend/node_modules/jsonwebtoken');

const OUT = path.join(__dirname, '..', 'scratch', 'analytics_live_api');
fs.mkdirSync(OUT, { recursive: true });

function req(method, urlPath, body, token) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        hostname: '127.0.0.1',
        port: process.env.PORT || 5000,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${token}`
        },
        timeout: 60000
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      }
    );
    r.on('error', reject);
    r.write(payload);
    r.end();
  });
}

async function main() {
  const dal = require('../backend/config/dal');
  // Allow pool to connect
  await new Promise((r) => setTimeout(r, 800));

  let user = null;
  try {
    const { rows } = await dal.pool.query(
      `SELECT id, username, role FROM users
       WHERE role = 'admin'
         AND COALESCE(is_active, true) = true
         AND COALESCE(is_deleted, false) = false
       LIMIT 1`
    );
    user = rows[0] || null;
  } catch (e) {
    console.log(JSON.stringify({ result: 'FAIL', reason: e.message }));
    process.exit(1);
  }

  if (!user) {
    console.log(JSON.stringify({ result: 'NOT TESTED', reason: 'no admin user in DB' }));
    process.exit(0);
  }

  const secret = process.env.JWT_SECRET || 'your-jwt-secret-key-here';
  const token = jwt.sign(
    { userId: user.id, username: user.username, role: 'admin', component: 'admin' },
    secret,
    { expiresIn: '30m' }
  );

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
  const base = {
    startDate: today,
    endDate: today,
    department: 'all',
    counter: 'all',
    reportType: 'daily',
    timezone: 'Asia/Karachi'
  };

  const report = await req('POST', '/api/analytics/reports', base, token);
  const pdf = await req('POST', '/api/analytics/reports/export', { ...base, format: 'pdf' }, token);
  const xlsx = await req('POST', '/api/analytics/reports/export', { ...base, format: 'xlsx' }, token);
  const emptyPdf = await req(
    'POST',
    '/api/analytics/reports/export',
    { ...base, startDate: '2099-01-01', endDate: '2099-01-01', format: 'pdf' },
    token
  );
  const bad = await req('POST', '/api/analytics/reports', { ...base, startDate: 'nope', endDate: 'nope' }, token);

  if (pdf.status === 200) fs.writeFileSync(path.join(OUT, 'live-today.pdf'), pdf.buf);
  if (xlsx.status === 200) fs.writeFileSync(path.join(OUT, 'live-today.xlsx'), xlsx.buf);
  if (emptyPdf.status === 200) fs.writeFileSync(path.join(OUT, 'live-empty.pdf'), emptyPdf.buf);

  let dash = null;
  try { dash = JSON.parse(report.buf.toString('utf8')); } catch (_) {}

  const results = [
    {
      id: 'reports_json',
      result: report.status === 200 && dash?.summary ? 'PASS' : 'FAIL',
      detail: `HTTP ${report.status} tickets=${dash?.summary?.ticketsIssued}`
    },
    {
      id: 'export_pdf',
      result: pdf.status === 200 && pdf.buf.slice(0, 4).toString() === '%PDF' ? 'PASS' : 'FAIL',
      detail: `HTTP ${pdf.status} bytes=${pdf.buf.length}`
    },
    {
      id: 'export_xlsx',
      result: xlsx.status === 200 && xlsx.buf[0] === 0x50 && xlsx.buf[1] === 0x4b ? 'PASS' : 'FAIL',
      detail: `HTTP ${xlsx.status} bytes=${xlsx.buf.length}`
    },
    {
      id: 'empty_export_pdf',
      result: emptyPdf.status === 200 && emptyPdf.buf.slice(0, 4).toString() === '%PDF' ? 'PASS' : 'FAIL',
      detail: `HTTP ${emptyPdf.status} bytes=${emptyPdf.buf.length}`
    },
    {
      id: 'invalid_dates',
      result: bad.status === 400 ? 'PASS' : 'FAIL',
      detail: `HTTP ${bad.status}`
    },
    {
      id: 'dashboard_export_consistent',
      result: dash && pdf.status === 200 && String(dash.summary.ticketsIssued) === String(pdf.headers['x-report-ticket-count'])
        ? 'PASS'
        : 'FAIL',
      detail: `dashboard=${dash?.summary?.ticketsIssued} header=${pdf.headers['x-report-ticket-count']}`
    }
  ];

  const summary = {
    admin: user.username,
    pass: results.filter((r) => r.result === 'PASS').length,
    fail: results.filter((r) => r.result === 'FAIL').length,
    results
  };
  fs.writeFileSync(path.join(OUT, 'admin_results.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
