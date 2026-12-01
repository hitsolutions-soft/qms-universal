const http = require('http');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', 'backend', '.env') });

const { app } = require('../backend/server');

function get(urlPath) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:5000${urlPath}`, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch (e) {
          resolve({ status: res.statusCode, body });
        }
      });
    }).on('error', reject);
  });
}

function post(urlPath, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request(`http://127.0.0.1:5000${urlPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch (e) {
          resolve({ status: res.statusCode, body });
        }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function testEndpoints() {
  console.log('Testing live Express backend endpoints...');
  // Wait a couple seconds for DB connection
  await new Promise(r => setTimeout(r, 2000));

  // 1. Health
  const health = await get('/api/health');
  console.log('GET /api/health:', health.status, health.data?.status, health.data?.database);

  // 2. Setup Status
  const setupStatus = await get('/api/settings/setup-status');
  console.log('GET /api/settings/setup-status:', setupStatus.status, 'isSetupComplete =', setupStatus.data?.isSetupComplete);

  // 3. Departments
  const depts = await get('/api/departments');
  console.log('GET /api/departments:', depts.status, 'Count =', Array.isArray(depts.data) ? depts.data.length : 'N/A');

  // 4. Counters
  const counters = await get('/api/counters');
  console.log('GET /api/counters:', counters.status, 'Count =', Array.isArray(counters.data) ? counters.data.length : 'N/A');

  // 5. Analytics Stats
  const stats = await get('/api/analytics/stats');
  console.log('GET /api/analytics/stats:', stats.status, {
    totalDepartments: stats.data?.totalDepartments,
    totalWaiting: stats.data?.totalWaiting,
    totalServing: stats.data?.totalServing,
    servedToday: stats.data?.servedToday,
    totalCounters: stats.data?.totalCounters,
    peakTime: stats.data?.peakTime
  });

  const allPassed = (
    health.status === 200 &&
    setupStatus.status === 200 &&
    setupStatus.data?.isSetupComplete === false &&
    depts.status === 200 &&
    Array.isArray(depts.data) &&
    depts.data.length === 0 &&
    counters.status === 200 &&
    Array.isArray(counters.data) &&
    counters.data.length === 0 &&
    stats.status === 200 &&
    stats.data?.totalDepartments === 0 &&
    stats.data?.totalWaiting === 0 &&
    stats.data?.totalServing === 0 &&
    stats.data?.servedToday === 0
  );

  console.log('\nResult:', allPassed ? '✅ ALL LIVE API ENDPOINT CHECKS PASSED' : '❌ LIVE API CHECK FAILED');
  process.exit(allPassed ? 0 : 1);
}

testEndpoints();
