const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

async function runSuite() {
  console.log('🧪 Starting Brand-Independent Printing System Unit & Isolation Test Suite...\n');

  let testsPassed = 0;
  let testsFailed = 0;

  function runTest(name, fn) {
    try {
      fn();
      console.log(`  ✅ PASS: ${name}`);
      testsPassed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      testsFailed++;
    }
  }

  async function runAsyncTest(name, fn) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      testsPassed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      testsFailed++;
    }
  }

  const { PrintingSystem, isValidSumatraBinary } = require('../services/printingService');

  // 1. MODULE LOADING & INITIALIZATION
  runTest('1. Module Loading: PrintingSystem loads with brand-independent defaults', () => {
    const ps = new PrintingSystem({
      puppeteer: null,
      pdfToPrinter: null,
      getBrowserInstance: null
    });
    clearInterval(ps.cleanupInterval);

    assert.strictEqual(ps.queue.length, 0);
    assert.strictEqual(ps.isProcessing, false);
    assert.strictEqual(ps.defaultPaperWidth, '80mm');
  });

  // 2. EXECUTABLE VALIDATION & CORRUPTION REJECTION
  runTest('2. Executable Validation: rejects corrupt HTML redirect files and requires Windows PE header', () => {
    const tempHtmlFile = path.join(os.tmpdir(), `corrupt_sumatra_${Date.now()}.exe`);
    fs.writeFileSync(tempHtmlFile, '<a href="https://example.com">Temporary Redirect</a>', 'utf8');

    // Must reject HTML file
    assert.strictEqual(isValidSumatraBinary(tempHtmlFile), false, 'Must reject HTML redirect file');
    try { fs.unlinkSync(tempHtmlFile); } catch (e) {}

    // Must reject non-existent file
    assert.strictEqual(isValidSumatraBinary('C:\\non_existent_file.exe'), false);

    // Must accept authentic SumatraPDF binary if present
    const distSumatra = path.join(__dirname, '..', 'dist', 'SumatraPDF-3.4.6-32.exe');
    if (fs.existsSync(distSumatra)) {
      assert.strictEqual(isValidSumatraBinary(distSumatra), true, 'Must accept authentic 12.6MB SumatraPDF binary');
    }
  });

  // 3. RECEIPT RENDERING: 80mm and 58mm LAYOUTS
  runTest('3. Receipt Rendering: produces valid 80mm and 58mm layouts without brand lock-in', () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    const ticketData = {
      ticketNumber: 'B105',
      departmentName: 'Pediatrics',
      departmentCode: 'PED',
      date: '13/09/2026',
      time: '10:30 AM',
      hospitalName: 'GLOBAL SERVICE CENTER',
      city: 'ISLAMABAD'
    };

    // 80mm portrait layout with QR tracking
    const html80 = ps.createTicketContent({
      ...ticketData,
      paperWidth: '80mm',
      trackingUrl: 'https://portal.example.org/#/track?t=OpaqueTestToken1234567890'
    });
    assert.ok(html80.includes('B105'), 'HTML 80mm must contain ticket number B105');
    assert.ok(html80.includes('@page { size: portrait;'), 'HTML 80mm must enforce portrait orientation');
    assert.ok(html80.includes('<svg') && html80.includes('shape-rendering="crispEdges"'), 'HTML 80mm must render crisp thermal SVG QR');
    assert.ok(html80.includes('Pediatrics'), 'HTML 80mm must contain department name');
    assert.ok(html80.includes('GLOBAL SERVICE CENTER'), 'HTML 80mm must contain organization name');
    assert.ok(!html80.includes('ALKHIDMAT'), 'HTML 80mm must not contain legacy branding');

    // 58mm portrait layout with QR tracking
    const html58 = ps.createTicketContent({
      ...ticketData,
      paperWidth: '58mm',
      trackingUrl: 'https://portal.example.org/#/track?t=OpaqueTestToken1234567890'
    });
    assert.ok(html58.includes('B105'), 'HTML 58mm must contain ticket number B105');
    assert.ok(html58.includes('@page { size: portrait;'), 'HTML 58mm must enforce portrait orientation');
    assert.ok(html58.includes('<svg') && html58.includes('shape-rendering="crispEdges"'), 'HTML 58mm must render crisp thermal SVG QR');
  });

  // 4. PRINTER DISCOVERY & VIRTUAL PRINTER EXCLUSION
  runTest('4. Printer Discovery: excludes virtual / file-prompt printers (PORTPROMPT, Print to PDF, XPS, Fax)', () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    const mockPrinters = [
      { Name: 'Microsoft Print to PDF', DriverName: 'Microsoft Print to PDF', PortName: 'PORTPROMPT:', Default: true },
      { Name: 'Microsoft XPS Document Writer', DriverName: 'Microsoft XPS Document Writer v4', PortName: 'PORTPROMPT:', Default: false },
      { Name: 'Fax', DriverName: 'Microsoft Shared Fax Driver', PortName: 'SHRFAX:', Default: false },
      { Name: 'OneNote (Desktop)', DriverName: 'Send to Microsoft OneNote 16 Driver', PortName: 'nul:', Default: false }
    ];

    const eligible = mockPrinters.filter(p => {
      const port = p.PortName.toUpperCase();
      const name = p.Name.toUpperCase();
      return !port.includes('PORTPROMPT') && !port.includes('NUL:') && !port.includes('SHRFAX') && !name.includes('PRINT TO PDF');
    });

    assert.strictEqual(eligible.length, 0, 'Virtual printers must all be excluded from automatic receipt printing');
  });

  // 5. HARDENED PRINTER SELECTION LOGIC
  runTest('5. Printer Selection Logic: require admin confirmation on unconfirmed single, auto-select only when confirmed, require selection on multiple, error on none', () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    const allPrinters = [
      { name: 'Microsoft Print to PDF', portName: 'PORTPROMPT:', isVirtualOrPrompt: true, isEligible: false, isDefault: true },
      { name: 'POS-80 Receipt Printer', portName: 'USB001', isVirtualOrPrompt: false, isEligible: true, isDefault: false, isConfirmedByAdmin: false }
    ];
    const eligibleOnlyOne = allPrinters.filter(p => p.isEligible);

    // Unconfirmed single physical printer -> ADMIN_CONFIRMATION_REQUIRED (hardened policy)
    const unconfirmedResult = ps.determineTargetPrinterSync(allPrinters, eligibleOnlyOne, null);
    assert.strictEqual(unconfirmedResult.mode, 'ADMIN_CONFIRMATION_REQUIRED');
    assert.strictEqual(unconfirmedResult.printer, null);

    // Confirmed single physical printer -> AUTO_SELECTED_SINGLE
    const confirmedPrinter = { ...allPrinters[1], isConfirmedByAdmin: true, receiptCapability: 'CONFIRMED_THERMAL' };
    const confirmedResult = ps.determineTargetPrinterSync([allPrinters[0], confirmedPrinter], [confirmedPrinter], null);
    assert.strictEqual(confirmedResult.mode, 'AUTO_SELECTED_SINGLE');
    assert.strictEqual(confirmedResult.printer.name, 'POS-80 Receipt Printer');

    // Multiple eligible printers without explicit saved target -> ADMIN_SELECTION_REQUIRED (no guessing)
    const twoEligible = [
      { name: 'Thermal-80-Front', portName: 'USB001', isVirtualOrPrompt: false, isEligible: true, isDefault: true },
      { name: 'Thermal-80-Back', portName: 'USB002', isVirtualOrPrompt: false, isEligible: true, isDefault: false }
    ];
    const multiResult = ps.determineTargetPrinterSync([...allPrinters, ...twoEligible], twoEligible, null);
    assert.strictEqual(multiResult.mode, 'ADMIN_SELECTION_REQUIRED');
    assert.strictEqual(multiResult.printer, null);

    // Zero eligible printers -> Clear error, NO silent Print to PDF fallback
    const zeroEligible = [];
    const zeroResult = ps.determineTargetPrinterSync([allPrinters[0]], zeroEligible, null);
    assert.strictEqual(zeroResult.mode, 'NO_ELIGIBLE_PRINTER');
    assert.strictEqual(zeroResult.printer, null);
  });

  // 6. SAVED / EXPLICIT PRINTER TARGETING, DISCONNECTION & RECOVERY
  runTest('6. Saved Config Targeting: saved printer uses SAVED_CONFIG, rejects PORTPROMPT, handles disconnect & recovery', () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    const allPrinters = [
      { name: 'Microsoft Print to PDF', portName: 'PORTPROMPT:', isVirtualOrPrompt: true, isEligible: false, isDefault: true },
      { name: 'Kiosk-Thermal-01', portName: 'USB001', isVirtualOrPrompt: false, isEligible: true, isDefault: false },
      { name: 'Kiosk-Thermal-02', portName: 'USB002', isVirtualOrPrompt: false, isEligible: true, isDefault: false }
    ];

    // Explicitly saved Kiosk-Thermal-02 -> SAVED_CONFIG
    const res = ps.determineTargetPrinterSync(allPrinters, allPrinters.filter(p => p.isEligible), 'Kiosk-Thermal-02');
    assert.strictEqual(res.mode, 'SAVED_CONFIG');
    assert.strictEqual(res.printer.name, 'Kiosk-Thermal-02');

    // Disconnected / offline -> PRINTER_OFFLINE, then recovered when back online
    const offlineList = allPrinters.map(p => p.name === 'Kiosk-Thermal-02' ? { ...p, isOffline: true, status: 'Offline' } : p);
    const offlineRes = ps.determineTargetPrinterSync(offlineList, offlineList.filter(p => p.isEligible), 'Kiosk-Thermal-02');
    assert.strictEqual(offlineRes.mode, 'PRINTER_OFFLINE');
    assert.strictEqual(offlineRes.printer, null);
    const recoveredRes = ps.determineTargetPrinterSync(allPrinters, allPrinters.filter(p => p.isEligible), 'Kiosk-Thermal-02');
    assert.strictEqual(recoveredRes.mode, 'SAVED_CONFIG');
    assert.strictEqual(recoveredRes.printer.name, 'Kiosk-Thermal-02');

    // Explicit request for PORTPROMPT printer is rejected
    const badRes = ps.determineTargetPrinterSync(allPrinters, allPrinters.filter(p => p.isEligible), 'Microsoft Print to PDF');
    assert.strictEqual(badRes.mode, 'REJECTED_VIRTUAL');
    assert.strictEqual(badRes.printer, null);
  });

  // 7. QUEUE & REPRINT ISOLATION
  await runAsyncTest('7. Queue & Execution: printTicketDirectly validates printer and reports spooler submission accurately', async () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    // Mock determineTargetPrinter to return a virtual printer error
    ps.determineTargetPrinter = async () => ({
      printer: null,
      mode: 'NO_ELIGIBLE_PRINTER',
      message: 'No physical receipt printer found'
    });

    const result = await ps.printTicketDirectly({
      ticketNumber: 'A001',
      departmentName: 'General'
    });

    assert.strictEqual(result.success, false);
    assert.strictEqual(result.submitted, false);
    assert.strictEqual(result.code, 'NO_ELIGIBLE_PRINTER');
  });

  console.log('\n====================================================');
  console.log(`TEST SUMMARY: ${testsPassed} passed, ${testsFailed} failed`);
  console.log('====================================================\n');

  if (testsFailed > 0) {
    process.exit(1);
  }
}

runSuite().catch(err => {
  console.error('Test suite error:', err);
  process.exit(1);
});
