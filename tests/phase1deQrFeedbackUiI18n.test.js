/**
 * Phase 1D & Phase 1E Verification Test Suite
 *
 * Covers:
 *  - Phase 1D: Opaque QR tracking token security, Head Office Portal fallback,
 *    portrait 80mm/58mm thermal receipt layout, crisp SVG QR rendering,
 *    trackingUrl propagation across all print paths, feedback poster service,
 *    dedicated feedback station route, FeedbackSettingsTab deployments + settings,
 *    and strict ticket / feedback / hybrid device mode separation.
 *  - Phase 1E: EN/UR i18n dictionary parity & RTL direction, SettingsContext lang/dir
 *    & refreshSettings() promise, offline-first zero-CDN index.html, zero FontAwesome
 *    usages, dead duplicate file removal, hoisted DisplaySettings subcomponents,
 *    MaintenanceSettings backup history/restore/schedule UI, universal branding,
 *    and migration compatibility (strictly read-only).
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const readFile = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n    -> ${err.message}`);
    failed++;
  }
}

console.log('\n=== Phase 1D & Phase 1E Verification Suite ===\n');

// ---------------------------------------------------------------------------
// 1. Phase 1D: Secure QR Tracking Tokens & Portal Fallback
// ---------------------------------------------------------------------------
console.log('[1] Phase 1D — Secure QR Tracking & Portal Fallback');

test('tickets.js generates opaque 18-byte base64url tracking token + SHA-256 hash and builds public HTTPS URL without PII', () => {
  const src = readFile('backend/routes/tickets.js');
  assert.ok(src.includes("crypto.randomBytes(18).toString('base64url')"), 'Must generate 18-byte base64url opaque token');
  assert.ok(src.includes("crypto.createHash('sha256').update(rawTrackingToken).digest('hex')"), 'Must store only SHA-256 hash');
  assert.ok(src.includes('branchVault') && src.includes('branchVault.getCachedPortalUrl()'), 'Must fall back to branchVault portalUrl (memory-only cached lookup)');
  // Ticket issuance is a hot path: the portal fallback must never trigger DPAPI/registry vault reads.
  const qrBlock = src.slice(src.indexOf('let trackingUrl = null;'), src.indexOf('populatedTicket.trackingUrl'));
  assert.ok(qrBlock.length > 0, 'Tracking URL block must be locatable');
  assert.ok(!/branchVault\.(getVaultSummary|getCredentials)\(/.test(qrBlock), 'Ticket QR portal fallback must not call blocking vault reads');
  assert.ok(src.includes('dal.getHeadOfficeConfig()'), 'Must fall back to Head Office config via DAL');
  assert.ok(src.includes('validateHeadOfficeUrl(candidateBase, { forceProduction: true })'), 'Must enforce HTTPS/public URL validation');
  assert.ok(src.includes('?t=${encodeURIComponent(rawTrackingToken)}'), 'Tracking URL must only carry opaque ?t= token');
});

// ---------------------------------------------------------------------------
// 2. Phase 1D: Thermal Receipt Portrait Layout & Crisp QR Printing
// ---------------------------------------------------------------------------
console.log('\n[2] Phase 1D — Thermal Receipt QR Printing & Portrait 80mm/58mm Layout');

test('createReceiptHtml embeds crisp thermal-ready SVG QR with quiet zone and #000 modules', () => {
  const receiptTemplates = require(path.join(ROOT, 'backend/utils/receiptTemplates'));
  const html = receiptTemplates.createReceiptHtml({
    ticketNumber: 'A001',
    departmentName: 'General Services',
    waitingCount: 3,
    trackingUrl: 'https://portal.example.org/#/track?t=AbCdEf0123456789_-XyZ123',
    date: '02 Dec 2026',
    time: '10:00 AM'
  }, { paperWidth: '80mm', showQrTracking: true });
  assert.ok(html.includes('<svg') && html.includes('class="qr-code-svg"'), 'Must embed inline SVG QR');
  assert.ok(html.includes('shape-rendering="crispEdges"'), 'Must set crispEdges for 203dpi thermal print clarity');
  assert.ok(html.includes('fill="#fff"') || html.includes('fill="#ffffff"') || html.includes('fill="#FFFFFF"'), 'Must include white quiet-zone background rect');
  assert.ok(html.includes('fill="#000000"') || html.includes('fill="#000"'), 'Must draw high-contrast black QR modules');
});

test('createReceiptHtml outputs explicit 80mm/58mm portrait @page and respects showQrTracking toggle', () => {
  const receiptTemplates = require(path.join(ROOT, 'backend/utils/receiptTemplates'));
  const sampleTicket = {
    ticketNumber: 'A001',
    departmentName: 'General Services',
    waitingCount: 3,
    trackingUrl: 'https://portal.example.org/#/track?t=OpaqueToken12345678901234',
    date: '02 Dec 2026',
    time: '10:00 AM'
  };

  const html80 = receiptTemplates.createReceiptHtml(sampleTicket, { paperWidth: '80mm', showQrTracking: true });
  assert.ok(html80.includes('@page { size: portrait;'), '80mm receipt must enforce portrait orientation in @page');
  assert.ok(html80.includes('class="qr-section"') && html80.includes('<svg'), 'QR section and SVG must render when showQrTracking=true');

  const html58 = receiptTemplates.createReceiptHtml(sampleTicket, { paperWidth: '58mm', showQrTracking: true });
  assert.ok(html58.includes('@page { size: portrait;'), '58mm receipt must enforce portrait orientation in @page');

  const htmlNoQr = receiptTemplates.createReceiptHtml(sampleTicket, { paperWidth: '80mm', showQrTracking: false });
  assert.ok(!htmlNoQr.includes('class="qr-section"'), 'QR section must be omitted when showQrTracking=false');

  const validatedFalse = receiptTemplates.validateReceiptCustomization({ showQrTracking: false });
  assert.strictEqual(validatedFalse.showQrTracking, false, 'validateReceiptCustomization must preserve showQrTracking=false');
  const validatedDefault = receiptTemplates.validateReceiptCustomization({});
  assert.strictEqual(validatedDefault.showQrTracking, true, 'validateReceiptCustomization must default showQrTracking=true');
});

test('trackingUrl is threaded across TicketDispenser, printingService, and server print/preview endpoints', () => {
  const dispSrc = readFile('frontend/src/pages/TicketDispenser.js');
  const printSvcSrc = readFile('backend/services/printingService.js');
  const serverSrc = readFile('backend/server.js');
  const receiptSettingsSrc = readFile('frontend/src/components/settings/tabs/ReceiptSettings.js');

  assert.ok(dispSrc.includes('trackingUrl: res.trackingUrl || ticket.trackingUrl'), 'TicketDispenser must preserve trackingUrl on ticket generation');
  assert.ok(dispSrc.includes('trackingUrl: recovered.trackingUrl || recTicket.trackingUrl'), 'TicketDispenser must preserve trackingUrl on timeout recovery');
  assert.ok(printSvcSrc.includes('trackingUrl,') && printSvcSrc.includes('showQrTracking'), 'printingService executePrintJob must forward trackingUrl and showQrTracking');
  assert.ok(serverSrc.includes('tokenTrackingUrl') && serverSrc.includes('decodedPrint.trackingUrl'), 'server.js must extract trackingUrl from printToken even when Bearer auth is present');
  assert.ok(receiptSettingsSrc.includes('showQrTracking'), 'ReceiptSettings must expose showQrTracking control');
  assert.ok(receiptSettingsSrc.includes('d.name ||') && receiptSettingsSrc.includes('d.dispenserId ||'), 'ReceiptSettings dispenser dropdown must prioritize real name/dispenserId fields');
});

// ---------------------------------------------------------------------------
// 3. Phase 1D: Feedback Deployments, Posters & Device Mode Separation
// ---------------------------------------------------------------------------
console.log('\n[3] Phase 1D — Feedback Deployments, Posters & Device Mode Separation');

test('feedbackPosterService no longer queries missing branch_identity table', () => {
  const src = readFile('backend/services/feedbackPosterService.js');
  assert.ok(!/FROM\s+branch_identity\b/i.test(src), 'Must not query nonexistent branch_identity table');
  assert.ok(src.includes('branchVault') && src.includes('head_office_config'), 'Must resolve branch identity & portal URL from vault/head_office_config');
});

test('feedback route defaults deviceMode to ticket (not feedback)', () => {
  const src = readFile('backend/routes/feedback.js');
  assert.ok(src.includes("row.device_mode || 'ticket'"), 'GET /api/feedback/devices must default device_mode to ticket');
});

test('App.js exposes /feedback-station and optional /display/:displayId?', () => {
  const src = readFile('frontend/src/App.js');
  assert.ok(src.includes('/feedback-station/:questionnaireId?'), 'App.js must expose /feedback-station/:questionnaireId? route');
  assert.ok(src.includes('/display/:displayId?'), 'App.js must support optional /display/:displayId?');
});

test('FeedbackSettingsTab mounts FeedbackDeploymentsTab and exposes publicBaseUrl/qrMode/Head Office pull', () => {
  const src = readFile('frontend/src/components/settings/tabs/FeedbackSettingsTab.js');
  assert.ok(src.includes('FeedbackDeploymentsTab'), 'FeedbackSettingsTab must mount FeedbackDeploymentsTab');
  assert.ok(src.includes('publicBaseUrl') && src.includes('qrMode') && src.includes('qrFallbackToAnonymous'), 'Must expose QR/poster settings');
  assert.ok(src.includes('qrSubmissionsUpserted'), 'Must read canonical qrSubmissionsUpserted response field');
});

test('DispenserManagement strictly separates feedback-only vs hybrid vs ticket dispenser controls', () => {
  const src = readFile('frontend/src/components/DispenserManagement.js');
  assert.ok(src.includes('!isFeedbackOnly') && src.includes("Check Printer Connection"), 'Must hide printer connection controls for feedback-only dispensers');
  assert.ok(src.includes("modalTab === 'feedback'"), 'Must support Feedback Kiosk tab for hybrid dispensers');
  assert.ok(src.includes('Hybrid'), 'Must display Hybrid mode badge');
});

test('FeedbackDispenser supports QR token verification and bilingual loading/offline states', () => {
  const src = readFile('frontend/src/pages/FeedbackDispenser.js');
  assert.ok(src.includes('let qrToken = null') && src.includes('urlTokenMatch'), 'FeedbackDispenser must parse scanned ?t= QR URLs and opaque tokens');
  assert.ok(src.includes('رائے فارم لوڈ ہو رہا ہے'), 'FeedbackDispenser must include Urdu loading copy');
});

// ---------------------------------------------------------------------------
// 4. Phase 1E: Universal UI, EN/UR + RTL & Offline-First
// ---------------------------------------------------------------------------
console.log('\n[4] Phase 1E — EN/UR i18n, RTL Layout, Offline-First & Universal UI');

test('i18n.js has 100% EN/UR key parity and proper RTL/LTR helpers', () => {
  const src = readFile('frontend/src/utils/i18n.js');
  // Parse EN and UR keys cleanly via regex extraction of dictionary blocks
  const enMatch = src.match(/\ben:\s*\{([\s\S]*?)\n  \},\s*\n\s*ur:\s*\{/);
  const urMatch = src.match(/\bur:\s*\{([\s\S]*?)\n  \}\s*\n\};/);
  assert.ok(enMatch && urMatch, 'TRANSLATIONS must contain en and ur blocks');
  const extractKeys = (block) => [...block.matchAll(/['"]([a-zA-Z0-9_.]+)['"]\s*:/g)].map((m) => m[1]);
  const enKeys = new Set(extractKeys(enMatch[1]));
  const urKeys = new Set(extractKeys(urMatch[1]));
  assert.ok(enKeys.size >= 80, `Expected rich dictionary (>= 80 keys), got ${enKeys.size}`);
  const missingInUr = [...enKeys].filter((k) => !urKeys.has(k));
  const missingInEn = [...urKeys].filter((k) => !enKeys.has(k));
  assert.deepStrictEqual(missingInUr, [], `Missing Urdu translations: ${missingInUr.join(', ')}`);
  assert.deepStrictEqual(missingInEn, [], `Extra Urdu keys missing in English: ${missingInEn.join(', ')}`);
});

test('SettingsContext syncs document.documentElement.lang & dir and returns Promise from refreshSettings', () => {
  const src = readFile('frontend/src/context/SettingsContext.js');
  assert.ok(src.includes('document.documentElement.lang = lang'), 'Must sync documentElement.lang');
  assert.ok(src.includes('document.documentElement.dir = dir'), 'Must sync documentElement.dir');
  assert.ok(/const refreshSettings\s*=\s*\(\)\s*=>\s*\{\s*return loadSettings\(\);/s.test(src), 'refreshSettings must return loadSettings() promise');
});

test('index.html has zero external CDN links (offline-first)', () => {
  const html = readFile('frontend/public/index.html');
  assert.ok(!html.includes('cdnjs.cloudflare.com'), 'Must not load FontAwesome from external CDN');
  assert.ok(!html.includes('fonts.googleapis.com'), 'Must not load Google Fonts from external CDN');
});

test('Zero active FontAwesome icon tags remain in frontend/src', () => {
  const found = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|jsx)$/.test(entry.name)) {
        const content = fs.readFileSync(full, 'utf8');
        if (/className=.*fa[srb]?\s+fa-/.test(content)) {
          found.push(path.relative(ROOT, full));
        }
      }
    }
  }
  walk(path.join(ROOT, 'frontend/src'));
  assert.deepStrictEqual(found, [], `Active files still referencing FontAwesome classes: ${found.join(', ')}`);
});

test('All 8 dead/duplicate frontend files have been removed', () => {
  const removed = [
    'frontend/src/components/SystemSettings.js',
    'frontend/src/components/DisplayManager.js',
    'frontend/src/pages/Login.js',
    'frontend/src/pages/CounterInterface.js',
    'frontend/src/components/QueueControl.js',
    'frontend/src/components/ResetSystem.js',
    'frontend/src/components/SystemMaintenance.js',
    'frontend/src/components/feedback/FeedbackManagement.js'
  ];
  const lingering = removed.filter((f) => fs.existsSync(path.join(ROOT, f)));
  assert.deepStrictEqual(lingering, [], `Dead files still present: ${lingering.join(', ')}`);
});

test('DisplaySettings hoists subcomponents outside render and uses valid receipt template enum', () => {
  const src = readFile('frontend/src/components/settings/tabs/DisplaySettings.js');
  const mainIdx = src.indexOf('const DisplaySettings =');
  assert.ok(mainIdx > 0, 'DisplaySettings declaration found');
  for (const comp of ['BackgroundImageCard', 'ColorCard', 'ToggleCard', 'TextCard']) {
    const compIdx = src.indexOf(`const ${comp} =`);
    assert.ok(compIdx > 0 && compIdx < mainIdx, `${comp} must be declared at module scope before DisplaySettings`);
  }
  assert.ok(src.includes('value="large_number"'), 'Receipt layout dropdown must use large_number enum');
  assert.ok(!src.includes('doctor room'), 'DisplaySettings must use universal terminology');
});

test('MaintenanceSettings restores Backup History/Download/Restore/Schedule UI and removes broken purge_audit_logs', () => {
  const src = readFile('frontend/src/components/settings/tabs/MaintenanceSettings.js');
  assert.ok(!src.includes('purge_audit_logs'), 'Broken purge_audit_logs must be removed');
  assert.ok(src.includes('backupService.getHistory'), 'Must load backup history');
  assert.ok(src.includes('backupService.downloadBackup'), 'Must wire downloadBackup');
  assert.ok(src.includes('backupService.restoreBackup'), 'Must wire restoreBackup');
  assert.ok(src.includes('backupService.uploadAndRestoreBackup'), 'Must wire uploadAndRestoreBackup');
  assert.ok(src.includes('backupService.deleteBackup'), 'Must wire deleteBackup');
  assert.ok(src.includes('backupService.updateConfig'), 'Must wire auto-backup schedule config');
  assert.ok(!src.includes('hospital_qms (Local PostgreSQL)'), 'Must use universal Local PostgreSQL fallback');
});

test('GeneralSettings restricts to supported EN/UR languages and raster-only logos matching backend policy', () => {
  const src = readFile('frontend/src/components/settings/tabs/GeneralSettings.js');
  assert.ok(!src.includes('image/svg+xml'), 'Client logo upload must block SVG to match backend security policy');
  assert.ok(!src.includes("code: 'fr'") && !src.includes("code: 'es'") && !src.includes("code: 'ar'"), 'Must only offer supported EN/UR UI languages');
  assert.ok(!src.includes(':5000'), 'Must not hardcode legacy :5000 port');
});

test('RTL logical CSS & mobile responsive feedback rules exist', () => {
  const indexCss = readFile('frontend/src/index.css');
  const fbCss = readFile('frontend/src/components/feedback/FeedbackFormRenderer.css');
  assert.ok(indexCss.includes('[dir="rtl"] select'), 'index.css must flip select chevron in RTL');
  assert.ok(indexCss.includes('padding-inline-end'), 'index.css must use logical padding for select');
  assert.ok(fbCss.includes('@media (max-width: 640px)'), 'FeedbackFormRenderer.css must include mobile breakpoint');
  assert.ok(fbCss.includes('.fb-renderer--rtl .fb-question-label'), 'FeedbackFormRenderer.css must protect Urdu line-height');
});

// ---------------------------------------------------------------------------
// 5. Database Migration Compatibility (Read-Only Check)
// ---------------------------------------------------------------------------
console.log('\n[5] Database Migration Compatibility (Read-Only Verification)');

test('No duplicate migration numbers exist in backend/db/migrations', () => {
  const migDir = path.join(ROOT, 'backend/db/migrations');
  const files = fs.readdirSync(migDir).filter((f) => /^\d+.*\.sql$/i.test(f)).sort();
  assert.ok(files.length >= 50, `Expected >= 50 SQL migrations in backend/db/migrations (got ${files.length})`);
  const seen = new Map();
  const duplicates = [];
  for (const file of files) {
    const prefix = file.match(/^(\d+)/)[1];
    if (seen.has(prefix)) {
      duplicates.push(`${prefix}: ${seen.get(prefix)} & ${file}`);
    } else {
      seen.set(prefix, file);
    }
  }
  assert.deepStrictEqual(duplicates, [], `Duplicate migration numbers found: ${duplicates.join('; ')}`);
});

console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) process.exit(1);
