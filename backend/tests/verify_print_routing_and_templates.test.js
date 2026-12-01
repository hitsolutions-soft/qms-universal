/**
 * Isolated verification: explicit print routing, receipt templates, job idempotency.
 * Uses simulated printers only — physical detection/output/cut/speed marked NOT TESTED.
 */
const assert = require('assert');
const path = require('path');
const {
  createReceiptHtml,
  resolveDispenserPrintSettings,
  normalizePrintMode,
  PRINT_MODES,
  RECEIPT_TEMPLATES,
  listReceiptTemplates
} = require('../utils/receiptTemplates');
const { PrintJobTracker, JOB_STATES } = require('../services/printJobTracker');
const { PrintingSystem } = require('../services/printingService');

const SIM_THERMAL = {
  name: 'SIMULATED_Thermal_Receipt_80mm',
  driverName: 'EPSON TM-T88VI Receipt Driver',
  portName: 'USB001',
  isDefault: true,
  isEligible: true,
  isVirtualOrPrompt: false,
  isOffline: false,
  receiptCapability: 'CONFIRMED_THERMAL',
  isConfirmedByAdmin: true,
  status: 'Ready'
};

const SIM_VIRTUAL = {
  name: 'Microsoft Print to PDF',
  driverName: 'Microsoft Print To PDF',
  portName: 'PORTPROMPT:',
  isDefault: false,
  isEligible: false,
  isVirtualOrPrompt: true,
  isOffline: false,
  status: 'Ready'
};

const SIM_AMBIGUOUS = {
  name: 'Office LaserJet Room 2',
  driverName: 'HP Universal Printing PCL 6',
  portName: 'USB002',
  isDefault: false,
  isEligible: true,
  isVirtualOrPrompt: false,
  isOffline: false,
  receiptCapability: 'UNKNOWN',
  isConfirmedByAdmin: false,
  status: 'Ready'
};

function record(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`  ❌ ${name}: ${err.message}`);
    return false;
  }
}

async function run() {
  console.log('\n🧪 Print routing & receipt templates (isolated / simulated)\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (record(name, fn)) passed++;
    else failed++;
  };

  // ── Print mode resolution ──────────────────────────────────────────────
  check('legacy useLocalPrinter true → electron_local', () => {
    assert.strictEqual(normalizePrintMode(undefined, true), PRINT_MODES.ELECTRON_LOCAL);
  });
  check('default / missing → server_printer', () => {
    assert.strictEqual(normalizePrintMode(undefined, false), PRINT_MODES.SERVER_PRINTER);
  });
  check('explicit browser_bridge preserved', () => {
    const s = resolveDispenserPrintSettings({ printMode: 'browser_bridge', printerName: 'X' });
    assert.strictEqual(s.printMode, PRINT_MODES.BROWSER_BRIDGE);
    assert.strictEqual(s.useLocalPrinter, false);
  });
  check('electron_local sets useLocalPrinter flag for compat', () => {
    const s = resolveDispenserPrintSettings({ printMode: 'electron_local' });
    assert.strictEqual(s.useLocalPrinter, true);
  });

  // ── Templates ──────────────────────────────────────────────────────────
  check('lists Compact / Standard / Large Number', () => {
    const ids = listReceiptTemplates().map((t) => t.id);
    assert.deepStrictEqual(ids.sort(), ['compact', 'large_number', 'standard'].sort());
  });

  for (const tpl of Object.values(RECEIPT_TEMPLATES)) {
    for (const width of ['58mm', '80mm']) {
      check(`HTML ${tpl} @ ${width} includes org, number, dept, datetime`, () => {
        const html = createReceiptHtml({
          hospitalName: 'Test Clinic Org',
          hospitalLogo: 'data:image/png;base64,iVBORw0KGgo=',
          ticketNumber: 'A1',
          departmentCode: 'A',
          departmentName: 'Cardiology',
          date: '17 Oct 2026',
          time: '03:30 PM',
          paperWidth: width,
          receiptTemplate: tpl,
          isTestPrint: true
        });
        assert.ok(html.includes('Test Clinic Org'));
        assert.ok(html.includes('A001'), 'leading zeros');
        assert.ok(html.includes('Cardiology'));
        assert.ok(html.includes('17 Oct 2026'));
        assert.ok(html.includes('03:30 PM'));
        assert.ok(html.includes(width));
        assert.ok(html.includes('data:image/png'), 'logo data URI');
        assert.ok(!html.includes('purple'), 'no screen theme colors leaked');
      });
    }
  }

  check('Large Number uses bigger font than Compact', () => {
    const compact = createReceiptHtml({ ticketNumber: 'B2', departmentCode: 'B', receiptTemplate: 'compact', paperWidth: '80mm' });
    const large = createReceiptHtml({ ticketNumber: 'B2', departmentCode: 'B', receiptTemplate: 'large_number', paperWidth: '80mm' });
    const compactSize = Number((compact.match(/font-size:\s*(\d+)px/) || [])[1] || 0);
    // number class appears later — check for 64px in large
    assert.ok(large.includes('64px') || large.includes('48px'));
    assert.ok(compact.includes('36px') || compact.includes('28px'));
    assert.notStrictEqual(compact, large);
  });

  // ── Printer selection with simulated devices ───────────────────────────
  const ps = new PrintingSystem({ puppeteer: null, pdfToPrinter: null });
  check('rejects virtual simulated printer when configured', () => {
    const r = ps.determineTargetPrinterSync([SIM_VIRTUAL, SIM_THERMAL], [SIM_THERMAL], 'Microsoft Print to PDF');
    assert.strictEqual(r.mode, 'REJECTED_VIRTUAL');
    assert.strictEqual(r.printer, null);
  });
  check('uses saved simulated thermal when configured', () => {
    ps.confirmPrinter(SIM_THERMAL.name, true);
    const r = ps.determineTargetPrinterSync([SIM_VIRTUAL, SIM_THERMAL], [SIM_THERMAL], SIM_THERMAL.name);
    assert.strictEqual(r.mode, 'SAVED_CONFIG');
    assert.strictEqual(r.printer.name, SIM_THERMAL.name);
  });
  check('ambiguous printer requires admin confirmation', () => {
    const r = ps.determineTargetPrinterSync([SIM_AMBIGUOUS], [SIM_AMBIGUOUS], null);
    assert.strictEqual(r.mode, 'ADMIN_CONFIRMATION_REQUIRED');
  });
  check('missing configured printer → PRINTER_MISSING (no silent fallback)', () => {
    const r = ps.determineTargetPrinterSync([SIM_THERMAL], [SIM_THERMAL], 'Does-Not-Exist');
    assert.strictEqual(r.mode, 'PRINTER_MISSING');
    assert.strictEqual(r.printer, null);
  });

  // ── Job idempotency ────────────────────────────────────────────────────
  const tracker = new PrintJobTracker({ inMemory: true });
  let jobA;
  check('duplicate printRequestId returns same job', () => {
    jobA = tracker.beginJob({
      ticketId: 't-iso-1',
      ticketNumber: 'A001',
      printRequestId: 'req-abc',
      printMode: PRINT_MODES.SERVER_PRINTER
    });
    tracker.markSubmitted(jobA.job.jobId, { printerName: SIM_THERMAL.name });
    const b = tracker.beginJob({
      ticketId: 't-iso-1',
      ticketNumber: 'A001',
      printRequestId: 'req-abc',
      printMode: PRINT_MODES.SERVER_PRINTER
    });
    assert.strictEqual(b.duplicate, true);
    assert.strictEqual(b.job.jobId, jobA.job.jobId);
    assert.strictEqual(b.job.status, JOB_STATES.SUBMITTED);
    assert.strictEqual(b.job.physicalOutputConfirmed, false);
  });
  check('isReprint: true with repeated printRequestId returns original job (cannot bypass duplicate protection)', () => {
    const dupWithReprint = tracker.beginJob({
      ticketId: 't-iso-1',
      ticketNumber: 'A001',
      printRequestId: 'req-abc',
      isReprint: true
    });
    assert.strictEqual(dupWithReprint.duplicate, true);
    assert.strictEqual(dupWithReprint.job.jobId, jobA.job.jobId);
  });
  check('isReprint: true without printRequestId on existing ticket returns original job', () => {
    const noIdReprint = tracker.beginJob({
      ticketId: 't-iso-1',
      ticketNumber: 'A001',
      isReprint: true
    });
    assert.strictEqual(noIdReprint.duplicate, true);
    assert.strictEqual(noIdReprint.job.jobId, jobA.job.jobId);
  });
  check('intentional reprint with new printRequestId creates new job for same ticket', () => {
    const reprint = tracker.beginJob({
      ticketId: 't-iso-1',
      ticketNumber: 'A001',
      printRequestId: 'req-reprint-distinct',
      isReprint: true
    });
    assert.strictEqual(reprint.duplicate, false);
    assert.notStrictEqual(reprint.job.jobId, jobA.job.jobId);
    assert.strictEqual(reprint.job.ticketNumber, 'A001');
    assert.strictEqual(reprint.job.isReprint, true);
  });
  check('failed job retained; new requestId allows controlled retry', () => {
    const aFail = tracker.beginJob({
      ticketId: 't-iso-2',
      printRequestId: 'req-fail-1',
      isReprint: false
    });
    tracker.markFailed(aFail.job.jobId, 'spooler rejected', 'PRINT_FAILED');
    const retained = tracker.getJob(aFail.job.jobId);
    assert.strictEqual(retained.status, JOB_STATES.FAILED);
    const retry = tracker.beginJob({
      ticketId: 't-iso-2',
      printRequestId: 'req-fail-2',
      isReprint: true
    });
    assert.strictEqual(retry.duplicate, false);
    assert.notStrictEqual(retry.job.jobId, aFail.job.jobId);
  });
  check('uncertain state distinguished from failed', () => {
    const a = tracker.beginJob({ ticketId: 't-iso-3', printRequestId: 'req-u1' });
    tracker.markUncertain(a.job.jobId, 'timeout');
    assert.strictEqual(tracker.getJob(a.job.jobId).status, JOB_STATES.UNCERTAIN);
  });

  // ── Active Puppeteer verification ─────────────────────────────────────
  await (async () => {
    const pCheck = await ps.verifyPuppeteerUsable();
    check('verifyPuppeteerUsable confirms module load and browser launch', () => {
      assert.strictEqual(pCheck.usable, true);
      assert.ok(pCheck.version);
    });
  })();

  // ── Mode policy documentation asserts (client must not silent-fallback) ─
  check('server endpoint policy constants exist', () => {
    assert.ok(PRINT_MODES.ELECTRON_LOCAL);
    assert.ok(PRINT_MODES.BROWSER_BRIDGE);
    assert.ok(PRINT_MODES.SERVER_PRINTER);
  });

  console.log('\n── Hardware (no device connected) ──');
  console.log('  ○ Physical printer detection: NOT TESTED');
  console.log('  ○ Paper output: NOT TESTED');
  console.log('  ○ Cutting: NOT TESTED');
  console.log('  ○ 3–4s speed target: NOT TESTED');

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  console.log(`Docs: ${path.join(__dirname, '..', '..', 'docs', 'PRINTING_SETUP.md')}`);
  if (ps.internalBrowser) {
    try { await ps.internalBrowser.close(); } catch (_) {}
  }
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
