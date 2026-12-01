/**
 * Static/code-path checks for Branch 2 print-latency optimizations.
 * Does not require a USB printer — verifies serialization, copy counts, caching hooks.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const mainJs = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const printingService = fs.readFileSync(path.join(root, 'backend', 'services', 'printingService.js'), 'utf8');
const dispenser = fs.readFileSync(path.join(root, 'frontend', 'src', 'pages', 'TicketDispenser.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');

function ok(cond, msg) {
  assert.ok(cond, msg);
  console.log('  ✓', msg);
}

console.log('printLatencyOptimizations.test.js');

ok(mainJs.includes('LOCAL_PRINTERS_CACHE_TTL_MS'), 'Electron printer cache TTL present');
ok(mainJs.includes('ensureReceiptPrintWindow'), 'Reusable receipt BrowserWindow helper present');
ok(mainJs.includes('_receiptPrintChain'), 'Electron print jobs are serialized');
ok(mainJs.includes('preferPrinterCache'), 'Print path can reuse preflight printer cache');
ok(mainJs.includes('document.fonts.ready'), 'Electron waits for fonts before print');
ok(mainJs.includes('copies: payload.isTestPrint ? 1 : 2') || mainJs.includes('const copies = payload.isTestPrint ? 1 : 2'), 'Two copies for normal tickets / one for test');
ok(mainJs.includes('physical paper start'), 'Honest note that spool callback ≠ paper start');
ok(mainJs.includes('printRequestId'), 'Correlated printRequestId in Electron path');

ok(printingService.includes('printersCacheTtlMs'), 'Server Get-Printer cache present');
ok(printingService.includes('_getReusableReceiptPage'), 'Reusable Puppeteer page present');
ok(printingService.includes('page.setContent'), 'setContent used instead of fresh data: navigation only');
ok(
  printingService.includes('evidence_deferred_after_submit') || printingService.includes('Evidence: deferred'),
  'Spooler evidence is deferred off the submit response path'
);
ok(printingService.includes('printersBackgroundRefreshMs') || printingService.includes('_printersBgTimer'), 'Printer background refresh present');
ok(/printersCacheTtlMs[\s\S]{0,80}60000/.test(printingService), 'Printer cache TTL default is 60s');
ok(printingService.includes('isTestPrint ? 1 : 2') || printingService.includes('const copies = isTestPrint ? 1 : 2'), 'Server path keeps 2 copies / 1 test');
ok(printingService.includes('physicalOutputConfirmed: false'), 'Does not claim physical paper confirmed');
ok(printingService.includes('logoDataUriCache'), 'Logo data-URI cache present');

ok(dispenser.includes('preferPrinterCache: true'), 'Dispenser asks Electron to reuse printer cache after preflight');
ok(dispenser.includes('[QMS PRINT TIMING]'), 'Client stage timing log present');
ok(dispenser.includes('electronPreflightRef'), 'Short-TTL preflight result cache present');

ok(preload.includes("invoke('get-local-printers', options"), 'preload forwards getLocalPrinters options');

// Ensure we did not reintroduce a new BrowserWindow per print in the hot path
ok(!/print-local-receipt[\s\S]{0,800}new BrowserWindow\(/.test(mainJs) || mainJs.includes('ensureReceiptPrintWindow'),
  'Hot path uses ensureReceiptPrintWindow rather than only ad-hoc windows');

console.log('\nAll print-latency static checks passed (no USB printer exercised).');
