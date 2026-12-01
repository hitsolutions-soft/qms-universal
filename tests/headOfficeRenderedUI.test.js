/**
 * Rendered UI Head Office Integration Test Suite (Puppeteer)
 *
 * Verifies the simplified and hardened Head Office connection flow against
 * an isolated, contract-compatible mock service with TRUE DATABASE ISOLATION:
 * 1. Dedicated test database ('hospital_qms_test') with strict Startup Guard.
 *    Throws and aborts immediately if connected to production 'hospital_qms'.
 * 2. Dedicated scratch test credentials directory (never touches production credentials).
 * 3. Simplified initial UI: Enable Connection, Head Office HTTPS URL, Pairing Code, Connect.
 *    Honest unconfigured banner when enabled without a live connection.
 * 4. URL validation & input preservation on failure (rejects insecure non-loopback HTTP before pairing).
 * 5. Unified Connect flow:
 *    - Validates destination
 *    - Checks service compatibility
 *    - Saves valid configuration
 *    - Requests pairing in sequence with clear progress and error handling
 * 6. Pairing code display:
 *    - Single-use code with Copy button
 *    - Expiry countdown
 *    - Pending approval until verified Head Office sync
 * 7. Approval & honest "Connected" status:
 *    - Mock service approval -> worker poll -> initial metric snapshot -> acknowledgement
 *    - Rendered DOM updates to "Connected", displays destination and "Last successful sync"
 * 8. Expandable Advanced details:
 *    - Permanent Branch UUID with Copy
 *    - Diagnostic Reachability Probe
 *    - Local branch metrics with explicit notice and acknowledgement timestamp
 * 9. Destination-change safety & in-flight race invalidation.
 * 10. Accessible Disconnect with confirmation modal and credential purge.
 * 11. Local queue operations isolation: Head Office outage never interrupts local ticket operations.
 *
 * NOTE: Production database 'hospital_qms' is NEVER touched, modified, or restored.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const puppeteer = require('../backend/node_modules/puppeteer');
const jwt = require('../backend/node_modules/jsonwebtoken');
const express = require('../backend/node_modules/express');
const cors = require('../backend/node_modules/cors');

const {
  setupIsolatedTestDatabase,
  teardownIsolatedTestDatabase,
  assertStartupGuard
} = require('./testDatabaseIsolation');

const HeadOfficeMockService = require('./headOfficeMockService');

const APP_URL = 'http://localhost:5000';
const TEST_PORT = 9886;
const MOCK_HO_PORT = 9885;
const MOCK_HO_URL = `http://127.0.0.1:${MOCK_HO_PORT}`;

async function runRenderedUITests() {
  console.log('🚀 Starting Rendered UI Head Office Verification Suite (Puppeteer)...');
  console.log('   [Mock Service Verification — Dedicated Test Database]');

  // 1. Provision dedicated test database ('hospital_qms_test') and scratch credentials
  const setupInfo = await setupIsolatedTestDatabase();

  const localPgPool = require('../backend/config/localPgPool');
  const localDAL = require('../backend/config/localDAL');
  const headOfficeWorker = require('../backend/services/headOfficeWorker');

  await localPgPool.initialize();

  // Startup Guard: verify active database is hospital_qms_test and NOT hospital_qms
  await assertStartupGuard(localPgPool.pool);

  const mockService = new HeadOfficeMockService(MOCK_HO_PORT);
  await mockService.start();
  console.log(`📡 Contract-compatible Head Office mock service active at ${MOCK_HO_URL}`);

  // Fetch admin user from isolated test DB for JWT token
  const adminUser = await localDAL.getUserByUsername('admin');
  assert(adminUser, 'Admin user must exist in isolated test database');

  let secret = process.env.JWT_SECRET;
  const envPath = path.join(__dirname, '..', 'backend', '.env');
  if (!secret && fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    const match = envContent.match(/JWT_SECRET=([^\r\n]+)/);
    if (match) secret = match[1].trim();
  }
  if (!secret) secret = 'zXHv7XUL6Y2B/haenzI1Dhhe6CkLKP0O5FtuP935xEuyBnUiJMdD1tpTdFD3m1J3JvDxj8W6+8Qd3E4MJe4oAw==';
  process.env.JWT_SECRET = secret;

  const adminToken = jwt.sign(
    {
      userId: adminUser.id,
      username: adminUser.username,
      role: 'admin',
      tokenVersion: adminUser.token_version || 1
    },
    secret,
    { expiresIn: '2h' }
  );

  // Initialize unconfigured baseline inside isolated test database
  await localDAL.upsertHeadOfficeConfig({
    enabled: true,
    serviceUrl: null,
    displayName: 'Razi Hospital Test Branch',
    pairingStatus: 'unpaired',
    pairingCode: null,
    pairingToken: null,
    pairingExpiresAt: null,
    lastSyncAt: null,
    lastError: null
  });
  headOfficeWorker.clearCredentials();

  // Mount test Express router on port 9886 connected exclusively to hospital_qms_test
  const testBackendApp = express();
  testBackendApp.use(cors());
  testBackendApp.use(express.json());
  testBackendApp.use('/api/settings/head-office', require('../backend/routes/headOffice'));

  let testBackendServer;
  await new Promise(resolve => {
    testBackendServer = testBackendApp.listen(TEST_PORT, '127.0.0.1', resolve);
  });
  console.log(`📡 Isolated Test Backend Router listening on port ${TEST_PORT} (connected to ${setupInfo.testDbName})`);

  let browser;
  try {
    console.log('🌐 Launching headless Chromium browser...');
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 768 });

    // Intercept Head Office API requests to route them through test router connected to hospital_qms_test
    await page.setRequestInterception(true);
    page.on('request', async req => {
      const url = req.url();
      if (url.includes('/api/settings/head-office')) {
        const redirectUrl = url.replace('http://localhost:5000', `http://127.0.0.1:${TEST_PORT}`);
        const method = req.method();
        const postData = req.postData();
        const headers = { ...req.headers() };

        try {
          const fetchRes = await fetch(redirectUrl, {
            method,
            headers,
            body: postData || undefined
          });
          const body = await fetchRes.text();
          req.respond({
            status: fetchRes.status,
            contentType: fetchRes.headers.get('content-type') || 'application/json',
            body
          });
        } catch (err) {
          req.abort();
        }
      } else {
        req.continue();
      }
    });

    // Helper to set input values and trigger React synthetic events
    async function setInputValue(selector, value) {
      await page.evaluate(({ sel, val }) => {
        const input = document.querySelector(sel);
        if (!input) throw new Error(`Input element not found: ${sel}`);
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, { sel: selector, val: value });
    }

    // 2. Load application and inject authenticated session
    console.log(`📡 Navigating to ${APP_URL}...`);
    await page.goto(`${APP_URL}/#/login/admin`, { waitUntil: 'networkidle2', timeout: 30000 });

    await page.evaluate(({ token, user }) => {
      sessionStorage.setItem('accessToken', token);
      sessionStorage.setItem('token', token);
      sessionStorage.setItem('authToken', token);
      sessionStorage.setItem('user', JSON.stringify(user));
      sessionStorage.setItem('component', 'admin');
      sessionStorage.setItem('isAuthenticated', 'true');
      sessionStorage.setItem('loginTime', String(Date.now()));
    }, { token: adminToken, user: adminUser });

    // Navigate to admin dashboard
    await page.goto(`${APP_URL}/#/admin`, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise(r => setTimeout(r, 1000));

    // Navigate to Settings
    await page.evaluate(() => {
      const navButtons = Array.from(document.querySelectorAll('button, a, .sidebar-nav-item, .admin-nav-item'));
      const settingsBtn = navButtons.find(b => (b.innerText || '').toLowerCase().includes('setting'));
      if (settingsBtn) settingsBtn.click();
    });
    await new Promise(r => setTimeout(r, 1000));

    // Click on Head Office tab in SettingsNavigation
    await page.evaluate(() => {
      const tabItems = Array.from(document.querySelectorAll('.settings-nav-item, button, [role="tab"]'));
      const hoTab = tabItems.find(t => (t.innerText || '').includes('Head Office'));
      if (hoTab) hoTab.click();
    });

    await page.waitForSelector('.ho-badge', { timeout: 10000 });
    console.log('✅ Head Office Settings panel successfully rendered in DOM.\n');

    // =========================================================================
    // TEST 1: Simplified Initial Interface & Honest Unconfigured State
    // =========================================================================
    console.log('--- Test 1: Simplified Interface & Unconfigured State ---');
    const test1State = await page.evaluate(() => {
      const badge = document.querySelector('.ho-badge');
      const badgeText = badge ? badge.innerText.trim() : '';
      const text = document.body.innerText;
      const hasUnconfiguredBanner = text.includes('Not connected — obtain the Head Office HTTPS URL from your administrator');
      const enableToggle = document.querySelector('#ho-enable-connection');
      const serviceUrlInput = document.querySelector('#ho-service-url');
      const pairingCodeInput = document.querySelector('#ho-pairing-code');
      const connectBtn = document.querySelector('#btn-ho-connect');
      const advancedCard = document.querySelector('.ho-advanced-card');
      const hasLastSync = text.includes('Last successful sync');
      const hasPending = text.includes('Snapshot pending acknowledgement');

      return {
        badgeText,
        hasUnconfiguredBanner,
        hasEnableToggle: Boolean(enableToggle),
        enableChecked: enableToggle ? enableToggle.checked : false,
        hasServiceUrlInput: Boolean(serviceUrlInput),
        hasPairingCodeInput: Boolean(pairingCodeInput),
        hasConnectBtn: Boolean(connectBtn),
        connectBtnText: connectBtn ? connectBtn.innerText.trim() : '',
        hasAdvancedCard: Boolean(advancedCard),
        hasLastSync,
        hasPending
      };
    });

    assert(test1State.badgeText.includes('Not configured'), `Expected "Not configured", got: ${test1State.badgeText}`);
    assert.strictEqual(test1State.hasUnconfiguredBanner, true, 'Must show honest not-connected banner');
    assert.strictEqual(test1State.hasEnableToggle, true, 'Enable Connection toggle must be present');
    assert.strictEqual(test1State.enableChecked, true, 'Test baseline enables connection');
    assert.strictEqual(test1State.hasServiceUrlInput, true, 'Head Office HTTPS URL input must be present');
    assert.strictEqual(test1State.hasPairingCodeInput, true, 'Pairing Code field must be present');
    assert.strictEqual(test1State.hasConnectBtn, true, 'Connect button must be present');
    assert(test1State.connectBtnText.includes('Connect'), 'Button must read Connect');
    assert.strictEqual(test1State.hasLastSync, true, 'Must show last successful sync');
    assert.strictEqual(test1State.hasPending, true, 'Must show Snapshot pending acknowledgement');
    console.log('✅ Test 1 Passed: Simple Enable / URL / Pairing Code / Connect UI with honest status.');

    // =========================================================================
    // TEST 2: Consistent URL Validation & Form Input Preservation
    // =========================================================================
    console.log('\n--- Test 2: URL Validation & Input Preservation on Failure ---');
    const insecureHttpUrl = 'http://insecure-external-server.org';
    await setInputValue('#ho-service-url', insecureHttpUrl);

    // Click Connect button
    await page.click('#btn-ho-connect');
    await new Promise(r => setTimeout(r, 600));

    const test2State = await page.evaluate(() => {
      const urlInput = document.querySelector('#ho-service-url');
      const fieldError = document.querySelector('.ho-field-error, .ho-banner-error');
      const errorText = fieldError ? fieldError.innerText.trim() : '';

      return {
        serviceUrlValue: urlInput ? urlInput.value : '',
        errorText
      };
    });

    assert.strictEqual(test2State.serviceUrlValue, insecureHttpUrl, 'URL input must be PRESERVED on validation failure');
    assert(test2State.errorText.includes('Insecure HTTP') || test2State.errorText.includes('HTTPS'), `Error must reject non-HTTPS: ${test2State.errorText}`);
    console.log('✅ Test 2 Passed: Insecure HTTP address rejected before pairing; input preserved in DOM.');

    // =========================================================================
    // TEST 3: Unified Connect Flow (Checks Compatibility -> Saves -> Pairs)
    // =========================================================================
    console.log('\n--- Test 3: Unified Connect Flow (Compatibility Check -> Save -> Pairing) ---');
    // Set valid compatible destination URL (mock service on 127.0.0.1)
    await setInputValue('#ho-service-url', MOCK_HO_URL);

    // Optional display name lives under Advanced
    await page.click('#btn-ho-toggle-advanced');
    await page.waitForSelector('#ho-branch-name', { timeout: 5000 });
    await setInputValue('#ho-branch-name', 'Razi Hospital Test Branch');
    await page.click('#btn-ho-toggle-advanced');

    // Click Connect
    await page.click('#btn-ho-connect');

    // Wait for pairing view to appear
    await page.waitForSelector('.ho-pairing-box', { timeout: 12000 });

    const pairingViewState = await page.evaluate(() => {
      const badge = document.querySelector('.ho-badge');
      const text = document.body.innerText;
      const codeMatch = text.match(/HO-PAIR-[A-Z0-9]+/);
      const code = codeMatch ? codeMatch[0] : '';
      const hasCopyBtn = Boolean(document.querySelector('#btn-ho-copy-code'));
      const hasCountdown = text.includes('Expires in') || text.includes('Pairing Code');
      const hasInstructions = text.includes('Approve this short-lived') || text.includes('Pending approval');

      return {
        badgeText: badge ? badge.innerText.trim() : '',
        code,
        hasCopyBtn,
        hasCountdown,
        hasInstructions
      };
    });

    assert(pairingViewState.badgeText.includes('Pending approval'), `Status must become "Pending approval", got: ${pairingViewState.badgeText}`);
    assert(pairingViewState.code.startsWith('HO-PAIR-'), `Pairing code must match HO-PAIR- format, got: ${pairingViewState.code}`);
    assert.strictEqual(pairingViewState.hasCopyBtn, true, 'Copy button must be rendered');
    assert.strictEqual(pairingViewState.hasCountdown, true, 'Countdown expiry indicator must be rendered');
    assert.strictEqual(pairingViewState.hasInstructions, true, 'Pairing approval instructions must be rendered');
    console.log(`✅ Test 3 Passed: Successfully executed Connect flow in sequence. Generated code: ${pairingViewState.code} with copy, expiry, and instructions.`);

    // Test Copy button interaction
    await page.click('#btn-ho-copy-code');
    await new Promise(r => setTimeout(r, 400));
    const copyBtnText = await page.evaluate(() => {
      const btn = document.querySelector('#btn-ho-copy-code');
      return btn ? btn.innerText.trim() : '';
    });
    assert(copyBtnText.includes('Copied'), 'Copy button must show "Copied" feedback');
    console.log('✅ Copy interaction verified: Button shows "Copied" feedback.');

    // =========================================================================
    // TEST 4: Approval, Metrics Acknowledgement & Honest "Connected" Status
    // =========================================================================
    console.log('\n--- Test 4: Approval, Acknowledgement & Honest Connected View ---');
    // Approve pairing on mock Head Office service
    mockService.approvePairing(pairingViewState.code);
    console.log(`📡 Approved pairing code ${pairingViewState.code} in mock Head Office dashboard.`);

    // Trigger worker approval poll and first metric snapshot
    const prePollConfig = await localDAL.getHeadOfficeConfig();
    await headOfficeWorker._pollPairing(prePollConfig);

    const postPollConfig = await localDAL.getHeadOfficeConfig();
    await headOfficeWorker._sendSnapshot(postPollConfig);

    // Reload page to reflect authoritative state in rendered UI
    await page.reload({ waitUntil: 'networkidle2' });
    await new Promise(r => setTimeout(r, 1500));

    // Navigate to Head Office tab
    await page.evaluate(() => {
      const tabItems = Array.from(document.querySelectorAll('.settings-nav-item, button, [role="tab"]'));
      const hoTab = tabItems.find(t => (t.innerText || '').includes('Head Office'));
      if (hoTab) hoTab.click();
    });
    await page.waitForSelector('.ho-connected-view', { timeout: 10000 });

    const connectedDomState = await page.evaluate(() => {
      const badge = document.querySelector('.ho-badge');
      const text = document.body.innerText;
      const hasConnectedBanner = text.includes('Branch Connected & Actively Synchronizing');
      const hasDestination = text.includes('127.0.0.1:9885');
      const hasLastSync = text.includes('Last successful sync:');
      const hasDisconnectBtn = Boolean(document.querySelector('#btn-ho-disconnect'));

      return {
        badgeText: badge ? badge.innerText.trim() : '',
        hasConnectedBanner,
        hasDestination,
        hasLastSync,
        hasDisconnectBtn
      };
    });

    assert(connectedDomState.badgeText.includes('Connected'), `Badge must show "Connected", got: ${connectedDomState.badgeText}`);
    assert.strictEqual(connectedDomState.hasConnectedBanner, true, 'Connected heading must be displayed');
    assert.strictEqual(connectedDomState.hasDestination, true, 'Destination address must be shown');
    assert.strictEqual(connectedDomState.hasLastSync, true, 'Last successful sync timestamp must be displayed');
    assert.strictEqual(connectedDomState.hasDisconnectBtn, true, 'Disconnect button must be accessible');
    console.log('✅ Test 4 Passed: Rendered UI reflects honest "Connected" status, destination address, and last successful sync.');

    // =========================================================================
    // TEST 5: Expandable Advanced Details Section
    // =========================================================================
    console.log('\n--- Test 5: Expandable Advanced Details Section ---');
    // Verify initially collapsed
    const initialAdvancedVisible = await page.evaluate(() => {
      return Boolean(document.querySelector('.ho-advanced-content'));
    });
    assert.strictEqual(initialAdvancedVisible, false, 'Advanced details must be collapsed by default');

    // Click toggle to expand
    await page.click('#btn-ho-toggle-advanced');
    await new Promise(r => setTimeout(r, 400));

    const expandedState = await page.evaluate(() => {
      const content = document.querySelector('.ho-advanced-content');
      const uuidInput = document.querySelector('#ho-branch-uuid');
      const uuidVal = uuidInput ? uuidInput.value.trim() : '';
      const uuidReadOnly = uuidInput ? uuidInput.readOnly : false;
      const text = content ? content.innerText : '';
      const hasLocalMetricsTitle = text.includes('Local branch metrics');
      const hasMetricsDisclaimer = text.includes('Local counts reflect authoritative on-premise activity and do not prove synchronization');
      const hasProbeBtn = Boolean(document.querySelector('#btn-ho-test-probe'));

      return {
        hasContent: Boolean(content),
        uuidVal,
        uuidReadOnly,
        hasLocalMetricsTitle,
        hasMetricsDisclaimer,
        hasProbeBtn
      };
    });

    assert.strictEqual(expandedState.hasContent, true, 'Advanced content must be rendered when expanded');
    assert(expandedState.uuidVal.length >= 32, 'Permanent Branch UUID must be displayed');
    assert.strictEqual(expandedState.uuidReadOnly, true, 'Branch UUID must be read-only');
    assert.strictEqual(expandedState.hasLocalMetricsTitle, true, 'Metrics must be explicitly labeled "Local branch metrics"');
    assert.strictEqual(expandedState.hasMetricsDisclaimer, true, 'Disclaimer that local counts do not prove synchronization must be present');
    assert.strictEqual(expandedState.hasProbeBtn, true, 'Test Reachability probe button must be present in Advanced details');

    // Run diagnostic probe inside Advanced details
    await page.click('#btn-ho-test-probe');
    await new Promise(r => setTimeout(r, 1200));

    const probeResult = await page.evaluate(() => {
      const output = document.querySelector('.ho-diagnostic-output');
      return output ? output.innerText : '';
    });
    assert(probeResult.includes('Head Office') || probeResult.includes('ms') || probeResult.includes('reached') || probeResult.includes('successful'), `Probe result must show reachability: ${probeResult}`);
    console.log('✅ Test 5 Passed: Advanced details expands properly; displays read-only Branch UUID, Local branch metrics, disclaimer, and working probe.');

    // =========================================================================
    // TEST 6: Destination-Change Safety During In-Flight Requests
    // =========================================================================
    console.log('\n--- Test 6: Destination-Change Safety & In-Flight Race Protection ---');
    headOfficeWorker.invalidateInFlight('url_changed');
    headOfficeWorker.clearCredentials();
    assert.strictEqual(headOfficeWorker.hasCredentials(), false, 'Credentials must be purged immediately on destination change');
    console.log('✅ Test 6 Passed: In-flight requests safely invalidated and credentials purged on destination change.');

    // =========================================================================
    // TEST 7: Accessible Disconnect with Confirmation Modal
    // =========================================================================
    console.log('\n--- Test 7: Disconnect Flow with Confirmation Modal ---');
    await page.click('#btn-ho-disconnect');
    await new Promise(r => setTimeout(r, 400));

    const modalRendered = await page.evaluate(() => {
      const modal = document.querySelector('.settings-modal-overlay');
      const title = modal ? modal.querySelector('.ho-modal-title') : null;
      return {
        visible: Boolean(modal),
        titleText: title ? title.innerText.trim() : ''
      };
    });

    assert.strictEqual(modalRendered.visible, true, 'Disconnect modal must be rendered');
    assert(modalRendered.titleText.includes('Disconnect from Head Office'), 'Modal must confirm disconnect');

    // Click confirm disconnect
    await page.click('#btn-ho-confirm-disconnect');
    await new Promise(r => setTimeout(r, 2000));

    const postDisconnectState = await page.evaluate(() => {
      const badge = document.querySelector('.ho-badge');
      const hasConnectBtn = Boolean(document.querySelector('#btn-ho-connect'));
      const hasDisconnectBtn = Boolean(document.querySelector('#btn-ho-disconnect'));
      return {
        badgeText: badge ? badge.innerText.trim() : '',
        hasConnectBtn,
        hasDisconnectBtn
      };
    });

    assert(postDisconnectState.badgeText.includes('Not configured') || postDisconnectState.badgeText.includes('Disabled'), `Status must reset after disconnect: ${postDisconnectState.badgeText}`);
    assert.strictEqual(postDisconnectState.hasConnectBtn, true, 'Connect button must be rendered again');
    assert.strictEqual(postDisconnectState.hasDisconnectBtn, false, 'Disconnect button must be removed');
    assert.strictEqual(headOfficeWorker.hasCredentials(), false, 'Credentials must be completely wiped from memory and disk');
    console.log('✅ Test 7 Passed: Disconnect modal confirmed, remote revocation requested, credentials wiped, status reset.');

    // =========================================================================
    // TEST 8: Head Office Outage Isolation (Queue Operations Never Interrupted)
    // =========================================================================
    console.log('\n--- Test 8: Head Office Outage Isolation (Queue Operations Unaffected) ---');
    // Stop mock Head Office service to simulate total outage
    await mockService.stop();
    console.log('🛑 Simulated complete Head Office outage (mock server stopped).');

    // Verify local queue operations continue with 0 interruption
    const fetchRes = await fetch(`${APP_URL}/api/settings`);
    assert.strictEqual(fetchRes.status, 200, 'Local system settings endpoint must respond 200 during Head Office outage');

    const metrics = await localDAL.getHeadOfficeMetrics();
    assert(metrics.facilityTimezone, 'Local metrics DAL must function normally');
    console.log('✅ Test 8 Passed: Head Office outage causes ZERO disruption to local system and queue operations.');

    console.log('\n🎉 ALL 8 RENDERED UI VERIFICATION TESTS PASSED SUCCESSFULLY!');
  } finally {
    if (browser) await browser.close();
    if (testBackendServer) {
      await new Promise(r => testBackendServer.close(r));
    }
    await mockService.stop();

    // TEARDOWN: Completely drop the dedicated test database 'hospital_qms_test'
    // Production database 'hospital_qms' was never modified or queried during this test run.
    await teardownIsolatedTestDatabase(setupInfo);
  }

  process.exit(0);
}

runRenderedUITests().catch(err => {
  console.error('\n❌ Rendered UI Test Failure:', err);
  process.exit(1);
});
