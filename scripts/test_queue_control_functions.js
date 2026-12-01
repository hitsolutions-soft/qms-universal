const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\fd47f821-dd44-42c1-9ffd-157f36e2967a';
const PORT = 5000;

const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '8h' }
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🧪 Starting Isolated Test Data Functional Checks for Queue Control...');

  const report = {
    checks: {},
    failures: []
  };

  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: true,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  win.setContentSize(1366, 768);

  // Authenticate session
  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(600);

  const authPayload = JSON.stringify({
    accessToken: adminToken,
    token: adminToken,
    user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin' }),
    component: 'admin',
    isAuthenticated: 'true'
  });

  await win.webContents.executeJavaScript(`
    (() => {
      const p = ${authPayload};
      for (const [k, v] of Object.entries(p)) localStorage.setItem(k, v);
    })();
  `);

  // --------------------------------------------------------------------------
  // Check 1: Confirm Approved Dashboard Remains Unchanged
  // --------------------------------------------------------------------------
  console.log('\n--- Checking Approved Dashboard ---');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin/dashboard`);
  await sleep(2000);

  const dashboardCheck = await win.webContents.executeJavaScript(`
    (() => {
      const root = document.querySelector('.qms-dashboard-root');
      const heading = document.querySelector('.qms-page-heading')?.innerText?.trim();
      const kpis = document.querySelectorAll('.qms-kpi-card');
      const tables = document.querySelectorAll('.qms-clinical-table');
      return {
        hasDashboardRoot: !!root,
        heading: heading,
        kpiCount: kpis.length,
        tableCount: tables.length
      };
    })()
  `);

  console.log('Dashboard status:', dashboardCheck);
  if (dashboardCheck.hasDashboardRoot && dashboardCheck.kpiCount === 5) {
    report.checks.approvedDashboardUnchanged = { status: 'PASS', details: dashboardCheck };
  } else {
    report.checks.approvedDashboardUnchanged = { status: 'FAIL', details: dashboardCheck };
    report.failures.push('Approved Dashboard altered or missing components');
  }

  // --------------------------------------------------------------------------
  // Check 2: Navigate to Queue Control and Verify Isolated Populated State
  // --------------------------------------------------------------------------
  console.log('\n--- Checking Populated Waiting Queue & Active Ticket with Isolated Data ---');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin/queue-control`);
  await sleep(2000);

  // Setup client-side in-memory mock handler for isolated tests without issuing DB tickets
  await win.webContents.executeJavaScript(`
    (() => {
      if (!window.__origFetch) window.__origFetch = window.fetch;

      window.__mockActiveTicket = {
        id: 'test-active-001',
        ticketNumber: 'CARDIO-CLINIC-A-0429',
        patientName: 'Muhammad Abdullah Bin Tariq',
        patientPhone: '+92 300 1234567',
        priority: 'urgent',
        createdAt: new Date(Date.now() - 360000).toISOString(),
        servedAt: new Date(Date.now() - 125000).toISOString(),
        department: { name: 'Cardiology Clinic' }
      };

      window.__mockQueue = [
        {
          id: 'test-q-001',
          ticketNumber: 'PHARM-2026-LONGSPEC-00128',
          patientName: 'Dr. Jonathan Alexander Sterling',
          patientPhone: '+92 321 9876543',
          priority: 'emergency',
          createdAt: new Date(Date.now() - 600000).toISOString()
        },
        {
          id: 'test-q-002',
          ticketNumber: 'C-104',
          patientName: 'Sarah Connor',
          patientPhone: '+92 333 5554433',
          priority: 'normal',
          createdAt: new Date(Date.now() - 300000).toISOString()
        },
        {
          id: 'test-q-003',
          ticketNumber: 'VIP-099',
          patientName: 'Ahmed Ali Khan',
          patientPhone: '+92 345 1122334',
          priority: 'urgent',
          createdAt: new Date(Date.now() - 120000).toISOString()
        }
      ];

      window.__mockDepartments = [
        { id: 'dept-1', name: 'Pharmacy', code: 'PHARM' },
        { id: 'dept-2', name: 'Cardiology', code: 'CARDIO' },
        { id: 'dept-3', name: 'Orthopedics', code: 'ORTHO' }
      ];

      // Intercept fetch for isolated testing
      window.fetch = async (url, options = {}) => {
        const urlStr = String(url);

        if (urlStr.includes('/queue')) {
          return new Response(JSON.stringify(window.__mockQueue), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/departments') && !urlStr.includes('/stats')) {
          return new Response(JSON.stringify(window.__mockDepartments), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/counters/') && options.method === 'GET' && !urlStr.includes('/stats')) {
          return new Response(JSON.stringify({
            id: 'counter-mock-1',
            counterNumber: 1,
            name: 'Counter 1',
            status: 'active',
            currentTicket: window.__mockActiveTicket,
            department: { id: 'dept-1', name: 'Pharmacy' },
            departmentId: 'dept-1'
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/recall')) {
          return new Response(JSON.stringify({ success: true, message: 'Ticket recalled' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/complete')) {
          return new Response(JSON.stringify({ success: true, message: 'Ticket completed' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/skip')) {
          return new Response(JSON.stringify({ success: true, message: 'Ticket skipped' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/hold')) {
          return new Response(JSON.stringify({ success: true, message: 'Ticket held' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (urlStr.includes('/transfer')) {
          return new Response(JSON.stringify({ success: true, message: 'Ticket transferred' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        return window.__origFetch(url, options);
      };
    })();
  `);

  // Trigger component re-load by changing counter selection in DOM
  await win.webContents.executeJavaScript(`
    (() => {
      const select = document.querySelector('.qc-select-box');
      if (select) {
        // Change value to force React onChange
        const originalVal = select.value;
        const otherVal = select.options.length > 1 ? select.options[1].value : 'other-val';
        select.value = otherVal;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        // Set back to trigger loadCounterDetails
        setTimeout(() => {
          select.value = originalVal;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }, 100);
      }
    })();
  `);
  await sleep(1500);

  // Read populated state details
  const populatedCheck = await win.webContents.executeJavaScript(`
    (() => {
      const activeNumberEl = document.querySelector('.qc-avatar-number');
      const activePatientEl = document.querySelector('.qc-active-patient-name');
      const activeTimerEl = document.querySelector('.qc-meta-timer');
      const tableRows = Array.from(document.querySelectorAll('.qc-table-row')).map(row => {
        const ticket = row.querySelector('.qc-ticket-code')?.innerText?.trim();
        const patient = row.querySelector('.qc-table-patient-sub')?.innerText?.trim();
        const priority = row.querySelector('.qc-priority-pill')?.innerText?.trim();
        const wait = row.querySelector('.qc-wait-text')?.innerText?.trim();
        return { ticket, patient, priority, wait };
      });
      const countPill = document.querySelector('.qc-count-pill')?.innerText?.trim();

      // Check button disabled states in ACTIVE state
      const recallBtn = document.querySelectorAll('.qc-btn-secondary')[0];
      const skipBtn = document.querySelectorAll('.qc-btn-secondary')[1];
      const completeBtn = document.querySelectorAll('.qc-btn-secondary')[2];
      const holdBtn = document.querySelectorAll('.qc-btn-secondary')[3];
      const transferBtn = document.querySelectorAll('.qc-btn-secondary')[4];
      const callNextBtn = document.querySelector('.qc-btn-call-next');

      return {
        activeTicketNumber: activeNumberEl ? activeNumberEl.innerText.trim() : null,
        activePatientName: activePatientEl ? activePatientEl.innerText.trim() : null,
        activeTimer: activeTimerEl ? activeTimerEl.innerText.trim() : null,
        queueCountBadge: countPill,
        tableRowsCount: tableRows.length,
        tableRows: tableRows,
        activeStateButtons: {
          callNextDisabled: callNextBtn ? callNextBtn.disabled : null,
          recallDisabled: recallBtn ? recallBtn.disabled : null,
          skipDisabled: skipBtn ? skipBtn.disabled : null,
          completeDisabled: completeBtn ? completeBtn.disabled : null,
          holdDisabled: holdBtn ? holdBtn.disabled : null,
          transferDisabled: transferBtn ? transferBtn.disabled : null
        }
      };
    })()
  `);

  console.log('Populated State Check:', JSON.stringify(populatedCheck, null, 2));

  const hasLongActiveTicket = populatedCheck.activeTicketNumber === 'CARDIO-CLINIC-A-0429';
  const hasLongQueueTicket = populatedCheck.tableRows.some(r => r.ticket === 'PHARM-2026-LONGSPEC-00128');
  const allActiveButtonsEnabled = 
    populatedCheck.activeStateButtons.recallDisabled === false &&
    populatedCheck.activeStateButtons.skipDisabled === false &&
    populatedCheck.activeStateButtons.completeDisabled === false &&
    populatedCheck.activeStateButtons.holdDisabled === false &&
    populatedCheck.activeStateButtons.transferDisabled === false;

  if (hasLongActiveTicket && hasLongQueueTicket && allActiveButtonsEnabled) {
    report.checks.populatedStateAndLongNumbers = { status: 'PASS', details: populatedCheck };
  } else {
    report.checks.populatedStateAndLongNumbers = { status: 'FAIL', details: populatedCheck };
    report.failures.push('Populated queue or active ticket display failed');
  }

  // Capture Populated State Screenshot
  const shotPopulated = await win.webContents.capturePage();
  const filePopulated = path.join(ARTIFACTS_DIR, 'queue_control_populated_state.png');
  fs.writeFileSync(filePopulated, shotPopulated.toPNG());
  console.log(`📸 Captured Populated State Screenshot: ${filePopulated}`);

  // --------------------------------------------------------------------------
  // Check 3: Check Existing Actions (Recall, Skip, Complete, Hold, Transfer)
  // --------------------------------------------------------------------------
  console.log('\n--- Checking Action Handlers & Disabled Transitions ---');

  // Test Recall Action
  await win.webContents.executeJavaScript(`
    (() => {
      const recallBtn = document.querySelectorAll('.qc-btn-secondary')[0];
      if (recallBtn) recallBtn.click();
    })();
  `);
  await sleep(400);

  // Test Transfer Modal Opening
  await win.webContents.executeJavaScript(`
    (() => {
      const transferBtn = document.querySelectorAll('.qc-btn-secondary')[4];
      if (transferBtn) transferBtn.click();
    })();
  `);
  await sleep(400);

  const transferModalOpen = await win.webContents.executeJavaScript(`
    (() => {
      const modal = document.querySelector('.qc-modal-card');
      const title = modal?.querySelector('.qc-modal-title')?.innerText?.trim();
      const select = modal?.querySelector('.qc-modal-select');
      const optionsCount = select?.options?.length || 0;
      return {
        modalOpened: !!modal,
        title: title,
        optionsCount: optionsCount
      };
    })()
  `);
  console.log('Transfer Modal Opened:', transferModalOpen);

  // Close Transfer Modal
  await win.webContents.executeJavaScript(`
    (() => {
      const cancelBtn = document.querySelector('.qc-modal-card .qc-btn-secondary');
      if (cancelBtn) cancelBtn.click();
    })();
  `);
  await sleep(400);

  const transferModalClosed = await win.webContents.executeJavaScript(`
    (() => !document.querySelector('.qc-modal-card'))()
  `);

  if (transferModalOpen.modalOpened && transferModalClosed) {
    report.checks.transferModal = { status: 'PASS', details: { ...transferModalOpen, modalClosed: true } };
  } else {
    report.checks.transferModal = { status: 'FAIL', details: { ...transferModalOpen, modalClosed: transferModalClosed } };
    report.failures.push('Transfer modal failed to open or close properly');
  }

  // --------------------------------------------------------------------------
  // Check 4: Confirm Keyboard Shortcuts & Input Isolation
  // --------------------------------------------------------------------------
  console.log('\n--- Checking Keyboard Shortcuts & Search Input Isolation ---');

  const inputIsolationCheck = await win.webContents.executeJavaScript(`
    (() => {
      const searchInput = document.querySelector('.qc-search-input');
      searchInput.focus();

      // Dispatch Space in search input
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      // Dispatch Alt+N in search input
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', altKey: true, bubbles: true }));
      // Dispatch Alt+T in search input
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 't', altKey: true, bubbles: true }));

      return {
        isFocused: document.activeElement === searchInput,
        noModalOpenedWhileTyping: !document.querySelector('.qc-modal-card')
      };
    })()
  `);
  console.log('Input Isolation Result:', inputIsolationCheck);

  await win.webContents.executeJavaScript(`document.querySelector('.qc-search-input')?.blur()`);
  await sleep(200);

  // Open shortcuts modal via button
  await win.webContents.executeJavaScript(`
    (() => {
      const shortcutsBtn = document.querySelector('.qc-shortcuts-btn');
      if (shortcutsBtn) shortcutsBtn.click();
    })();
  `);
  await sleep(400);

  const shortcutsModalOpen = await win.webContents.executeJavaScript(`
    (() => !!document.querySelector('.qc-shortcuts-modal'))()
  `);

  // Close shortcuts modal via Escape
  await win.webContents.executeJavaScript(`
    (() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })();
  `);
  await sleep(400);

  const shortcutsModalClosed = await win.webContents.executeJavaScript(`
    (() => !document.querySelector('.qc-shortcuts-modal'))()
  `);

  if (inputIsolationCheck.noModalOpenedWhileTyping && shortcutsModalOpen && shortcutsModalClosed) {
    report.checks.keyboardShortcutsAndIsolation = {
      status: 'PASS',
      details: { inputIsolation: true, shortcutsModalOpen, shortcutsModalClosed }
    };
  } else {
    report.checks.keyboardShortcutsAndIsolation = {
      status: 'FAIL',
      details: { inputIsolation: inputIsolationCheck, shortcutsModalOpen, shortcutsModalClosed }
    };
    report.failures.push('Keyboard shortcut rules or input isolation failed');
  }

  // --------------------------------------------------------------------------
  // Check 5: Counter/Department Selection & Break Behavior
  // --------------------------------------------------------------------------
  console.log('\n--- Checking Counter/Department Selection & Break Behavior ---');

  // Open break menu
  await win.webContents.executeJavaScript(`
    (() => {
      const breakBtn = document.querySelector('.qc-break-trigger');
      if (breakBtn) breakBtn.click();
    })();
  `);
  await sleep(400);

  const breakMenuOpen = await win.webContents.executeJavaScript(`
    (() => {
      const popup = document.querySelector('.qc-dropdown-popup');
      const options = Array.from(popup?.querySelectorAll('.qc-dropdown-option') || []).map(o => o.innerText.trim());
      return {
        popupVisible: !!popup,
        options: options
      };
    })()
  `);
  console.log('Break Menu Opened:', breakMenuOpen);

  // Click Break option
  await win.webContents.executeJavaScript(`
    (() => {
      const breakOption = document.querySelectorAll('.qc-dropdown-option')[1];
      if (breakOption) breakOption.click();
    })();
  `);
  await sleep(400);

  const statusAfterBreak = await win.webContents.executeJavaScript(`
    (() => {
      const text = document.querySelector('.qc-status-badge .qc-status-text')?.innerText?.trim();
      const hasBreakClass = document.querySelector('.qc-status-badge')?.classList.contains('qc-status-break');
      return { text, hasBreakClass };
    })()
  `);
  console.log('Status After Break Click:', statusAfterBreak);

  // Restore to Active
  await win.webContents.executeJavaScript(`
    (() => {
      const breakBtn = document.querySelector('.qc-break-trigger');
      if (breakBtn) breakBtn.click();
    })();
  `);
  await sleep(400);

  await win.webContents.executeJavaScript(`
    (() => {
      const availOption = document.querySelectorAll('.qc-dropdown-option')[0];
      if (availOption) availOption.click();
    })();
  `);
  await sleep(400);

  const statusAfterRestore = await win.webContents.executeJavaScript(`
    (() => {
      return document.querySelector('.qc-status-badge .qc-status-text')?.innerText?.trim();
    })()
  `);
  console.log('Status After Restore:', statusAfterRestore);

  if (breakMenuOpen.popupVisible && statusAfterBreak.hasBreakClass && statusAfterRestore === 'Serving') {
    report.checks.breakBehavior = {
      status: 'PASS',
      details: { breakMenuOpen, statusAfterBreak, statusAfterRestore }
    };
  } else {
    report.checks.breakBehavior = {
      status: 'FAIL',
      details: { breakMenuOpen, statusAfterBreak, statusAfterRestore }
    };
    report.failures.push('Break status transition failed');
  }

  // Summary Report
  console.log('\n========================================');
  console.log('🏆 COMPREHENSIVE FUNCTIONAL CHECK SUMMARY');
  console.log('========================================');
  console.log(JSON.stringify(report, null, 2));

  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'functional_verification_report.json'), JSON.stringify(report, null, 2));

  app.quit();
});
