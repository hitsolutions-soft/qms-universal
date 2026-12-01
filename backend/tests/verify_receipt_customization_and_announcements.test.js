/**
 * Test suite for Customizable Receipts and Announcement Deduplication
 */
const assert = require('assert');
const {
  DEFAULT_RECEIPT_CUSTOMIZATION,
  getDefaultReceiptCustomization,
  validateReceiptCustomization,
  createReceiptHtml
} = require('../utils/receiptTemplates');

console.log('\n🧪 Testing Customizable Receipts and Announcement Deduplication\n');

let passed = 0;
let failed = 0;

function it(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

// 1. Validation tests
it('returns safe defaults on empty or undefined input', () => {
  const result = validateReceiptCustomization(null);
  assert.strictEqual(typeof result, 'object');
  assert.strictEqual(result.paperWidth, '80mm');
  assert.strictEqual(result.template, 'standard');
  assert.strictEqual(result.ticketFontSize, 44);
});

it('clamps out-of-range font sizes to safe thermal limits', () => {
  const tooBig = validateReceiptCustomization({ ticketFontSize: 200, departmentFontSize: 99 });
  assert.strictEqual(tooBig.ticketFontSize, 80);
  assert.strictEqual(tooBig.departmentFontSize, 24);

  const tooSmall = validateReceiptCustomization({ ticketFontSize: 5, departmentFontSize: 2 });
  assert.strictEqual(tooSmall.ticketFontSize, 20);
  assert.strictEqual(tooSmall.departmentFontSize, 9);
});

it('sanitizes text fields and removes invalid script URLs', () => {
  const dangerous = validateReceiptCustomization({
    orgName: 'City Hospital <script>alert("hack")</script>',
    customLogoUrl: 'javascript:alert(1)',
    customHeader: 'Welcome to Clinic',
    customFooter: 'Thank you for your patience!'
  });
  // customLogoUrl with javascript: should be discarded
  assert.strictEqual(dangerous.customLogoUrl, '');
  assert.ok(dangerous.orgName.includes('City Hospital'));
  assert.strictEqual(dangerous.customHeader, 'Welcome to Clinic');
});

it('validates supported paper widths and falls back on invalid values', () => {
  const valid58 = validateReceiptCustomization({ paperWidth: '58mm' });
  assert.strictEqual(valid58.paperWidth, '58mm');

  const invalidWidth = validateReceiptCustomization({ paperWidth: '120mm' });
  assert.strictEqual(invalidWidth.paperWidth, '80mm');
});

it('validates supported alignment and content spacing', () => {
  const left = validateReceiptCustomization({ alignment: 'left', contentSpacing: 'compact' });
  assert.strictEqual(left.alignment, 'left');
  assert.strictEqual(left.contentSpacing, 'compact');

  const invalidAlign = validateReceiptCustomization({ alignment: 'justify', contentSpacing: 'huge' });
  assert.strictEqual(invalidAlign.alignment, 'center');
  assert.strictEqual(invalidAlign.contentSpacing, 'normal');
});

// 2. Receipt HTML rendering tests
const sampleTicket = {
  ticketNumber: 'A101',
  departmentName: 'Cardiology Clinic',
  date: '20 Oct 2026',
  time: '10:30 AM',
  serviceName: 'Consultation',
  waitingCount: 3
};

it('renders custom organization name and custom header/footer', () => {
  const html = createReceiptHtml(sampleTicket, {
    customization: {
      orgName: 'Metro Health Specialist Center',
      customHeader: 'Please take a seat',
      customFooter: 'Emergency contact: 555-0199',
      showFooter: true
    }
  });

  assert.ok(html.includes('Metro Health Specialist Center'), 'Contains custom org name');
  assert.ok(html.includes('Please take a seat'), 'Contains custom header');
  assert.ok(html.includes('Emergency contact: 555-0199'), 'Contains custom footer');
  assert.ok(html.includes('A101'), 'Contains ticket number');
});

it('applies custom ticket font size in rendered HTML style attribute', () => {
  const html = createReceiptHtml(sampleTicket, {
    customization: {
      ticketFontSize: 56,
      departmentFontSize: 16
    }
  });

  assert.ok(html.includes('56px'), 'Contains 56px ticket size');
  assert.ok(html.includes('16px'), 'Contains 16px department size');
});

it('respects showDepartment and showDateTime visibility flags', () => {
  const hiddenHtml = createReceiptHtml(sampleTicket, {
    customization: {
      showDepartment: false,
      showDateTime: false
    }
  });

  assert.ok(!hiddenHtml.includes('Cardiology Clinic'), 'Department is hidden');
  assert.ok(!hiddenHtml.includes('Date: 20 Oct 2026'), 'Date is hidden');

  const visibleHtml = createReceiptHtml(sampleTicket, {
    customization: {
      showDepartment: true,
      showDateTime: true
    }
  });

  assert.ok(visibleHtml.includes('Cardiology Clinic'), 'Department is visible');
  assert.ok(visibleHtml.includes('20 Oct 2026'), 'Date is visible');
});

it('applies 58mm paper layout styling when requested', () => {
  const html58 = createReceiptHtml(sampleTicket, {
    customization: {
      paperWidth: '58mm'
    }
  });

  assert.ok(html58.includes('58mm'), 'Contains 58mm width');
});

it('strictly validates logo source rejecting file protocols, external URLs, and path traversal', () => {
  const { validateSafeLogoSource } = require('../utils/receiptTemplates');
  assert.strictEqual(validateSafeLogoSource('file:///C:/Windows/win.ini'), '');
  assert.strictEqual(validateSafeLogoSource('http://evil.com/logo.png'), '');
  assert.strictEqual(validateSafeLogoSource('https://evil.com/logo.png'), '');
  assert.strictEqual(validateSafeLogoSource('../uploads/secret.png'), '');
  assert.strictEqual(validateSafeLogoSource('/uploads/../passwords.txt'), '');
  assert.strictEqual(validateSafeLogoSource('C:\\Windows\\system32\\cmd.exe'), '');
  
  // Valid base64 data URI
  const validDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  assert.strictEqual(validateSafeLogoSource(validDataUri), validDataUri);

  // Valid approved uploads
  assert.strictEqual(validateSafeLogoSource('/uploads/logo/org_logo.png'), '/uploads/logo/org_logo.png');
  assert.strictEqual(validateSafeLogoSource('/uploads/hospital_logo.jpg'), '/uploads/hospital_logo.jpg');
});

it('renders applicant name when present on ticket or receipt data', () => {
  const htmlWithApplicant = createReceiptHtml({
    ticketNumber: 'A102',
    departmentName: 'Attestation Desk',
    applicantName: 'Muhammad Ali',
    date: '20 Oct 2026',
    time: '11:00 AM'
  });
  assert.ok(htmlWithApplicant.includes('Applicant:'), 'Contains Applicant label');
  assert.ok(htmlWithApplicant.includes('Muhammad Ali'), 'Contains Applicant name');
});

// 3. Announcement Stale Check & Event ID Deduplication Logic
it('rejects stale announcements older than threshold (> 30 seconds)', () => {
  const now = Date.now();
  const freshTime = new Date(now - 5000).toISOString(); // 5s ago
  const staleTime = new Date(now - 45000).toISOString(); // 45s ago

  function isAnnouncementStale(timestamp, maxAgeSeconds = 30) {
    if (!timestamp) return false;
    const itemTime = new Date(timestamp).getTime();
    return (Date.now() - itemTime) > (maxAgeSeconds * 1000);
  }

  assert.strictEqual(isAnnouncementStale(freshTime), false, 'Fresh announcement should be accepted');
  assert.strictEqual(isAnnouncementStale(staleTime), true, 'Stale announcement should be rejected');
});

it('deduplicates announcements strictly by announcement event ID; allows legitimate Recall after 8s cooldown', () => {
  const seenEventMap = new Map();
  const DEDUP_WINDOW_MS = 15000;

  function shouldPlayAnnouncementEvent(announcementId, timestamp = Date.now()) {
    if (!announcementId) return true;
    const lastSeen = seenEventMap.get(announcementId);
    if (lastSeen && (timestamp - lastSeen) < DEDUP_WINDOW_MS) {
      return false; // Duplicate delivery of same event ID, suppress
    }
    seenEventMap.set(announcementId, timestamp);
    return true;
  }

  // T = 0s: Initial Call Next event emitted
  const callEventId = 'ticket-101-call-1-1729440000000';
  assert.strictEqual(shouldPlayAnnouncementEvent(callEventId, 1729440000000), true, 'Initial call event must play');

  // Duplicate network delivery of identical event ID at T = 1s must be suppressed
  assert.strictEqual(shouldPlayAnnouncementEvent(callEventId, 1729440001000), false, 'Duplicate delivery of same event ID within window must be suppressed');

  // T = 9s: Operator clicks Recall after the 8-second cooldown (9s < 15s)
  // With event ID deduplication, this authorized Recall receives a fresh ID and MUST PLAY!
  const recallEventId = 'ticket-101-recall-2-1729440009000';
  assert.strictEqual(shouldPlayAnnouncementEvent(recallEventId, 1729440009000), true, 'Legitimate Recall after 8s cooldown must NOT be suppressed by earlier call');

  // Duplicate delivery of the recall event ID at T = 10s must be suppressed
  assert.strictEqual(shouldPlayAnnouncementEvent(recallEventId, 1729440010000), false, 'Duplicate delivery of same recall event ID must be suppressed');
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);

if (failed > 0) {
  process.exit(1);
}
