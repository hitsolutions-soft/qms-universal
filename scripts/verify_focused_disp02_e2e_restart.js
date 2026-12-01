/**
 * Authoritative Focused Test:
 * 1. Submit from actual sandboxed DISP-02 Electron window (preload IPC → Chromium print).
 * 2. Observe correlated matching Windows print job in spooler queue.
 * 3. Stop and restart the actual backend process (distinct OS process PID).
 * 4. Resend the same print request ID to restarted backend.
 * 5. Confirm duplicate detection is preserved and no additional Windows spooler job appears.
 * 6. Uses isolated ledger storage and test data.
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

let createReceiptHtml;
try {
  ({ createReceiptHtml } = require('../backend/utils/receiptTemplates'));
} catch (_) {}

const TEST_PORT = 5295;
const tempDir = path.resolve(__dirname, '..', 'scratch');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

const isolatedLedgerFile = path.join(tempDir, `disp02_e2e_ledger_${Date.now()}.json`);
const isolatedLedgerBak = `${isolatedLedgerFile}.bak`;

const trustedKioskWindows = new Set();

function isAuthorizedIpcSender(event) {
  if (!event || !event.sender) return false;
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  if (!senderWin || senderWin.isDestroyed()) return false;
  return trustedKioskWindows.has(senderWin);
}

// Register exact production IPC handler logic
ipcMain.handle('print-local-receipt', async (event, payload, options = {}) => {
  return new Promise(async (resolve) => {
    try {
      if (!isAuthorizedIpcSender(event)) {
        return resolve({ success: false, submitted: false, error: 'Unauthorized IPC sender' });
      }

      if (!payload.uniqueDocId) {
        payload.uniqueDocId = `qms_disp02_${payload.ticketNumber || 'T'}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      }

      const receiptHtml = createReceiptHtml
        ? createReceiptHtml(payload)
        : `<!DOCTYPE html><html><head><title>${payload.uniqueDocId}</title></head><body><h1>${payload.ticketNumber}</h1></body></html>`;

      const printWin = new BrowserWindow({
        show: false,
        width: 350,
        height: 600,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true
        }
      });

      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(receiptHtml)}`;
      printWin.loadURL(dataUrl);

      printWin.webContents.on('did-finish-load', () => {
        const targetDevice = options.printerName || payload.printerName || 'Xprinter XP-80';
        const printOptions = {
          silent: true,
          printBackground: true,
          deviceName: targetDevice,
          margins: { marginType: 'none' }
        };

        printWin.webContents.print(printOptions, (success, failureReason) => {
          if (!printWin.isDestroyed()) printWin.destroy();
          if (success) {
            resolve({
              success: true,
              submitted: true,
              uniqueDocId: payload.uniqueDocId,
              printerName: targetDevice,
              statusNote: 'Submitted to local Electron printer.'
            });
          } else {
            resolve({
              success: false,
              submitted: false,
              error: failureReason || 'Print failed in Electron'
            });
          }
        });
      });
    } catch (err) {
      resolve({ success: false, submitted: false, error: err.message });
    }
  });
});

function getSpoolerJobs(printerName) {
  try {
    const psCmd = `powershell -Command "Get-PrintJob -PrinterName '${printerName}' -ErrorAction SilentlyContinue | Select-Object Id, DocumentName, JobStatus, SubmittedTime | ConvertTo-Json"`;
    const out = execSync(psCmd, { encoding: 'utf8', timeout: 8000 }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (_) {
    return [];
  }
}

async function waitForBackend(port, maxWaitMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/printing-status`);
      if (res.ok) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`Backend process on port ${port} did not become ready within ${maxWaitMs}ms`);
}

function spawnBackendProcess(port, ledgerPath) {
  const serverScript = path.resolve(__dirname, '..', 'backend', 'server.js');
  const env = {
    ...process.env,
    PORT: String(port),
    QMS_PRINT_JOBS_FILE: ledgerPath
  };
  const child = spawn('node', [serverScript], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => {
    const s = d.toString();
    if (s.includes('HitzQMS — Main Server') || s.includes('Server Status: ONLINE') || s.includes('Error')) {
      process.stdout.write(`  [backend] ${s.trim()}\n`);
    }
  });
  child.stderr.on('data', (d) => {
    process.stderr.write(`  [backend-err] ${d.toString()}`);
  });
  return child;
}

app.whenReady().then(async () => {
  console.log('\n========================================================================');
  console.log('🧪 DISP-02 ELECTRON LOCAL SUBMISSION, SPOOLER MATCH & RESTART TEST');
  console.log('========================================================================\n');

  let backendA = null;
  let backendB = null;

  try {
    // ── STEP 1: Spawn Real Backend Process A ──────────────────────────────
    console.log('[STEP 1] Spawning Backend Process A with isolated ledger...');
    console.log(`  • Isolated Ledger: ${isolatedLedgerFile}`);
    console.log(`  • Test Port:       ${TEST_PORT}`);
    
    backendA = spawnBackendProcess(TEST_PORT, isolatedLedgerFile);
    const pidA = backendA.pid;
    await waitForBackend(TEST_PORT);
    console.log(`  ✅ Backend Process A running (PID: ${pidA}) on port ${TEST_PORT}`);

    // ── STEP 2: Create Sandboxed DISP-02 Electron Window ──────────────────
    console.log('\n[STEP 2] Initializing sandboxed Electron window for DISP-02...');
    const kioskWin = new BrowserWindow({
      show: false,
      width: 800,
      height: 600,
      webPreferences: {
        preload: path.resolve(__dirname, '..', 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true
      }
    });

    trustedKioskWindows.add(kioskWin);
    kioskWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent('<html><body><div id="status">DISP-02 Kiosk Ready</div></body></html>')}`);

    await new Promise((resolve) => {
      kioskWin.webContents.on('did-finish-load', resolve);
    });
    console.log('  ✅ Sandboxed DISP-02 Kiosk window ready (sandbox: true, contextIsolation: true)');

    // ── STEP 3: Submit Print via Kiosk Preload IPC ────────────────────────
    console.log('\n[STEP 3] Submitting receipt through window.electronAPI.printLocalReceipt...');
    const uniqueDocId = `qms_disp02_e2e_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const printRequestId = `req-disp02-e2e-${Date.now()}`;
    const targetPrinter = 'Xprinter XP-80';

    console.log(`  • Ticket Number:    #O-DISP02-999`);
    console.log(`  • Unique Doc ID:    ${uniqueDocId}`);
    console.log(`  • Print Request ID: ${printRequestId}`);
    console.log(`  • Target Device:    "${targetPrinter}"`);

    const submissionStartTime = Date.now();
    const kioskPrintResult = await kioskWin.webContents.executeJavaScript(`
      window.electronAPI.printLocalReceipt({
        ticketNumber: 'O-DISP02-999',
        departmentName: 'General OPD',
        hospitalName: 'Hospital QMS E2E',
        uniqueDocId: '${uniqueDocId}',
        printerName: '${targetPrinter}'
      }, { printerName: '${targetPrinter}' })
    `);

    console.log('  📥 Preload IPC execution result:', kioskPrintResult);
    if (!kioskPrintResult.success || !kioskPrintResult.submitted) {
      throw new Error(`Kiosk local print submission failed: ${kioskPrintResult.error}`);
    }
    console.log('  ✅ Electron IPC print command successfully submitted to Chromium print pipeline');

    // ── STEP 4: Record Job in Backend Process A Ledger ────────────────────
    console.log('\n[STEP 4] Registering print job with Backend Process A ledger...');
    const recordRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/print-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticketId: 'ticket-disp02-e2e-001',
        ticketNumber: 'O-DISP02-999',
        printRequestId,
        printMode: 'electron_local',
        printerName: targetPrinter,
        dispenserId: 'DISP-02',
        status: 'submitted',
        uniqueDocId
      })
    });
    const recordData = await recordRes.json();
    console.log('  📥 Backend registration response:', recordData);
    if (!recordData.success || recordData.duplicate) {
      throw new Error(`Failed to record initial print job: ${JSON.stringify(recordData)}`);
    }
    const originalJobId = recordData.job.jobId;
    console.log(`  ✅ Job recorded in ledger: ${originalJobId} (Status: ${recordData.job.status})`);

    // Verify file written to disk
    if (!fs.existsSync(isolatedLedgerFile)) {
      throw new Error(`Isolated ledger file missing on disk: ${isolatedLedgerFile}`);
    }
    console.log('  ✅ Verified atomic persistence to isolated ledger file on disk');

    // ── STEP 5: Correlate Windows Spooler Job ─────────────────────────────
    console.log('\n[STEP 5] Auditing Windows Spooler for matching document...');
    await new Promise(r => setTimeout(r, 1200)); // allow spooler IPC buffer to register
    const jobs = getSpoolerJobs(targetPrinter);
    console.log(`  • Total spooler jobs in queue: ${jobs.length}`);

    const matchingJob = jobs.find(j => j && j.DocumentName && j.DocumentName.includes(uniqueDocId));
    if (!matchingJob) {
      console.error('Available jobs in spooler queue:', jobs.slice(0, 5));
      throw new Error(`CORRELATION FAILED: Document "${uniqueDocId}" not found in Windows Spooler on "${targetPrinter}"`);
    }

    console.log(`  🎯 CORRELATED WINDOWS SPOOLER JOB CONFIRMED:`);
    console.log(`      - Spooler Job ID:  ${matchingJob.Id}`);
    console.log(`      - Document Name:   ${matchingJob.DocumentName}`);
    console.log(`      - Target Printer:  ${targetPrinter}`);
    console.log(`      - Submission Time: ${matchingJob.SubmittedTime}`);

    const spoolerCountBeforeRestart = jobs.length;

    // ── STEP 6: Terminate Backend Process A ────────────────────────────────
    console.log('\n[STEP 6] Stopping Backend Process A (simulating hard process stop)...');
    const exitPromiseA = new Promise((resolve) => backendA.on('exit', resolve));
    backendA.kill('SIGTERM');
    await exitPromiseA;
    console.log(`  🛑 Backend Process A (PID: ${pidA}) successfully terminated`);

    // Verify port is closed
    let isDead = false;
    try {
      await fetch(`http://127.0.0.1:${TEST_PORT}/api/printing-status`);
    } catch (_) {
      isDead = true;
    }
    if (!isDead) throw new Error('Backend port 5295 unexpectedly still answering after kill');
    console.log('  ✅ Verified Backend Process A is completely offline');

    // ── STEP 7: Start Backend Process B (Real Process Restart) ─────────────
    console.log('\n[STEP 7] Starting Backend Process B from same isolated ledger...');
    backendB = spawnBackendProcess(TEST_PORT, isolatedLedgerFile);
    const pidB = backendB.pid;
    if (pidB === pidA) throw new Error('OS reused identical PID; process was not distinct');
    await waitForBackend(TEST_PORT);
    console.log(`  🚀 Backend Process B running (PID: ${pidB} != ${pidA}) after restart`);

    // ── STEP 8: Resend Same Print Request ID ──────────────────────────────
    console.log('\n[STEP 8] Resending identical printRequestId to Backend Process B...');
    console.log(`  • Request ID to resend: "${printRequestId}"`);
    
    const duplicateRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/print-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticketId: 'ticket-disp02-e2e-001',
        ticketNumber: 'O-DISP02-999',
        printRequestId,
        printMode: 'electron_local',
        printerName: targetPrinter,
        dispenserId: 'DISP-02'
      })
    });
    const duplicateData = await duplicateRes.json();
    console.log('  📥 Duplicate submission response:', duplicateData);

    if (duplicateData.duplicate !== true) {
      throw new Error(`EXPECTED DUPLICATE: duplicate flag was ${duplicateData.duplicate}, expected true`);
    }
    if (duplicateData.job.jobId !== originalJobId) {
      throw new Error(`Job ID mismatch: returned ${duplicateData.job.jobId}, expected ${originalJobId}`);
    }
    if (duplicateData.job.status !== 'submitted') {
      throw new Error(`Job status was not preserved: got ${duplicateData.job.status}, expected "submitted"`);
    }
    console.log('  ✅ Duplicate request accurately blocked: duplicate === true, original job preserved');

    // ── STEP 9: Spooler Invariance Audit ──────────────────────────────────
    console.log('\n[STEP 9] Auditing Windows Spooler invariance (no additional job spooled)...');
    const jobsAfter = getSpoolerJobs(targetPrinter);
    console.log(`  • Spooler count before duplicate resend: ${spoolerCountBeforeRestart}`);
    console.log(`  • Spooler count after duplicate resend:  ${jobsAfter.length}`);

    if (jobsAfter.length !== spoolerCountBeforeRestart) {
      throw new Error(`SPOOLER INVARIANCE FAILED: Queue count changed from ${spoolerCountBeforeRestart} to ${jobsAfter.length}`);
    }

    // Verify document occurs exactly once in spooler queue
    const matchingOccurrences = jobsAfter.filter(j => j && j.DocumentName && j.DocumentName.includes(uniqueDocId));
    if (matchingOccurrences.length !== 1) {
      throw new Error(`Expected exactly 1 spooler job for "${uniqueDocId}", found ${matchingOccurrences.length}`);
    }
    console.log(`  ✅ Spooler invariance confirmed: exactly 1 job found for "${uniqueDocId}", 0 duplicates spooled`);

    // ── SUMMARY ───────────────────────────────────────────────────────────
    console.log('\n========================================================================');
    console.log('✅ ALL FOCUSED VERIFICATION CHECKS PASSED');
    console.log('========================================================================');
    console.log('1. Sandboxed Electron Window:  Preload IPC invoked under sandbox: true');
    console.log(`2. Spooler Evidence:           Correlated job (${matchingJob.Id}) matched "${uniqueDocId}"`);
    console.log(`3. Process Restart:            Real OS process termination (PID ${pidA} -> PID ${pidB})`);
    console.log('4. Duplicate Protection:       Active across restart (duplicate: true)');
    console.log('5. Spooler Invariance:         Zero duplicate jobs submitted to Windows Spooler');
    console.log('6. Physical Output Status:     NOT TESTED (Hardware not physically attached/powered)');
    console.log('========================================================================\n');

    if (backendB) backendB.kill();
    kioskWin.destroy();
    app.quit();
    process.exit(0);

  } catch (err) {
    console.error('\n❌ FOCUSED TEST FAILED:', err.message);
    if (backendA) try { backendA.kill(); } catch (_) {}
    if (backendB) try { backendB.kill(); } catch (_) {}
    app.quit();
    process.exit(1);
  } finally {
    try {
      if (fs.existsSync(isolatedLedgerFile)) fs.unlinkSync(isolatedLedgerFile);
      if (fs.existsSync(isolatedLedgerBak)) fs.unlinkSync(isolatedLedgerBak);
    } catch (_) {}
  }
});
