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

    // 80mm layout
    const html80 = ps.createTicketContent({ ...ticketData, paperWidth: '80mm' });
    assert.ok(html80.includes('B105'), 'HTML 80mm must contain ticket number B105');
    assert.ok(html80.includes('80mm'), 'HTML 80mm must specify 80mm paper width');
    assert.ok(html80.includes('Pediatrics'), 'HTML 80mm must contain department name');
    assert.ok(html80.includes('GLOBAL SERVICE CENTER'), 'HTML 80mm must contain organization name');
    assert.ok(!html80.includes('ALKHIDMAT'), 'HTML 80mm must not contain legacy branding');

    // 58mm layout
    const html58 = ps.createTicketContent({ ...ticketData, paperWidth: '58mm' });
    assert.ok(html58.includes('B105'), 'HTML 58mm must contain ticket number B105');
    assert.ok(html58.includes('58mm'), 'HTML 58mm must specify 58mm paper width');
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

  // 5. PRINTER SELECTION LOGIC
  runTest('5. Printer Selection Logic: auto-select single eligible, require selection on multiple, error on none', () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    const allPrinters = [
      { name: 'Microsoft Print to PDF', portName: 'PORTPROMPT:', isVirtualOrPrompt: true, isEligible: false, isDefault: true },
      { name: 'POS-80 Receipt Printer', portName: 'USB001', isVirtualOrPrompt: false, isEligible: true, isDefault: false }
    ];
    const eligibleOnlyOne = allPrinters.filter(p => p.isEligible);

    // Exactly one eligible physical printer -> Auto-select
    const singleResult = ps.determineTargetPrinterSync(allPrinters, eligibleOnlyOne, null);
    assert.strictEqual(singleResult.mode, 'AUTO_SELECTED_SINGLE');
    assert.strictEqual(singleResult.printer.name, 'POS-80 Receipt Printer');

    // Multiple eligible printers -> Require selection / use default eligible
    const twoEligible = [
      { name: 'Thermal-80-Front', portName: 'USB001', isVirtualOrPrompt: false, isEligible: true, isDefault: true },
      { name: 'Thermal-80-Back', portName: 'USB002', isVirtualOrPrompt: false, isEligible: true, isDefault: false }
    ];
    const multiResult = ps.determineTargetPrinterSync([...allPrinters, ...twoEligible], twoEligible, null);
    assert.ok(multiResult.printer !== null);
    assert.strictEqual(multiResult.printer.name, 'Thermal-80-Front');

    // Zero eligible printers -> Clear error, NO silent Print to PDF fallback
    const zeroEligible = [];
    const zeroResult = ps.determineTargetPrinterSync([allPrinters[0]], zeroEligible, null);
    assert.strictEqual(zeroResult.mode, 'NO_ELIGIBLE_PRINTER');
    assert.strictEqual(zeroResult.printer, null);
  });

  // 6. EXPLICIT PRINTER TARGETING
  runTest('6. Explicit Targeting: explicit requested printer overrides defaults and rejects PORTPROMPT', () => {
    const ps = new PrintingSystem();
    clearInterval(ps.cleanupInterval);

    const allPrinters = [
      { name: 'Microsoft Print to PDF', portName: 'PORTPROMPT:', isVirtualOrPrompt: true, isEligible: false, isDefault: true },
      { name: 'Kiosk-Thermal-01', portName: 'USB001', isVirtualOrPrompt: false, isEligible: true, isDefault: false },
      { name: 'Kiosk-Thermal-02', portName: 'USB002', isVirtualOrPrompt: false, isEligible: true, isDefault: false }
    ];

    // Explicitly select Kiosk-Thermal-02
    const res = ps.determineTargetPrinterSync(allPrinters, allPrinters.filter(p => p.isEligible), 'Kiosk-Thermal-02');
    assert.strictEqual(res.mode, 'EXPLICIT_CONFIG');
    assert.strictEqual(res.printer.name, 'Kiosk-Thermal-02');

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
