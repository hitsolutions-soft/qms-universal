/**
 * Measure real server_printer stage timings against the local USB/network printer.
 * Uses the on-disk PrintingSystem (optimized source). Does not claim physical paper start.
 *
 * Usage (from repo root, with Peshawar runtime env preferred):
 *   node scripts/measure-print-latency.js
 */
'use strict';

const path = require('path');
const fs = require('fs');

const WORKSPACE = path.resolve(__dirname, '..');
process.chdir(path.join(WORKSPACE, 'backend'));

// Prefer Peshawar isolation env if present
const runtimeRoot = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
if (fs.existsSync(path.join(runtimeRoot, '.env'))) {
  process.env.QMS_PESHAWAR_DEV = process.env.QMS_PESHAWAR_DEV || '1';
  process.env.QMS_RUNTIME_ROOT = process.env.QMS_RUNTIME_ROOT || runtimeRoot;
  process.env.UPLOADS_DIR =
    process.env.UPLOADS_DIR || path.join(runtimeRoot, 'uploads');
}

function ms(hr0) {
  return Number(process.hrtime.bigint() - hr0) / 1e6;
}

async function main() {
  const backendNodeModules = path.join(WORKSPACE, 'backend', 'node_modules');
  const puppeteer = require(path.join(backendNodeModules, 'puppeteer'));
  let pdfToPrinter = null;
  try {
    pdfToPrinter = require(path.join(backendNodeModules, 'pdf-to-printer'));
  } catch (_) {}

  const { PrintingSystem } = require(path.join(WORKSPACE, 'backend', 'services', 'printingService'));
  const printing = new PrintingSystem({
    puppeteer,
    pdfToPrinter,
    printersCacheTtlMs: 8000
  });

  console.log('=== PRINT LATENCY MEASUREMENT (server_printer path) ===');
  console.log(`time=${new Date().toISOString()}`);
  console.log(`cwd=${process.cwd()}`);
  console.log(`runtimeRoot=${process.env.QMS_RUNTIME_ROOT || '(none)'}`);

  // Stage: cold Get-Printer
  let t0 = process.hrtime.bigint();
  const printers1 = await printing.getPrinters(true);
  const getPrintersColdMs = ms(t0);
  console.log(
    JSON.stringify({
      stage: 'getPrinters_cold',
      ms: Number(getPrintersColdMs.toFixed(1)),
      fromCache: Boolean(printers1.fromCache),
      selectedPrinter: printers1.selectedPrinter,
      eligible: (printers1.eligiblePrinters || []).map((p) => ({
        name: p.name,
        status: p.status,
        readinessCode: p.readinessCode,
        isOffline: p.isOffline,
        isNotReady: p.isNotReady,
        portName: p.portName
      }))
    })
  );

  t0 = process.hrtime.bigint();
  const printers2 = await printing.getPrinters(false);
  const getPrintersWarmMs = ms(t0);
  console.log(
    JSON.stringify({
      stage: 'getPrinters_warm_immediate',
      ms: Number(getPrintersWarmMs.toFixed(1)),
      fromCache: Boolean(printers2.fromCache)
    })
  );

  // Warm Chromium once (mirrors deferred warm-up)
  t0 = process.hrtime.bigint();
  try {
    await printing.getBrowserInstanceInternal();
    console.log(JSON.stringify({ stage: 'chromium_warm', ms: Number(ms(t0).toFixed(1)), ok: true }));
  } catch (err) {
    console.log(JSON.stringify({ stage: 'chromium_warm', ms: Number(ms(t0).toFixed(1)), ok: false, error: err.message }));
  }

  const eligible = printers1.eligiblePrinters || [];
  const xp = eligible.find((p) => /xprinter|xp-80|thermal|receipt/i.test(p.name || '')) || eligible[0] || null;
  const targetName = printers1.selectedPrinter || (xp && xp.name) || null;
  if (!targetName || !xp) {
    console.log(JSON.stringify({ stage: 'abort', reason: 'NO_ELIGIBLE_PRINTER', printers1 }));
    process.exit(2);
  }

  console.log(
    JSON.stringify({
      stage: 'target_printer',
      name: targetName,
      portName: xp.portName,
      readinessCode: xp.readinessCode,
      isNotReady: xp.isNotReady,
      status: xp.status,
      note:
        xp.portName && String(xp.portName).includes('.')
          ? 'Port looks like TCP/IP (network), not a classic USB USB00x port'
          : 'Port recorded for operator verification'
    })
  );

  async function onePrint(label, { isTestPrint = true, forcePrinterRefresh = false } = {}) {
    if (forcePrinterRefresh) printing.invalidatePrintersCache();
    const printRequestId = `measure_${label}_${Date.now().toString(36)}`;
    const jobT0 = process.hrtime.bigint();

    // Prefer the normal public API first (same gates as dispenser server_printer).
    let result = await printing.printTicketDirectly({
      ticketNumber: `M-${label}`.slice(0, 32),
      departmentName: 'LATENCY MEASURE',
      departmentCode: 'LAT',
      hospitalName: 'IBCC Peshawar (measure)',
      city: 'Peshawar',
      date: new Date().toLocaleDateString('en-PK'),
      time: new Date().toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit' }),
      printerName: targetName,
      paperWidth: '80mm',
      receiptTemplate: 'standard',
      isTestPrint,
      printRequestId
    });

    // If Windows reports Error/NotReady, still measure render+spool for diagnostics only.
    // This path is NOT used by the dispenser; it isolates software time from readiness rejects.
    if (!result.success && (result.code === 'PRINTER_ERROR' || result.code === 'PRINTER_NOT_READY' || result.code === 'PRINTER_OFFLINE')) {
      const diagT0 = process.hrtime.bigint();
      const forced = await printing.executePrintJob(
        {
          ticketNumber: `M-${label}`.slice(0, 32),
          departmentName: 'LATENCY MEASURE',
          departmentCode: 'LAT',
          hospitalName: 'IBCC Peshawar (measure)',
          city: 'Peshawar',
          date: new Date().toLocaleDateString('en-PK'),
          time: new Date().toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit' }),
          targetPrinter: xp,
          paperWidth: '80mm',
          receiptTemplate: 'standard',
          isTestPrint,
          printRequestId: `${printRequestId}_forced`
        },
        diagT0
      );
      result = {
        ...forced,
        readinessBypassUsed: true,
        readinessRejectCode: result.code,
        readinessRejectError: result.error
      };
    }

    const wallMs = ms(jobT0);
    console.log(
      JSON.stringify({
        stage: `print_${label}`,
        printRequestId,
        wallMs: Number(wallMs.toFixed(1)),
        success: result.success,
        submitted: result.submitted,
        printerName: result.printerName,
        copies: result.copies,
        method: result.method,
        timings: result.timings || null,
        code: result.code || null,
        error: result.error || null,
        readinessBypassUsed: Boolean(result.readinessBypassUsed),
        readinessRejectCode: result.readinessRejectCode || null,
        physicalPaperStartMs: null,
        physicalBothCopiesDoneMs: null,
        note: 'physical* fields require operator stopwatch — not measured by this script'
      })
    );
    return result;
  }

  // First print (after chromium warm)
  await onePrint('first_warm_chromium', { isTestPrint: true, forcePrinterRefresh: true });

  // Immediate second (should hit printer cache if TTL allows)
  await onePrint('second_immediate', { isTestPrint: true, forcePrinterRefresh: false });

  console.log(JSON.stringify({ stage: 'idle_wait_start', seconds: 30 }));
  await new Promise((r) => setTimeout(r, 30000));
  console.log(JSON.stringify({ stage: 'idle_wait_end', seconds: 30 }));

  // After 30s idle — 8s cache expired → Get-Printer again
  await onePrint('after_30s_idle', { isTestPrint: true, forcePrinterRefresh: false });

  // One normal 2-copy job for copy-count verification timing (software only)
  await onePrint('two_copy_normal', { isTestPrint: false, forcePrinterRefresh: false });

  console.log('=== DONE ===');
  console.log('Physical first-paper and both-copies completion: UNAVAILABLE in this script (operator stopwatch required).');
  process.exit(0);
}

main().catch((err) => {
  console.error('MEASURE_FAILED', err);
  process.exit(1);
});
