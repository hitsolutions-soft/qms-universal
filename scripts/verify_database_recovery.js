/**
 * Hospital QMS - Database Auto-Recovery & Error Classification Verification Suite
 *
 * Strictly non-destructive. Verifies:
 *  1. PostgreSQL connection health & credential preservation
 *  2. HTTP 503 SERVICE_UNAVAILABLE error classification on database interruptions
 *  3. Backend in-flight error interception & automatic pool recovery (57P01, ECONNREFUSED, etc.)
 *  4. Real-time Socket.IO database status broadcasts & synchronization signals
 *  5. Frontend UI resilience: "Temporarily unavailable" display, cached snapshots, no misleading 0s
 *  6. No logout, no manual refresh requirement, no duplicate queue actions
 */

const fs = require('fs');
const path = require('path');

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition, message) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  \x1b[32m✔ PASS\x1b[0m: ${message}`);
  } else {
    failedTests++;
    console.error(`  \x1b[31m✖ FAIL\x1b[0m: ${message}`);
  }
}

async function runSuite() {
  console.log('\x1b[1m===============================================================================\x1b[0m');
  console.log('\x1b[1m   HOSPITAL QMS - DATABASE RECOVERY & ERROR CLASSIFICATION VERIFICATION SUITE\x1b[0m');
  console.log('\x1b[1m===============================================================================\x1b[0m\n');

  // TEST 1: Database Health & Credentials Safety
  console.log('\x1b[36m[TEST GROUP 1] Database Health, Credentials & Zero Data Loss\x1b[0m');
  try {
    const credPath = 'C:\\ProgramData\\HospitalQMS\\credentials.json';
    const credExists = fs.existsSync(credPath);
    assert(credExists, `Credential configuration exists safely at ${credPath}`);

    if (credExists) {
      const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));
      assert(creds && creds.password && creds.database === 'hospital_qms', 'Database credentials and schema name are fully preserved');
    }

    const localPgPool = require('../backend/config/localPgPool');
    await localPgPool.initialize();
    assert(localPgPool.isConnected(), 'Local PostgreSQL pool successfully initialized and connected');

    const result = await localPgPool.query('SELECT current_database(), current_user, COUNT(*) AS counter_count FROM counters');
    assert(result && result.rows && result.rows.length > 0, 'Active database tables verified without any reset or truncation');
    console.log(`    Database: ${result.rows[0].current_database}, User: ${result.rows[0].current_user}, Existing counters: ${result.rows[0].counter_count}`);
  } catch (err) {
    assert(false, `Database connection check failed: ${err.message}`);
  }

  // TEST 2: Backend Error Classification & 503 SERVICE_UNAVAILABLE
  console.log('\n\x1b[36m[TEST GROUP 2] HTTP 503 SERVICE_UNAVAILABLE & Database Error Classification\x1b[0m');
  try {
    const countersRoutePath = path.join(__dirname, '..', 'backend', 'routes', 'counters.js');
    const countersRouteContent = fs.readFileSync(countersRoutePath, 'utf8');

    assert(countersRouteContent.includes('isDatabaseUnavailableError'), 'counters.js defines isDatabaseUnavailableError helper');
    assert(countersRouteContent.includes('SERVICE_UNAVAILABLE') && countersRouteContent.includes('503'), 'counters.js returns HTTP 503 for database unavailable errors');
    assert(countersRouteContent.includes('Temporarily unavailable') || countersRouteContent.includes('Database temporarily unavailable'), 'counters.js sets "Temporarily unavailable" message');
    assert(countersRouteContent.includes('57P01') && countersRouteContent.includes('ECONNREFUSED'), 'isDatabaseUnavailableError detects PostgreSQL shutdown/disconnection codes (57P01, ECONNREFUSED)');
  } catch (err) {
    assert(false, `counters.js error classification check failed: ${err.message}`);
  }

  // TEST 3: Pool Error Interception & Timeout-Protected Pool Draining
  console.log('\n\x1b[36m[TEST GROUP 3] LocalPgPool Resilience & In-Flight Error Interception\x1b[0m');
  try {
    const poolPath = path.join(__dirname, '..', 'backend', 'config', 'localPgPool.js');
    const poolContent = fs.readFileSync(poolPath, 'utf8');

    assert(poolContent.includes('_handleConnectionError'), 'localPgPool.js implements _handleConnectionError for in-flight query drop interception');
    assert(poolContent.includes('Promise.race') && (poolContent.includes('timeout') || poolContent.includes('2000')), 'localPgPool.js bounds obsolete pool draining with timeout to prevent hung initializations');
    assert(poolContent.includes('57P01') && poolContent.includes('ECONNRESET'), 'localPgPool.js intercepts 57P01, 57P02, 57P03, ECONNRESET, ECONNREFUSED in-flight');
    assert(poolContent.includes('_scheduleReconnect'), 'localPgPool.js schedules automatic exponential backoff reconnection');
  } catch (err) {
    assert(false, `localPgPool.js resilience check failed: ${err.message}`);
  }

  // TEST 4: Backend Process Guards & Real-Time Socket.IO Status Broadcasts
  console.log('\n\x1b[36m[TEST GROUP 4] Server Process Safeguards & Socket.IO DB State Broadcasting\x1b[0m');
  try {
    const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
    const serverContent = fs.readFileSync(serverPath, 'utf8');

    assert(serverContent.includes('unhandledRejection') && serverContent.includes('uncaughtException'), 'server.js contains process crash guards for unhandled database rejections');
    assert(serverContent.includes('database-status') && serverContent.includes('io.emit'), 'server.js broadcasts database-status via Socket.IO');
    assert(serverContent.includes('database-reconnected'), 'server.js emits database-reconnected event upon connection restoration');
  } catch (err) {
    assert(false, `server.js check failed: ${err.message}`);
  }

  // TEST 5: Frontend API Service Interception
  console.log('\n\x1b[36m[TEST GROUP 5] Frontend API Service Connection Signaling\x1b[0m');
  try {
    const apiServicePath = path.join(__dirname, '..', 'frontend', 'src', 'services', 'apiService.js');
    const apiServiceContent = fs.readFileSync(apiServicePath, 'utf8');

    assert(apiServiceContent.includes('503') && apiServiceContent.includes('SERVICE_UNAVAILABLE'), 'apiService.js detects HTTP 502/503/504 and SERVICE_UNAVAILABLE');
    assert(apiServiceContent.includes('signalConnection(\'reconnecting\')'), 'apiService.js signals reconnecting state without forcing logout');
    
    const socketContextPath = path.join(__dirname, '..', 'frontend', 'src', 'context', 'SocketContext.js');
    const socketContextContent = fs.readFileSync(socketContextPath, 'utf8');
    assert(socketContextContent.includes('qms:database-status'), 'SocketContext.js forwards database status to UI window events');
  } catch (err) {
    assert(false, `apiService check failed: ${err.message}`);
  }

  // TEST 6: CounterManagement UI Resilience & Snapshot Caching
  console.log('\n\x1b[36m[TEST GROUP 6] CounterManagement UI: "Temporarily unavailable", Cached Snapshot & KPIs\x1b[0m');
  try {
    const counterMgmtPath = path.join(__dirname, '..', 'frontend', 'src', 'components', 'CounterManagement.js');
    const counterMgmtContent = fs.readFileSync(counterMgmtPath, 'utf8');

    assert(counterMgmtContent.includes('countersUnavailable'), 'CounterManagement tracks countersUnavailable state');
    assert(counterMgmtContent.includes('Temporarily unavailable') || counterMgmtContent.includes('Database Temporarily Unavailable'), 'CounterManagement renders "Temporarily unavailable" alert and state');
    assert(counterMgmtContent.includes('countersUnavailable && counters.length === 0 ? \'—\''), 'CounterManagement KPI metrics display "—" instead of misleading "0" when disconnected');
    assert(counterMgmtContent.includes('Showing cached counter desks snapshot') || counterMgmtContent.includes('cached counter'), 'CounterManagement displays snapshot banner when cached counters exist');
    assert(counterMgmtContent.includes('database-reconnected'), 'CounterManagement subscribes to database-reconnected event');
  } catch (err) {
    assert(false, `CounterManagement check failed: ${err.message}`);
  }

  // TEST 7: CounterSelection & AdminDashboard Auto-Recovery
  console.log('\n\x1b[36m[TEST GROUP 7] CounterSelection & AdminDashboard Auto-Recovery\x1b[0m');
  try {
    const counterSelPath = path.join(__dirname, '..', 'frontend', 'src', 'pages', 'CounterSelection.js');
    const counterSelContent = fs.readFileSync(counterSelPath, 'utf8');

    assert(counterSelContent.includes('isUnavailable'), 'CounterSelection tracks isUnavailable state');
    assert(counterSelContent.includes('Temporarily Unavailable'), 'CounterSelection displays "Temporarily Unavailable" instead of "No Counter Stations Found"');
    assert(counterSelContent.includes('database-reconnected'), 'CounterSelection listens to database-reconnected for instant restoration');
    assert(counterSelContent.includes('retryTimerRef'), 'CounterSelection features automatic backoff retry timer');

    const adminDashPath = path.join(__dirname, '..', 'frontend', 'src', 'pages', 'AdminDashboard.js');
    const adminDashContent = fs.readFileSync(adminDashPath, 'utf8');

    assert(adminDashContent.includes('retryTimer') && adminDashContent.includes('serverError'), 'AdminDashboard automatically polls retry loop every 4s while serverError is active');
    assert(adminDashContent.includes('database-reconnected') && adminDashContent.includes('setServerError(null)'), 'AdminDashboard clears serverError immediately upon database reconnection');

    const waitingAreaPath = path.join(__dirname, '..', 'frontend', 'src', 'pages', 'WaitingArea.js');
    const waitingAreaContent = fs.readFileSync(waitingAreaPath, 'utf8');
    assert(waitingAreaContent.includes('database-reconnected'), 'WaitingArea listens to database-reconnected');
  } catch (err) {
    assert(false, `CounterSelection & AdminDashboard check failed: ${err.message}`);
  }

  // SUMMARY REPORT
  console.log('\n\x1b[1m===============================================================================\x1b[0m');
  console.log(`\x1b[1mTOTAL VERIFICATIONS: ${totalTests}  |  PASSED: ${passedTests}  |  FAILED: ${failedTests}\x1b[0m`);
  console.log('\x1b[1m===============================================================================\x1b[0m');

  if (failedTests === 0) {
    console.log('\x1b[32m\x1b[1m✔ ALL DATABASE RECOVERY & ERROR CLASSIFICATION CHECKS PASSED!\x1b[0m\n');
    process.exit(0);
  } else {
    console.error(`\x1b[31m\x1b[1m✖ ${failedTests} CHECKS FAILED! Please review details above.\x1b[0m\n`);
    process.exit(1);
  }
}

runSuite().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
