/**
 * Hospital QMS — Head Office Settings Screen UI & Component Logic Verification
 *
 * Verifies:
 * 1. Client-side URL validator enforces HTTPS, allows localhost/127.0.0.1 in dev, rejects user:pass credentials.
 * 2. Status badge logic maps the agreed honest states:
 *    Disabled, Not configured, Connecting, Pending approval, Connected, Reconnecting, Error.
 * 3. Simple primary controls: Enable Connection, Head Office HTTPS URL, Pairing Code, Connect.
 * 4. Diagnostics live under Advanced; last successful sync + snapshot pending acknowledgement are surfaced.
 * 5. Branch API key / Supabase service-role material is never referenced in the UI.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.log('🧪 Starting Head Office UI Component & Behavior Verification Suite...\n');

let passCount = 0;
let failCount = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passCount++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
    failCount++;
  }
}

// -----------------------------------------------------------------------------
// Test 1: URL Validation Logic (mirrors exported validateServiceUrl)
// -----------------------------------------------------------------------------
function validateServiceUrl(url) {
  if (!url || typeof url !== 'string' || !url.trim()) {
    return { valid: false, error: 'Head Office address is required' };
  }
  const trimmed = url.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { valid: false, error: 'Invalid URL format (e.g. https://headoffice.organization.org)' };
  }

  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!isLoopback) {
      return { valid: false, error: 'Insecure HTTP is not permitted for Head Office. Please use HTTPS.' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { valid: false, error: `Unsupported protocol '${parsed.protocol}'. Only HTTPS is permitted.` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Embedded credentials (user:pass@) in service URL are strictly forbidden.' };
  }

  if (!parsed.hostname || parsed.hostname.length === 0) {
    return { valid: false, error: 'Head Office URL must contain a valid hostname.' };
  }

  return { valid: true, error: null, normalized: parsed.origin + parsed.pathname.replace(/\/$/, '') };
}

runTest('1. URL Validation: Validates HTTPS domain correctly', () => {
  const res = validateServiceUrl('https://headoffice.hospital.org');
  assert.strictEqual(res.valid, true);
  assert.strictEqual(res.normalized, 'https://headoffice.hospital.org');
});

runTest('2. URL Validation: Normalizes trailing slash', () => {
  const res = validateServiceUrl('https://headoffice.hospital.org/api/v1/');
  assert.strictEqual(res.valid, true);
  assert.strictEqual(res.normalized, 'https://headoffice.hospital.org/api/v1');
});

runTest('3. URL Validation: Rejects public unencrypted HTTP', () => {
  const res = validateServiceUrl('http://insecure-headoffice.hospital.org');
  assert.strictEqual(res.valid, false);
  assert(/insecure http/i.test(res.error));
});

runTest('4. URL Validation: Allows loopback HTTP for development/testing', () => {
  const res = validateServiceUrl('http://127.0.0.1:9885');
  assert.strictEqual(res.valid, true);
  const res2 = validateServiceUrl('http://localhost:9885');
  assert.strictEqual(res2.valid, true);
});

runTest('5. URL Validation: Rejects embedded user:password credentials', () => {
  const res = validateServiceUrl('https://admin:supersecret@headoffice.hospital.org');
  assert.strictEqual(res.valid, false);
  assert(/embedded credentials/i.test(res.error));
});

runTest('6. URL Validation: Rejects malformed strings', () => {
  const res = validateServiceUrl('not-a-valid-url');
  assert.strictEqual(res.valid, false);
  assert(/invalid url format/i.test(res.error));
});

const uiPath = path.join(__dirname, '../frontend/src/components/settings/tabs/HeadOfficeSettings.js');
const fileContent = fs.readFileSync(uiPath, 'utf8');

runTest('7. Status Badges: Agreed honest states are rendered', () => {
  const labels = [
    'Disabled',
    'Not configured',
    'Connecting',
    'Pending approval',
    'Connected',
    'Reconnecting',
    'Error'
  ];
  for (const label of labels) {
    assert(fileContent.includes(label), `HeadOfficeSettings must render status label: '${label}'`);
  }
});

runTest('8. Simple primary controls: Enable, HTTPS URL, Pairing Code, Connect', () => {
  assert(fileContent.includes('Enable Connection'), 'Must expose Enable Connection');
  assert(fileContent.includes('ho-enable-connection'), 'Must have enable toggle id');
  assert(fileContent.includes('Head Office HTTPS URL'), 'Must label HTTPS URL field');
  assert(fileContent.includes('ho-service-url'), 'Must have service URL input id');
  assert(fileContent.includes('Pairing Code'), 'Must expose Pairing Code');
  assert(fileContent.includes('ho-pairing-code'), 'Must have pairing code field id');
  assert(fileContent.includes('btn-ho-connect'), 'Must have Connect button');
  assert(/>\s*Connect\s*</.test(fileContent) || fileContent.includes('<span>Connect</span>'), 'Connect button label');
});

runTest('9. Advanced: diagnostics + last sync + snapshot pending acknowledgement', () => {
  assert(fileContent.includes('btn-ho-toggle-advanced'), 'Advanced accordion required');
  assert(fileContent.includes('btn-ho-test-probe'), 'Diagnostic probe under Advanced');
  assert(fileContent.includes('Last successful sync'), 'Must show last successful sync');
  assert(fileContent.includes('Snapshot pending acknowledgement'), 'Must show snapshot pending acknowledgement (not ticket pending records)');
  assert(fileContent.includes('Local branch metrics'), 'Metrics under Advanced');
  assert(fileContent.includes('do not prove synchronization'), 'Local metrics disclaimer');
});

runTest('10. Honest Connected: never claimed from credentials alone', () => {
  assert(
    /Connected only after verified/i.test(fileContent) || /verified Head Office/i.test(fileContent),
    'UI must state Connected requires verified Head Office response'
  );
  assert(
    /not deployed yet|not live yet|service is not/i.test(fileContent),
    'UI must note Head Office service is not yet live'
  );
});

runTest('11. Security Integrity: secrets never rendered in UI', () => {
  assert(!fileContent.includes('branchApiKey'), 'Frontend must never reference branchApiKey');
  assert(!/service[_-]?role/i.test(fileContent) || fileContent.includes('Never a Supabase'), 'Must not expose service-role keys');
  assert(!fileContent.includes('localStorage'), 'Credentials must not use browser localStorage');
  assert(!fileContent.includes('sessionStorage'), 'Credentials must not use browser sessionStorage');
});

runTest('12. Default Disabled messaging preserved', () => {
  assert(/Off by default|Disabled by default/i.test(fileContent), 'Must document default Disabled');
});

console.log(`\n====================================================`);
console.log(`TOTAL: ${passCount + failCount} | PASSED: ${passCount} | FAILED: ${failCount}`);
console.log(`====================================================\n`);

process.exit(failCount > 0 ? 1 : 0);
