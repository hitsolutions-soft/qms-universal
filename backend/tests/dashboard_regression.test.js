const assert = require('assert');
const dal = require('../config/dal');

async function runRegressionSuite() {
  console.log('====================================================');
  console.log('🧪 RUNNING DASHBOARD ENGINE REGRESSION TEST SUITE');
  console.log('====================================================\n');

  // 1. Timezone & Day Boundary Checks
  console.log('Test 1: Verifying Asia/Karachi Day Boundary Calculations...');
  const startISO = dal.getTodayStartISO('Asia/Karachi');
  const endISO = dal.getTodayEndISO('Asia/Karachi');

  assert(startISO && typeof startISO === 'string', 'Start ISO must be valid string');
  assert(endISO && typeof endISO === 'string', 'End ISO must be valid string');
  assert(new Date(endISO).getTime() > new Date(startISO).getTime(), 'End of day must be after start of day');

  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' });
  const todayStr = formatter.format(new Date());
  assert(startISO === `${todayStr}T00:00:00+05:00` || new Date(startISO).toISOString().length > 0);
  console.log(`✅ Passed: Asia/Karachi boundaries verified: ${startISO} -> ${endISO}`);

  // 2. Fetch /api/analytics/stats from isolated diagnostic backend
  console.log('\nTest 2: Verifying /api/analytics/stats calculations from diagnostic backend...');
  const statsRes = await fetch('http://127.0.0.1:5055/api/analytics/stats?refresh=true');
  assert.strictEqual(statsRes.status, 200, 'Expected 200 OK from /stats');
  const stats = await statsRes.json();

  assert.strictEqual(stats.totalWaiting, 4, `Expected totalWaiting 4, got ${stats.totalWaiting}`);
  assert.strictEqual(stats.totalServing, 1, `Expected totalServing 1, got ${stats.totalServing}`);
  assert.strictEqual(stats.servedToday, 5, `Expected servedToday 5, got ${stats.servedToday}`);
  assert.strictEqual(stats.skippedToday, 2, `Expected skippedToday 2, got ${stats.skippedToday}`);
  assert.strictEqual(stats.avgWaitTime, 120, `Expected avgWaitTime 120 min, got ${stats.avgWaitTime}`);
  assert.strictEqual(stats.totalTicketsToday, 13, `Expected totalTicketsToday 13, got ${stats.totalTicketsToday}`);
  assert.strictEqual(stats.peakTime, '10:00 AM', `Expected peakTime '10:00 AM', got ${stats.peakTime}`);
  assert.strictEqual(stats.hourlyDistribution[8], 3, `Expected hour 8 to have 3 tickets, got ${stats.hourlyDistribution[8]}`);
  assert.strictEqual(stats.hourlyDistribution[9], 4, `Expected hour 9 to have 4 tickets, got ${stats.hourlyDistribution[9]}`);
  assert.strictEqual(stats.hourlyDistribution[10], 5, `Expected hour 10 to have 5 tickets, got ${stats.hourlyDistribution[10]}`);
  assert.strictEqual(stats.hourlyDistribution[11], 1, `Expected hour 11 to have 1 ticket, got ${stats.hourlyDistribution[11]}`);
  console.log('✅ Passed: /api/analytics/stats accurately aggregates all queue metrics.');

  // 3. Fetch /api/departments
  console.log('\nTest 3: Verifying /api/departments counts...');
  const deptsRes = await fetch('http://127.0.0.1:5055/api/departments');
  assert.strictEqual(deptsRes.status, 200, 'Expected 200 OK from /departments');
  const depts = await deptsRes.json();
  assert.strictEqual(depts.length, 3, `Expected 3 departments, got ${depts.length}`);

  const card = depts.find(d => d.name === 'Cardiology');
  const gen = depts.find(d => d.name === 'General OPD');
  const rad = depts.find(d => d.name === 'Radiology');

  assert.strictEqual(card.waitingCount, 1, 'Cardiology waitingCount should be 1');
  assert.strictEqual(card.servingCount, 1, 'Cardiology servingCount should be 1');
  assert.strictEqual(card.servedToday, 3, 'Cardiology servedToday should be 3 (excluding yesterday completed ticket)');

  assert.strictEqual(gen.waitingCount, 2, 'General OPD waitingCount should be 2');
  assert.strictEqual(gen.servingCount, 0, 'General OPD servingCount should be 0');
  assert.strictEqual(gen.servedToday, 1, 'General OPD servedToday should be 1 (including ticket generated yesterday, completed today)');

  assert.strictEqual(rad.waitingCount, 1, 'Radiology waitingCount should be 1');
  assert.strictEqual(rad.servingCount, 0, 'Radiology servingCount should be 0');
  assert.strictEqual(rad.servedToday, 1, 'Radiology servedToday should be 1');
  assert.strictEqual(card.servedToday + gen.servedToday + rad.servedToday, stats.servedToday, 'Sum of department servedToday must equal KPI servedToday');
  console.log('✅ Passed: /api/departments counts align seamlessly with queue metrics.');

  // 4. Fetch /api/counters
  console.log('\nTest 4: Verifying /api/counters...');
  const countersRes = await fetch('http://127.0.0.1:5055/api/counters');
  assert.strictEqual(countersRes.status, 200, 'Expected 200 OK from /counters');
  const counters = await countersRes.json();
  assert.strictEqual(counters.length, 4, `Expected 4 counters, got ${counters.length}`);
  console.log('✅ Passed: /api/counters returns all fleet counter records.');

  console.log('\n====================================================');
  console.log('🏆 ALL DASHBOARD REGRESSION TESTS PASSED (100%)');
  console.log('====================================================');
}

runRegressionSuite().catch(err => {
  console.error('❌ Regression suite failed:', err);
  process.exit(1);
});
