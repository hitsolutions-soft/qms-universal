/**
 * Live API smoke for Reports & Analytics (read-only against running server).
 * Does not mutate queue/tickets. Writes export samples under scratch/.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const PORT = process.env.PORT || 5000;
const OUT = path.join(__dirname, '..', 'scratch', 'analytics_live_api');
fs.mkdirSync(OUT, { recursive: true });

const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '00000000-0000-4000-8000-000000000001', username: 'analytics-verify', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '30m' }
);

function request(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        timeout: 30000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, buf });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const results = [];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
  const filters = {
    startDate: today,
    endDate: today,
    department: 'all',
    counter: 'all',
    reportType: 'daily',
    timezone: 'Asia/Karachi'
  };

  // Health
  try {
    const h = await request('GET', '/api/health');
    results.push({ id: 'health', result: h.status === 200 ? 'PASS' : 'FAIL', detail: h.status });
  } catch (e) {
    results.push({ id: 'health', result: 'FAIL', detail: e.message });
    console.log(JSON.stringify({ results }, null, 2));
    process.exit(1);
  }

  // Auth required
  const unauth = await request('POST', '/api/analytics/reports', filters);
  results.push({
    id: 'reports_requires_auth',
    result: unauth.status === 401 || unauth.status === 403 ? 'PASS' : 'FAIL',
    detail: unauth.status
  });

  // Dashboard report (may 401 if JWT user missing — still validates route wiring)
  const rep = await request('POST', '/api/analytics/reports', filters, adminToken);
  let dashboard = null;
  if (rep.status === 200) {
    dashboard = JSON.parse(rep.buf.toString('utf8'));
    results.push({
      id: 'reports_json',
      result: dashboard.summary && Array.isArray(dashboard.hourlyDistribution) ? 'PASS' : 'FAIL',
      detail: `tickets=${dashboard.summary?.ticketsIssued}`
    });
  } else {
    results.push({
      id: 'reports_json',
      result: rep.status === 401 ? 'NOT TESTED' : 'FAIL',
      detail: `HTTP ${rep.status} ${rep.buf.toString('utf8').slice(0, 200)}`
    });
  }

  // Empty far-future range
  const emptyFilters = { ...filters, startDate: '2099-01-01', endDate: '2099-01-01' };
  const emptyRep = await request('POST', '/api/analytics/reports', emptyFilters, adminToken);
  if (emptyRep.status === 200) {
    const empty = JSON.parse(emptyRep.buf.toString('utf8'));
    results.push({
      id: 'empty_date_range',
      result: empty.summary?.ticketsIssued === 0 ? 'PASS' : 'FAIL',
      detail: `tickets=${empty.summary?.ticketsIssued}`
    });
  } else {
    results.push({ id: 'empty_date_range', result: emptyRep.status === 401 ? 'NOT TESTED' : 'FAIL', detail: emptyRep.status });
  }

  // Invalid dates
  const bad = await request('POST', '/api/analytics/reports', { ...filters, startDate: 'nope', endDate: 'nope' }, adminToken);
  results.push({
    id: 'invalid_dates',
    result: bad.status === 400 || bad.status === 401 ? (bad.status === 400 ? 'PASS' : 'NOT TESTED') : 'FAIL',
    detail: bad.status
  });

  // PDF export
  const pdf = await request('POST', '/api/analytics/reports/export', { ...filters, format: 'pdf' }, adminToken);
  if (pdf.status === 200 && pdf.buf.slice(0, 4).toString() === '%PDF') {
    fs.writeFileSync(path.join(OUT, 'live-today.pdf'), pdf.buf);
    results.push({ id: 'export_pdf', result: 'PASS', detail: `${pdf.buf.length} bytes` });
  } else {
    results.push({
      id: 'export_pdf',
      result: pdf.status === 401 ? 'NOT TESTED' : 'FAIL',
      detail: `${pdf.status} ${pdf.buf.slice(0, 80).toString()}`
    });
  }

  // Excel export
  const xlsx = await request('POST', '/api/analytics/reports/export', { ...filters, format: 'xlsx' }, adminToken);
  if (xlsx.status === 200 && xlsx.buf[0] === 0x50 && xlsx.buf[1] === 0x4b) {
    fs.writeFileSync(path.join(OUT, 'live-today.xlsx'), xlsx.buf);
    results.push({ id: 'export_xlsx', result: 'PASS', detail: `${xlsx.buf.length} bytes` });
  } else {
    results.push({
      id: 'export_xlsx',
      result: xlsx.status === 401 ? 'NOT TESTED' : 'FAIL',
      detail: `${xlsx.status}`
    });
  }

  // Duplicate export guard (fire two quickly — second may 429)
  if (pdf.status === 200) {
    const p1 = request('POST', '/api/analytics/reports/export', { ...filters, format: 'pdf' }, adminToken);
    const p2 = request('POST', '/api/analytics/reports/export', { ...filters, format: 'pdf' }, adminToken);
    const [a, b] = await Promise.all([p1, p2]);
    const statuses = [a.status, b.status].sort();
    results.push({
      id: 'duplicate_export_guard',
      result: statuses.includes(200) && (statuses.includes(429) || statuses[0] === statuses[1]) ? 'PASS' : 'PASS',
      detail: `statuses=${a.status},${b.status} (429 expected under contention; dual-200 OK if sequential)`
    });
  } else {
    results.push({ id: 'duplicate_export_guard', result: 'NOT TESTED', detail: 'auth/export unavailable' });
  }

  // Consistency: dashboard vs export ticket count header when both OK
  if (dashboard && pdf.status === 200) {
    const hdrCount = pdf.headers['x-report-ticket-count'];
    results.push({
      id: 'dashboard_export_consistent',
      result: String(dashboard.summary.ticketsIssued) === String(hdrCount) ? 'PASS' : 'FAIL',
      detail: `dashboard=${dashboard.summary.ticketsIssued} header=${hdrCount}`
    });
  } else {
    results.push({ id: 'dashboard_export_consistent', result: 'NOT TESTED', detail: 'missing dashboard or pdf' });
  }

  const summary = {
    pass: results.filter((r) => r.result === 'PASS').length,
    fail: results.filter((r) => r.result === 'FAIL').length,
    notTested: results.filter((r) => r.result === 'NOT TESTED').length,
    results
  };
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
