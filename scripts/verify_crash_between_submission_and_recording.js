/**
 * Production Workflow Verification: Crash Between Submission and Result Recording
 * Verifies:
 * 1. Step 1: Persist and reserve printRequestId BEFORE invoking Electron printing.
 * 2. Step 2: Submit to Electron Windows printer (correlated spooler job observed).
 * 3. Crash Simulation: Kill backend process before Step 3 (result recording) can occur.
 * 4. Restart: Backend restarts from WAL/snapshot; in-flight queued job is converted to UNCERTAIN.
 * 5. Kiosk duplicate retry: Backend returns 409 UNCERTAIN_JOB_REQUIRES_RECONCILIATION.
 *    Kiosk blocks silent reprinting; zero additional Windows spooler jobs appear.
 * 6. Explicit operator reconciliation safely resolves the uncertain job.
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

// Top-level crash handling
process.on('uncaughtException', (err) => {
  console.error('CRITICAL UNCAUGHT EXCEPTION:', err);
  try { app.exit(1); } catch (_) {}
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('CRITICAL UNHANDLED REJECTION:', reason);
  try { app.exit(1); } catch (_) {}
  process.exit(1);
});

// Bounded test watchdog
const GLOBAL_WATCHDOG_TIMEOUT_MS = 30000;
const watchdog = setTimeout(() => {
  console.error(`❌ TEST WATCHDOG TIMEOUT: Test exceeded bounded timeout of ${GLOBAL_WATCHDOG_TIMEOUT_MS}ms`);
  try { app.exit(1); } catch (_) {}
  process.exit(1);
}, GLOBAL_WATCHDOG_TIMEOUT_MS);
watchdog.unref();

// Load dotenv and jsonwebtoken from backend/node_modules
try {
  const dotenv = require(path.resolve(__dirname, '..', 'backend', 'node_modules', 'dotenv'));
  dotenv.config({ path: path.resolve(__dirname, '..', 'backend', '.env') });
} catch (_) {}

const jwt = require(path.resolve(__dirname, '..', 'backend', 'node_modules', 'jsonwebtoken'));

let createReceiptHtml;
try {
  ({ createReceiptHtml } = require('../backend/utils/receiptTemplates'));
} catch (_) {}

const TEST_PORT = 5294;
const tempDir = path.resolve(__dirname, '..', 'scratch');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

const isolatedLedgerFile = path.join(tempDir, `crash_workflow_ledger_${Date.now()}.json`);
const isolatedLedgerBak = `${isolatedLedgerFile}.bak`;
const isolatedLedgerWal = `${isolatedLedgerFile}.wal`;

const JWT_SECRET = process.env.JWT_SECRET || 'your-jwt-secret-key-here';
const disp02Token = jwt.sign({
  id: 'disp02-user-id',
  username: 'dispenser_disp02',
  role: 'dispenser',
  dispenserId: 'DISP-02'
}, JWT_SECRET);

const trustedKioskWindows = new Set();

function isAuthorizedIpcSender(event) {
  if (!event || !event.sender) return false;
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  if (!senderWin || senderWin.isDestroyed()) return false;
  return trustedKioskWindows.has(senderWin);
}

// IPC handler simulating main.js print handler
ipcMain.handle('print-local-receipt', async (event, payload, options = {}) => {
  return new Promise(async (resolve) => {
    try {
      if (!isAuthorizedIpcSender(event)) {
        return resolve({ success: false, submitted: false, error: 'Unauthorized IPC sender' });
      }

      if (!payload.uniqueDocId) {
        payload.uniqueDocId = `qms_crash_${payload.ticketNumber || 'T'}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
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

async function waitForBackend(port, maxWaitMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/printing-status`);
      if (res.ok) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Backend on port ${port} did not become ready within ${maxWaitMs}ms`);
}

function spawnBackendProcess(port, ledgerPath) {
  const serverScript = path.resolve(__dirname, '..', 'backend', 'server.js');
  const env = {
    ...process.env,
    PORT: String(port),
    QMS_PRINT_JOBS_FILE: ledgerPath,
    JWT_SECRET: JWT_SECRET
  };
  const child = spawn('node', [serverScript], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return child;
}

function killProcessSafely(child) {
  if (!child || !child.pid) return;
  try {
    execSync(`taskkill /pid ${child.pid} /f /t`, { stdio: 'ignore', timeout: 5000 });
  } catch (_) {
    try { child.kill('SIGKILL'); } catch (_) {}
  }
}

app.whenReady().then(async () => {
  console.log('\n========================================================================');
  console.log('🧪 DISPENSER WORKFLOW: CRASH BETWEEN SUBMISSION AND RESULT RECORDING');
  console.log('========================================================================\n');

  let backendA = null;
  let backendB = null;

  try {
    // ── STEP 1: Start Backend Process A ──────────────────────────────────
    console.log('[STEP 1] Starting Backend Process A with WAL & isolated ledger...');
    backendA = spawnBackendProcess(TEST_PORT, isolatedLedgerFile);
    const pidA = backendA.pid;
    await waitForBackend(TEST_PORT);
    console.log(`  ✅ Backend Process A running (PID: ${pidA}) on port ${TEST_PORT}`);

    // ── STEP 2: Setup Sandboxed Kiosk Window ──────────────────────────────
    console.log('\n[STEP 2] Setting up sandboxed DISP-02 Electron kiosk window...');
    const kioskWin = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, '..', 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true
      }
    });
    trustedKioskWindows.add(kioskWin);
    kioskWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent('<html><body><div>DISP-02 Crash Test</div></body></html>')}`);
    await new Promise(r => kioskWin.webContents.on('did-finish-load', r));
    console.log('  ✅ Sandboxed kiosk window online');

    // ── STEP 3: Dispenser Flow — Persist & Reserve Before Printing ────────
    console.log('\n[STEP 3] Dispenser Flow: Reserving printRequestId BEFORE printing...');
    const ticketId = `ticket-crash-${Date.now()}`;
    const ticketNumber = 'CRASH-001';
    const printRequestId = `req-crash-${Date.now()}`;
    const uniqueDocId = `qms_crash_proof_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const targetPrinter = 'Xprinter XP-80';

    console.log(`  • Ticket ID:        ${ticketId}`);
    console.log(`  • Ticket Number:    #${ticketNumber}`);
    console.log(`  • Print Request ID: ${printRequestId}`);
    console.log(`  • Unique Doc ID:    ${uniqueDocId}`);

    const reserveRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/print-jobs/reserve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${disp02Token}`
      },
      body: JSON.stringify({
        ticketId,
        ticketNumber,
        printRequestId,
        printMode: 'electron_local',
        printerName: targetPrinter,
        dispenserId: 'DISP-02',
        uniqueDocId
      })
    });
    const reserveData = await reserveRes.json();
    console.log('  📥 Reservation response:', reserveData);
    if (!reserveData.success || reserveData.duplicate) {
      throw new Error(`Reservation failed: ${JSON.stringify(reserveData)}`);
    }
    const jobId = reserveData.job.jobId;
    console.log(`  ✅ Print reserved on disk: Job ID ${jobId} (Status: ${reserveData.job.status})`);

    // ── STEP 4: Submit Print Command to Windows Printer ───────────────────
    console.log('\n[STEP 4] Submitting print command to Windows local printer...');
    const printRes = await kioskWin.webContents.executeJavaScript(`
      window.electronAPI.printLocalReceipt({
        ticketNumber: '${ticketNumber}',
        departmentName: 'Emergency',
        hospitalName: 'Hospital QMS Crash Verification',
        uniqueDocId: '${uniqueDocId}',
        printerName: '${targetPrinter}'
      }, { printerName: '${targetPrinter}' })
    `);
    console.log('  📥 Print submission result:', printRes);
    if (!printRes.success) throw new Error(`Print command failed: ${printRes.error}`);
    console.log('  ✅ Document successfully sent to Windows printer queue');

    // Verify document arrived in Windows Spooler
    let matchingSpoolerJob = null;
    let spoolerJobsBeforeCrash = [];
    for (let attempt = 1; attempt <= 6; attempt++) {
      await new Promise(r => setTimeout(r, 500));
      spoolerJobsBeforeCrash = getSpoolerJobs(targetPrinter);
      matchingSpoolerJob = spoolerJobsBeforeCrash.find(j => j && j.DocumentName && j.DocumentName.includes(uniqueDocId));
      if (matchingSpoolerJob) break;
    }
    if (!matchingSpoolerJob) {
      throw new Error(`Spooler verification failed: Document ${uniqueDocId} not observed in spooler queue`);
    }
    console.log(`  🎯 Document verified in Windows Spooler: Job ID ${matchingSpoolerJob.Id} (${matchingSpoolerJob.DocumentName})`);
    const spoolerCountAtCrash = spoolerJobsBeforeCrash.length;

    // ── STEP 5: SIMULATE CRASH (Kill Backend Process A before /complete) ──
    console.log('\n[STEP 5] 💥 SIMULATING ABRUPT CRASH: Killing backend process before /complete can be called...');
    killProcessSafely(backendA);
    await Promise.race([
      new Promise(r => backendA.on('exit', r)),
      new Promise(r => setTimeout(r, 2000))
    ]);
    console.log(`  🛑 Backend Process A (PID: ${pidA}) killed abruptly`);

    // Verify port is dead
    let isDead = false;
    try { await fetch(`http://127.0.0.1:${TEST_PORT}/api/printing-status`); } catch (_) { isDead = true; }
    if (!isDead) throw new Error('Port still open after kill');
    console.log('  ✅ Backend process is dead. Window between submission and completion achieved.');

    // ── STEP 6: Backend Process B Restarts ─────────────────────────────────
    console.log('\n[STEP 6] Restarting backend process (Backend Process B)...');
    backendB = spawnBackendProcess(TEST_PORT, isolatedLedgerFile);
    const pidB = backendB.pid;
    if (pidB === pidA) throw new Error('OS reused same PID');
    await waitForBackend(TEST_PORT);
    console.log(`  🚀 Backend Process B online (PID: ${pidB})`);

    // ── STEP 7: Kiosk Duplicate Protection & Uncertain Transition Check ──
    console.log('\n[STEP 7] Dispenser re-submits identical request after restart...');
    const retryRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/print-jobs/reserve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${disp02Token}`
      },
      body: JSON.stringify({
        ticketId,
        ticketNumber,
        printRequestId,
        printMode: 'electron_local',
        printerName: targetPrinter,
        dispenserId: 'DISP-02',
        uniqueDocId
      })
    });
    const retryData = await retryRes.json();
    console.log(`  📥 Retry attempt response (Status: ${retryRes.status}):`, retryData);

    if (retryRes.status !== 409) {
      throw new Error(`EXPECTED 409 CONFLICT: got HTTP ${retryRes.status}`);
    }
    if (retryData.status !== 'uncertain') {
      throw new Error(`EXPECTED UNCERTAIN STATUS: got "${retryData.status}"`);
    }
    if (retryData.code !== 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION') {
      throw new Error(`EXPECTED UNCERTAIN_JOB_REQUIRES_RECONCILIATION: got "${retryData.code}"`);
    }
    console.log('  ✅ Interrupted submission accurately flagged UNCERTAIN after restart');
    console.log('  ✅ Silent reprint BLOCKED: Kiosk receives 409 UNCERTAIN_JOB_REQUIRES_RECONCILIATION');

    // Spooler invariance check: no duplicate job should have been created
    const spoolerJobsAfterRetry = getSpoolerJobs(targetPrinter);
    const matchingJobsAfterRetry = spoolerJobsAfterRetry.filter(j => j && j.DocumentName && j.DocumentName.includes(uniqueDocId));
    if (matchingJobsAfterRetry.length > 1) {
      throw new Error(`Duplicate print job detected in spooler: found ${matchingJobsAfterRetry.length} jobs for ${uniqueDocId}`);
    }
    if (spoolerJobsAfterRetry.length > spoolerCountAtCrash) {
      throw new Error(`Spooler queue count increased from ${spoolerCountAtCrash} to ${spoolerJobsAfterRetry.length}`);
    }
    console.log(`  ✅ Spooler queue invariant: queue count remains ${spoolerCountAtCrash}, 0 duplicate jobs queued`);

    // ── STEP 8: Explicit Operator Reconciliation ──────────────────────────
    console.log('\n[STEP 8] Operator checks tray and reconciles uncertain job...');
    const reconcileRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/print-ticket/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${disp02Token}`
      },
      body: JSON.stringify({
        ticketId,
        ticketNumber,
        operatorDecision: 'operator_confirmed_receipt_printed',
        operatorNotes: 'Verified receipt printed in tray despite backend crash'
      })
    });
    const reconcileData = await reconcileRes.json();
    console.log('  📥 Reconciliation response:', reconcileData);
    if (!reconcileData.success || !reconcileData.reconciled) {
      throw new Error(`Reconciliation failed: ${JSON.stringify(reconcileData)}`);
    }
    console.log('  ✅ Job successfully reconciled with authenticated actor:', reconcileData.job.reconciledBy);
    console.log(`  ✅ Job status updated to: "${reconcileData.job.status}" (Duplicate avoided)`);

    console.log('\n========================================================================');
    console.log('✅ ALL WORKFLOW CRASH & RECOVERY CHECKS PASSED');
    console.log('========================================================================');
    console.log('1. Pre-Print Reservation:      Job persisted with status "queued" before printing');
    console.log('2. Device Submission:          Document reached Windows Spooler queue');
    console.log('3. Mid-Flight Crash:           Process killed before result recording');
    console.log('4. Post-Restart Audit:         Queued job automatically converted to UNCERTAIN');
    console.log('5. Duplicate Blocked:          HTTP 409 UNCERTAIN_JOB_REQUIRES_RECONCILIATION');
    console.log('6. Spooler Invariance:         Zero duplicate jobs spooled to Windows');
    console.log('7. Explicit Reconciliation:    Safely resolved by authenticated operator');
    console.log('========================================================================\n');

    if (backendB) killProcessSafely(backendB);
    kioskWin.destroy();
    clearTimeout(watchdog);
    app.quit();
    process.exit(0);

  } catch (err) {
    console.error('\n❌ CRASH RECOVERY TEST FAILED:', err.message);
    if (backendA) killProcessSafely(backendA);
    if (backendB) killProcessSafely(backendB);
    clearTimeout(watchdog);
    app.quit();
    process.exit(1);
  } finally {
    clearTimeout(watchdog);
    try {
      if (fs.existsSync(isolatedLedgerFile)) fs.unlinkSync(isolatedLedgerFile);
      if (fs.existsSync(isolatedLedgerBak)) fs.unlinkSync(isolatedLedgerBak);
      if (fs.existsSync(isolatedLedgerWal)) fs.unlinkSync(isolatedLedgerWal);
    } catch (_) {}
  }
});
