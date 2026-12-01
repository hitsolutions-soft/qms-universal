/**
 * Verification Script: Dynamic Organization Branding & Persistence Test
 * 
 * Verifies:
 * 1. Zero hardcoded "Alkhidmat Raazi Hospital" in source code
 * 2. Unconfigured / default fallback displays neutral "Queue Management System"
 * 3. Setting a custom organization name persists to database via dal & /api/settings
 * 4. Custom organization name is returned by API and preserved across reloads
 * 5. Printing service createTicketContent renders custom organization name (and neutral fallback when empty)
 * 6. Electron receipt template (renderControlledReceiptHtml) renders custom organization name (and neutral fallback when empty)
 * 7. Verification that database columns and API fields remain backwards compatible (e.g. hospital_name / hospitalName)
 */

const http = require('http');
const path = require('path');
const fs = require('fs');
const jwt = require('../backend/node_modules/jsonwebtoken');

const BASE_URL = 'http://localhost:5000';

function httpRequest(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath.startsWith('http') ? urlPath : `${BASE_URL}${urlPath}`);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      timeout: 10000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch (e) { parsed = data; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });

    req.on('error', (err) => reject(err));
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

let passedCount = 0;
let failedCount = 0;

function assertCheck(name, condition, extraInfo = '') {
  if (condition) {
    console.log(`✅ PASS: ${name}${extraInfo ? ` (${extraInfo})` : ''}`);
    passedCount++;
  } else {
    console.error(`❌ FAIL: ${name}${extraInfo ? ` (${extraInfo})` : ''}`);
    failedCount++;
  }
}

async function run() {
  console.log('='.repeat(70));
  console.log('BRANDING & DYNAMIC ORGANIZATION NAME VERIFICATION SUITE');
  console.log('='.repeat(70));

  // 1. Check Printing Service module
  console.log('\n--- 1. Testing Printing Service HTML Template ---');
  const { PrintingSystem } = require('../backend/services/printingService');
  const ps = new PrintingSystem();

  // Test with custom organization name
  const customTicket = {
    ticketNumber: 'A001',
    departmentCode: 'DEP',
    departmentName: 'Customer Care',
    hospitalName: 'Apex Healthcare & Diagnostics',
    city: 'Metropolis'
  };
  const htmlCustom = ps.createTicketContent(customTicket);
  assertCheck('PrintingService renders custom organization name', htmlCustom.includes('Apex Healthcare & Diagnostics'));
  assertCheck('PrintingService does not render legacy hospital hardcoding', !htmlCustom.includes('ALKHIDMAT RAAZI HOSPITAL'));

  // Test with fallback (empty / unconfigured name)
  const fallbackTicket = {
    ticketNumber: 'A002',
    departmentCode: 'DEP',
    departmentName: 'General Inquiry'
  };
  const htmlFallback = ps.createTicketContent(fallbackTicket);
  assertCheck('PrintingService fallback uses neutral "Queue Management System"', htmlFallback.includes('Queue Management System'));
  assertCheck('PrintingService fallback has no "Alkhidmat Raazi Hospital"', !htmlFallback.includes('ALKHIDMAT'));

  // 2. Check main.js renderControlledReceiptHtml logic
  console.log('\n--- 2. Testing main.js Receipt HTML Generation ---');
  const mainJsContent = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assertCheck('main.js does not contain hardcoded "ALKHIDMAT RAAZI HOSPITAL"', !mainJsContent.includes('ALKHIDMAT RAAZI HOSPITAL'));
  assertCheck('main.js uses "Queue Management System" as receipt fallback', mainJsContent.includes("'Queue Management System'"));

  // 3. Test API Settings endpoint and persistence
  console.log('\n--- 3. Testing Backend /api/settings API ---');
  try {
    const getRes = await httpRequest('GET', '/api/settings');
    assertCheck('GET /api/settings returns 200 OK', getRes.status === 200);
    const initialSettings = getRes.body;
    console.log(`   Current saved hospitalName: "${initialSettings?.hospitalName || initialSettings?.hospital_name}"`);

    // Verify fields
    assertCheck('Settings response includes hospital_name or hospitalName', Boolean(initialSettings?.hospital_name !== undefined || initialSettings?.hospitalName !== undefined));

    // Test saving an organization name via DAL & authenticated API
    console.log('\n--- 4. Testing Organization Name Persistence ---');
    const testOrgName = 'Global Care Medical Center';
    const originalName = initialSettings?.hospitalName || initialSettings?.hospital_name || 'Queue Management System';

    // Connect to database to query real admin user
    require('dotenv').config({ path: path.join(__dirname, '..', 'backend', '.env') });
    const dbManager = require('../backend/config/database');
    await dbManager.connect();

    const dal = require('../backend/config/dal');
    const adminUsers = await dal.getUsers({ role: 'admin' });
    const realAdmin = (adminUsers && adminUsers.length > 0) ? adminUsers[0] : null;

    if (!realAdmin) {
      throw new Error('No admin user found in database to execute authenticated settings test.');
    }

    const jwtSecret = process.env.JWT_SECRET || 'your-jwt-secret-key-here';
    const tokenVersion = (typeof realAdmin.token_version === 'number')
      ? realAdmin.token_version
      : ((realAdmin.permissions && typeof realAdmin.permissions.token_version === 'number') ? realAdmin.permissions.token_version : 1);

    const adminToken = jwt.sign(
      {
        userId: realAdmin.id,
        id: realAdmin.id,
        username: realAdmin.username,
        role: 'admin',
        tokenVersion: tokenVersion
      },
      jwtSecret,
      { expiresIn: '1h' }
    );

    // Update settings via PUT /api/settings with admin auth
    const putRes = await httpRequest('PUT', '/api/settings', {
      hospital_name: testOrgName,
      hospitalName: testOrgName
    }, {
      'Authorization': `Bearer ${adminToken}`
    });
    assertCheck('PUT /api/settings with auth returns 200 OK', putRes.status === 200);

    // Verify GET immediately reflects updated organization name
    const verifyRes = await httpRequest('GET', '/api/settings');
    const updatedName = verifyRes.body?.hospitalName || verifyRes.body?.hospital_name;
    assertCheck('Updated organization name persisted and returned by GET /api/settings', updatedName === testOrgName, `Expected "${testOrgName}", got "${updatedName}"`);

    // Restore original organization name to avoid dirtying local database
    const restoreRes = await httpRequest('PUT', '/api/settings', {
      hospital_name: originalName,
      hospitalName: originalName
    }, {
      'Authorization': `Bearer ${adminToken}`
    });
    assertCheck('Original organization name restored successfully', restoreRes.status === 200);

    const recheckRes = await httpRequest('GET', '/api/settings');
    const recheckName = recheckRes.body?.hospitalName || recheckRes.body?.hospital_name;
    assertCheck('Restored organization name matches original', recheckName === originalName, `Current: "${recheckName}"`);
  } catch (err) {
    console.error('API test error:', err.message);
    assertCheck('API settings endpoint reachable', false, err.message);
  }

  // 5. Source Code Audit for Hardcoded Branding
  console.log('\n--- 5. Source Code Audit ---');
  const srcFilesToCheck = [
    'frontend/src/components/InitialSetup.js',
    'frontend/src/components/settings/tabs/GeneralSettings.js',
    'frontend/src/components/settings/tabs/DisplaySettings.js',
    'frontend/src/components/settings/tabs/AdvertisementSettings.js',
    'frontend/src/components/settings/tabs/MaintenanceSettings.js',
    'frontend/src/components/settings/SettingsNavigation.js',
    'frontend/src/components/UniversalLogin.js',
    'frontend/src/components/ReportsTab.js',
    'frontend/src/components/DispenserManagement.js',
    'frontend/src/components/DisplayManagement.js',
    'frontend/src/components/DisplayManager.js',
    'frontend/src/pages/AdminDashboard.js',
    'frontend/src/pages/CounterSelection.js',
    'frontend/src/pages/TicketDispenser.js',
    'frontend/src/pages/WaitingArea.js',
    'frontend/src/pages/DepartmentDisplay.js',
    'frontend/src/pages/ReceptionDisplay.js',
    'frontend/src/pages/DisplayScreen.js',
    'frontend/src/context/SettingsContext.js',
    'frontend/src/services/settingsService.js',
    'frontend/src/services/displayService.js',
    'backend/services/printingService.js',
    'backend/services/headOfficeWorker.js',
    'backend/routes/headOffice.js',
    'backend/server.js',
    'main.js'
  ];

  let hardcodedLeaks = 0;
  for (const relPath of srcFilesToCheck) {
    const fullPath = path.join(__dirname, '..', relPath);
    if (fs.existsSync(fullPath)) {
      const content = fs.readFileSync(fullPath, 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (line.includes('Alkhidmat Raazi Hospital') || line.includes('ALKHIDMAT RAAZI HOSPITAL')) {
          // Allow the legacy placeholder detection method in InitialSetup.js
          if (relPath.includes('InitialSetup.js') && (line.includes('trimmed ===') || line.includes('isDefaultOrPlaceholderName'))) {
            return;
          }
          console.error(`   Leak found in ${relPath}:${idx + 1}: ${line.trim()}`);
          hardcodedLeaks++;
        }
      });
    }
  }
  assertCheck('Source files have zero hardcoded "Alkhidmat Raazi Hospital" branding leaks', hardcodedLeaks === 0, `${hardcodedLeaks} leaks found`);

  // 6. Check InitialSetup.js labels
  console.log('\n--- 6. Setup Wizard Generic Labels ---');
  const initialSetupContent = fs.readFileSync(path.join(__dirname, '..', 'frontend/src/components/InitialSetup.js'), 'utf8');
  assertCheck('InitialSetup uses "Organization name" label', initialSetupContent.includes('Organization name'));
  assertCheck('InitialSetup uses "Organization logo" label', initialSetupContent.includes('Organization logo'));
  assertCheck('InitialSetup uses "Organization address" label', initialSetupContent.includes('Organization address'));
  assertCheck('InitialSetup keeps input id "input-hospital-name" for test compatibility', initialSetupContent.includes('id="input-hospital-name"'));

  console.log('\n' + '='.repeat(70));
  console.log(`RESULTS: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log('='.repeat(70));

  if (failedCount > 0) {
    process.exit(1);
  }
}

run().catch(err => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
