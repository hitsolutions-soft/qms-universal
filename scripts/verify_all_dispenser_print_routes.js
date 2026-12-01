/**
 * Trace every dispenser's print route and exercise the matching submission path
 * without advancing production sequences when possible (uses isTestPrint / disposable ids).
 * Does not log passwords or mint operator credentials.
 */
const http = require('http');
const {
  resolveDispenserPrintSettings,
  PRINT_MODES
} = require('../backend/utils/receiptTemplates');
const { PrintingSystem } = require('../backend/services/printingService');
const { PrintJobTracker, JOB_STATES } = require('../backend/services/printJobTracker');
const db = require('../backend/config/database');
const dal = require('../backend/config/dal');

function postJson(pathName, body) {
  const payload = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: 5000,
        path: pathName,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 20000
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = { raw: data }; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(payload);
    req.end();
  });
}

async function main() {
  await db.connect();
  const dispensers = await dal.getDispensers();
  const settings = await dal.getSystemSettings();
  const ps = new PrintingSystem();
  const printers = await ps.getPrinters();
  const tracker = new PrintJobTracker();

  console.log('========================================================================');
  console.log('ALL-DISPENSER PRINT ROUTE TRACE & SUBMISSION CHECK');
  console.log('========================================================================');
  console.log(`Dispensers: ${dispensers.length}`);
  console.log('');

  const results = [];

  for (const d of dispensers) {
    const code = d.dispenserId || d.dispenser_id;
    const cfg = resolveDispenserPrintSettings(d.settings || {});
    console.log(`--- ${code} "${d.name}" ---`);
    console.log(`  Mode: ${cfg.printMode}`);
    console.log(`  Target device (configured): "${cfg.printerName || '(none)'}" confirmed=${Boolean(cfg.printerConfirmed)}`);
    console.log(`  Paper/Template: ${cfg.paperWidth} / ${cfg.receiptTemplate}`);
    console.log(`  Print enabled: ${cfg.printEnabled}`);

    let hostMatch = null;
    if (cfg.printerName) {
      hostMatch = (printers.printers || []).find(
        (p) => String(p.name).toLowerCase() === String(cfg.printerName).toLowerCase()
      );
      if (hostMatch) {
        console.log(`  Host readiness: ${hostMatch.status} ready=${!(hostMatch.isNotReady || hostMatch.isOffline)} code=${hostMatch.readinessCode || 'OK'}`);
      } else {
        console.log('  Host readiness: printer not installed on THIS host (expected for remote electron/bridge kiosks)');
      }
    }

    const row = {
      dispenserId: code,
      printMode: cfg.printMode,
      printerName: cfg.printerName,
      submission: null,
      notes: []
    };

    if (!cfg.printEnabled) {
      row.submission = 'SKIPPED_PRINT_DISABLED';
      console.log('  Submission: SKIPPED (print disabled)');
      results.push(row);
      continue;
    }

    if (cfg.printMode === PRINT_MODES.SERVER_PRINTER) {
      const target = await ps.determineTargetPrinter(cfg.printerName);
      console.log(`  determineTarget: ${target.mode} — ${target.message}`);
      if (!target.printer) {
        row.submission = `BLOCKED_${target.mode}`;
        row.notes.push(target.message);
        console.log('  Submission: BLOCKED before spool (correct fail-closed)');
      } else {
        const printRequestId = `route-verify-${code}-${Date.now()}`;
        const result = await ps.printTicketDirectly({
          ticketId: `route-verify-${code}-${Date.now()}`,
          printRequestId,
          dispenserId: code,
          ticketNumber: 'RV01',
          departmentName: `Route Verify ${code}`,
          departmentCode: 'R',
          hospitalName: settings.hospitalName || settings.hospital_name || 'Nadra',
          hospitalLogo: settings.hospitalLogo || settings.hospital_logo || undefined,
          date: new Date().toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }),
          time: new Date().toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true }),
          printerName: cfg.printerName,
          paperWidth: cfg.paperWidth,
          receiptTemplate: cfg.receiptTemplate,
          isTestPrint: true
        });
        row.submission = result.success && result.submitted
          ? (result.spoolerAcceptedClaim ? 'SUBMITTED_CORRELATED' : 'SUBMITTED_NO_CORRELATION')
          : (result.isUncertain ? 'UNCERTAIN' : `FAILED_${result.code || 'UNKNOWN'}`);
        console.log(`  Submission response: success=${result.success} submitted=${result.submitted} uncertain=${Boolean(result.isUncertain)} code=${result.code || 'none'}`);
        console.log(`  Evidence: spoolerAcceptedClaim=${Boolean(result.spoolerAcceptedClaim)} printer=${result.printerName || 'n/a'}`);
        if (result.error) console.log(`  Error: ${result.error}`);

        // Duplicate protection
        const dup = tracker.beginJob({
          ticketId: `dup-check-${code}`,
          ticketNumber: 'D001',
          printRequestId: `dup-${code}-fixed`,
          printMode: cfg.printMode,
          dispenserId: code
        });
        tracker.markSubmitted(dup.job.jobId, { printerName: cfg.printerName });
        const dup2 = tracker.beginJob({
          ticketId: `dup-check-${code}`,
          ticketNumber: 'D001',
          printRequestId: `dup-${code}-fixed`,
          printMode: cfg.printMode,
          dispenserId: code
        });
        console.log(`  Duplicate protection: ${dup2.duplicate && dup2.job.jobId === dup.job.jobId ? 'OK' : 'FAILED'}`);
      }
    } else if (cfg.printMode === PRINT_MODES.ELECTRON_LOCAL) {
      // Reserve/complete contract without actuating Electron (no kiosk window in this process)
      const printRequestId = `el-reserve-${code}-${Date.now()}`;
      try {
        const reserve = await postJson('/api/print-jobs/reserve', {
          ticketId: `el-${code}-${Date.now()}`,
          ticketNumber: 'EL01',
          printRequestId,
          printMode: PRINT_MODES.ELECTRON_LOCAL,
          printerName: cfg.printerName,
          dispenserId: code
        });
        console.log(`  Reserve response: HTTP ${reserve.status} success=${reserve.body?.success} duplicate=${reserve.body?.duplicate} job=${reserve.body?.job?.jobId || 'n/a'}`);
        if (reserve.body?.job?.jobId) {
          const complete = await postJson(`/api/print-jobs/${reserve.body.job.jobId}/complete`, {
            status: JOB_STATES.FAILED,
            printerName: cfg.printerName,
            code: 'UI_ACTUATION_NOT_TESTED',
            error: 'Electron local actuation requires live kiosk window — reservation/ledger path verified only',
            statusNote: 'NOT TESTED: physical electron_local print actuation'
          });
          console.log(`  Complete response: HTTP ${complete.status} status=${complete.body?.job?.status}`);
        }
        row.submission = 'RESERVE_LEDGER_OK_ACTUATION_NOT_TESTED';
        row.notes.push('electron_local device print requires Electron kiosk UI — NOT TESTED in this script');
      } catch (err) {
        row.submission = 'RESERVE_FAILED';
        row.notes.push(err.message);
        console.log(`  Reserve failed: ${err.message}`);
      }
    } else if (cfg.printMode === PRINT_MODES.BROWSER_BRIDGE) {
      row.submission = 'BRIDGE_PATH_PRESENT_NOT_TESTED';
      row.notes.push('No dispenser currently required live QZ actuation in this environment');
      console.log('  Submission: NOT TESTED (browser_bridge; QZ live print not exercised)');
    } else {
      row.submission = 'UNKNOWN_MODE';
      console.log('  Submission: unknown mode');
    }

    results.push(row);
    console.log('');
  }

  console.log('========================================================================');
  console.log('SUMMARY');
  console.log('========================================================================');
  for (const r of results) {
    console.log(`  ${r.dispenserId}: mode=${r.printMode} printer="${r.printerName || ''}" => ${r.submission}`);
  }
  console.log('');
  console.log('Physical paper / logo / ticket fields on thermal output: NOT TESTED unless operator confirms tray.');
  console.log('Dispenser UI click-path: requires interactive login — use device token login in Electron/browser.');
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
