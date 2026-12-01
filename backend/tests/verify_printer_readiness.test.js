/**
 * verify_printer_readiness.test.js
 * Ensures Get-Printer Error=2 is blocked and uncertain heuristics stay precise.
 */
const assert = require('assert');
const {
  classifyGetPrinterStatus,
  classifyElectronPrinterStatus,
  isPrintOutcomeUncertain,
  PS_PRINTER_STATUS,
  WIN_PRINTER_STATUS
} = require('../utils/printerReadiness');

function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ❌ ${name}: ${err.message}`);
    throw err;
  }
}

console.log('🧪 Printer readiness classifier tests\n');

check('Get-Printer Error(2) is not ready', () => {
  const r = classifyGetPrinterStatus({ PrinterStatus: 2 });
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.code, 'PRINTER_ERROR');
  assert.strictEqual(r.label, 'Error');
});

check('Get-Printer Offline(8) is offline', () => {
  const r = classifyGetPrinterStatus({ PrinterStatus: PS_PRINTER_STATUS.Offline });
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.code, 'PRINTER_OFFLINE');
});

check('Get-Printer Normal(0) is ready', () => {
  const r = classifyGetPrinterStatus({ PrinterStatus: 'Normal' });
  assert.strictEqual(r.ready, true);
});

check('string Error matches numeric Error', () => {
  const r = classifyGetPrinterStatus({ PrinterStatus: 'Error' });
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.code, 'PRINTER_ERROR');
});

check('Electron bitmask ERROR blocks submission', () => {
  const r = classifyElectronPrinterStatus({ status: WIN_PRINTER_STATUS.ERROR });
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.code, 'PRINTER_ERROR');
});

check('Electron bitmask OFFLINE blocks submission', () => {
  const r = classifyElectronPrinterStatus({ status: WIN_PRINTER_STATUS.OFFLINE });
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.code, 'PRINTER_OFFLINE');
});

check('setup connection timeout is NOT uncertain', () => {
  assert.strictEqual(isPrintOutcomeUncertain({ message: 'connection timeout' }), false);
  assert.strictEqual(isPrintOutcomeUncertain({ message: 'websocket connect failed' }), false);
});

check('mid-flight spooler timeout IS uncertain', () => {
  assert.strictEqual(isPrintOutcomeUncertain({ message: 'SumatraPDF spooling timed out after 8s' }), true);
  assert.strictEqual(isPrintOutcomeUncertain({ code: 'PRINT_TIMEOUT' }), true);
});

console.log('\n✅ All printer readiness tests passed');
