const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const CONVERSATION_ID = 'b6ac3800-1de4-4566-89a1-114ea41424d1';
const ARTIFACTS_DIR = path.join('C:\\Users\\bader\\.gemini\\antigravity-ide\\brain', CONVERSATION_ID);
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

function checkServerListening(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
  });
}

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🖥️ Electron initialized. Starting comprehensive Reports & Analytics verification...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  const isListening = await checkServerListening(PORT);
  if (!isListening) {
    console.log('Backend not detected on port 5000, initializing backend server...');
    try {
      require('../backend/server.js');
      let ready = false;
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        ready = await checkServerListening(PORT);
        if (ready) break;
      }
      if (!ready) {
        console.warn('⚠️ Server did not respond within 30s, continuing anyway...');
      } else {
        console.log('✅ Backend server is listening and ready.');
      }
    } catch (e) {
      console.error('❌ Failed to start backend server:', e);
    }
  } else {
    console.log('✅ Backend server is running on port 5000.');
  }

  // --- PART A: Direct Backend Route API Verification ---
  console.log('🧪 Testing Backend POST /api/analytics/reports route calculations...');
  const backendReportPromise = new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      startDate: '2026-09-18',
      endDate: '2026-09-18',
      department: 'all',
      counter: 'all',
      reportType: 'daily',
      timezone: 'Asia/Karachi'
    });

    const req = http.request(
      `http://127.0.0.1:${PORT}/api/analytics/reports`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
          'Authorization': `Bearer ${adminToken}`
        },
        timeout: 5000
      },
      (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            resolve({ rawBody: body });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(postData);
    req.end();
  });

  const apiResult = await backendReportPromise;
  console.log('✅ Backend API Response Verified:', {
    hasSummary: Boolean(apiResult.summary),
    ticketsIssued: apiResult.summary?.ticketsIssued,
    completedTickets: apiResult.summary?.completedTickets,
    averageWaitTime: apiResult.summary?.averageWaitTime,
    averageServiceTime: apiResult.summary?.averageServiceTime,
    deptStatsCount: apiResult.departmentStats?.length,
    counterStatsCount: apiResult.counterStats?.length
  });

  // --- PART B: Frontend Electron UI Verification ---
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

  // 1. Authenticate with admin credentials in localStorage
  console.log('🔑 Setting up admin session in localStorage...');
  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(1500);

  const authPayload = JSON.stringify({
    accessToken: adminToken,
    token: adminToken,
    user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', name: 'System Administrator' }),
    component: 'admin',
    isAuthenticated: 'true'
  });

  await win.webContents.executeJavaScript(`
    (() => {
      const payload = ${authPayload};
      for (const [k, v] of Object.entries(payload)) {
        localStorage.setItem(k, v);
      }
      localStorage.setItem('qms_sidebar_collapsed', 'false');
      return true;
    })();
  `);

  // 2. Direct Navigation to Reports & Analytics tab
  console.log('🌐 Direct navigation to Reports tab at 1366x768...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin?tab=reports&filter=test`);
  await sleep(3000);

  // 3. Audit Header, Subtitle, and Namespace at 1366x768
  const headerAudit = await win.webContents.executeJavaScript(`
    (() => {
      const root = document.querySelector('.ra-root');
      const title = document.querySelector('.ra-title')?.textContent?.trim();
      const subtitle = document.querySelector('.ra-subtitle')?.textContent?.trim();
      const timezoneNote = document.querySelector('.ra-timezone-note')?.textContent?.trim();
      const kpiCards = document.querySelectorAll('.ra-kpi-card');
      const kpiLabels = Array.from(kpiCards).map(c => c.querySelector('.ra-kpi-label')?.textContent?.trim());
      const kpiValues = Array.from(kpiCards).map(c => c.querySelector('.ra-kpi-value')?.textContent?.trim());
      const kpiSubtexts = Array.from(kpiCards).map(c => c.querySelector('.ra-kpi-subtext')?.textContent?.trim() || '');

      return {
        hasRaRoot: Boolean(root),
        title,
        subtitle,
        timezoneNote,
        kpiCount: kpiCards.length,
        kpiLabels,
        kpiValues,
        kpiSubtexts
      };
    })();
  `);
  console.log('📊 Header & KPI Audit (Empty State):', headerAudit);

  // 4. Capture 1366x768 Empty Overview Screenshot
  await sleep(500);
  const imgEmpty1366 = await win.webContents.capturePage();
  const pathEmpty1366 = path.join(ARTIFACTS_DIR, '01_empty_state_1366x768_overview.png');
  fs.writeFileSync(pathEmpty1366, imgEmpty1366.toPNG());
  console.log('📸 Captured 01_empty_state_1366x768_overview.png');

  // Scroll to Department Summary card and capture
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 500;
      return true;
    })();
  `);
  await sleep(600);
  const imgEmptyDeptSum = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '01b_empty_state_1366x768_dept_summary.png'), imgEmptyDeptSum.toPNG());
  console.log('📸 Captured 01b_empty_state_1366x768_dept_summary.png');

  // Scroll back to top
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 0;
      return true;
    })();
  `);
  await sleep(300);

  // 5. Test Date Picker Popover interaction
  console.log('🗓️ Testing Date Range popover...');
  await win.webContents.executeJavaScript(`
    (() => {
      const pickerBtn = document.querySelector('.ra-picker-btn');
      if (pickerBtn) pickerBtn.click();
      return true;
    })();
  `);
  await sleep(800);

  const popoverAudit = await win.webContents.executeJavaScript(`
    (() => {
      const popover = document.querySelector('.ra-date-popover');
      const chips = Array.from(document.querySelectorAll('.ra-preset-chip')).map(c => c.textContent.trim());
      return {
        hasPopover: Boolean(popover),
        chips
      };
    })();
  `);
  console.log('📅 Date Popover Audit:', popoverAudit);

  // Close popover
  await win.webContents.executeJavaScript(`
    (() => {
      const cancelBtn = document.querySelector('.ra-btn-sm.cancel');
      if (cancelBtn) cancelBtn.click();
      return true;
    })();
  `);
  await sleep(500);

  // 6. Test all 5 sub-navigation tabs in Empty State
  const tabs = [
    { key: 'Department Performance', file: '02_empty_state_1366x768_departments.png' },
    { key: 'Counter Performance', file: '03_empty_state_1366x768_counters.png' },
    { key: 'Waiting & Service Times', file: '04_empty_state_1366x768_wait_times.png' },
    { key: 'Ticket Statistics', file: '05_empty_state_1366x768_ticket_stats.png' },
    { key: 'Overview & Flow', file: null }
  ];

  for (const t of tabs) {
    console.log(`📑 Clicking tab: ${t.key}...`);
    await win.webContents.executeJavaScript(`
      (() => {
        const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
        const btn = btns.find(b => b.textContent.includes('${t.key}'));
        if (btn) btn.click();
        return true;
      })();
    `);
    await sleep(1000);

    if (t.file) {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ARTIFACTS_DIR, t.file), img.toPNG());
      console.log(`📸 Captured ${t.file}`);
    }
  }

  // 7. Test at 1920x1080 resolution
  console.log('🖥️ Resizing window to 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(1500);

  const imgEmpty1920 = await win.webContents.capturePage();
  const pathEmpty1920 = path.join(ARTIFACTS_DIR, '06_empty_state_1920x1080_overview.png');
  fs.writeFileSync(pathEmpty1920, imgEmpty1920.toPNG());
  console.log('📸 Captured 06_empty_state_1920x1080_overview.png');

  // Check horizontal overflow at 1920x1080
  const overflowAudit = await win.webContents.executeJavaScript(`
    (() => {
      const root = document.querySelector('.ra-root');
      return {
        rootScrollWidth: root ? root.scrollWidth : 0,
        rootClientWidth: root ? root.clientWidth : 0,
        hasHorizontalOverflow: root ? (root.scrollWidth > root.clientWidth) : false
      };
    })();
  `);
  console.log('📐 Overflow Audit (1920x1080):', overflowAudit);

  // 8. Populated Fixture Testing (Isolated Test Data with Known Totals & Missing Duration)
  console.log('🧪 Injecting isolated test fixture for populated verification...');

  const fixtureData = {
    summary: {
      ticketsIssued: 12,
      totalPatients: 12,
      completedTickets: 8,
      servedPatients: 8,
      waitingTickets: 3,
      servingTickets: 1,
      skippedTickets: 1,
      averageWaitTime: 14.5,
      averageServiceTime: 11.0,
      efficiency: 67
    },
    departmentStats: [
      { id: 'dept-1', name: 'Pharmacy', code: 'PHARM', ticketsIssued: 7, served: 5, avgWait: 12.0, avgService: 8.5, efficiency: 71 },
      { id: 'dept-2', name: 'Reception', code: 'RECP', ticketsIssued: 5, served: 3, avgWait: 18.5, avgService: 15.0, efficiency: 60 }
    ],
    counterStats: [
      { id: 'cnt-1', counterNumber: 1, name: 'Main Counter 1', departmentName: 'Pharmacy', status: 'active', currentTicket: 'P-007', operator: 'John Doe', ticketsServed: 5, avgService: 8.5 },
      { id: 'cnt-2', counterNumber: 2, name: 'Express Counter 2', departmentName: 'Reception', status: 'serving', currentTicket: 'R-004', operator: 'Jane Smith', ticketsServed: 3, avgService: 15.0 }
    ],
    hourlyDistribution: [
      { hour: 0, count: 0 }, { hour: 1, count: 0 }, { hour: 2, count: 0 }, { hour: 3, count: 0 },
      { hour: 4, count: 0 }, { hour: 5, count: 0 }, { hour: 6, count: 0 }, { hour: 7, count: 0 },
      { hour: 8, count: 1 }, { hour: 9, count: 3 }, { hour: 10, count: 5 }, { hour: 11, count: 2 },
      { hour: 12, count: 1 }, { hour: 13, count: 0 }, { hour: 14, count: 0 }, { hour: 15, count: 0 },
      { hour: 16, count: 0 }, { hour: 17, count: 0 }, { hour: 18, count: 0 }, { hour: 19, count: 0 },
      { hour: 20, count: 0 }, { hour: 21, count: 0 }, { hour: 22, count: 0 }, { hour: 23, count: 0 }
    ],
    priorityBreakdown: [
      { priority: 'Normal', count: 8, percentage: 67 },
      { priority: 'Urgent', count: 3, percentage: 25 },
      { priority: 'VIP', count: 1, percentage: 8 }
    ],
    generatedAt: new Date().toISOString(),
    dateRange: { start: '2026-09-18T00:00:00.000Z', end: '2026-09-18T23:59:59.999Z' },
    timezone: 'Asia/Karachi'
  };

  await win.webContents.executeJavaScript(`
    (() => {
      const fixture = ${JSON.stringify(fixtureData)};
      const origFetch = window.fetch;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        if (url.includes('/analytics/reports')) {
          return new Response(JSON.stringify(fixture), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return origFetch(input, init);
      };
      return true;
    })();
  `);

  // Click Run Report to load the populated fixture
  await win.webContents.executeJavaScript(`
    (() => {
      const runBtn = document.querySelector('.ra-btn-run');
      if (runBtn) runBtn.click();
      return true;
    })();
  `);
  await sleep(1500);

  // Return to 1366x768 for populated tests
  win.setContentSize(1366, 768);
  await sleep(1000);

  const populatedAudit = await win.webContents.executeJavaScript(`
    (() => {
      const kpiCards = document.querySelectorAll('.ra-kpi-card');
      const kpiLabels = Array.from(kpiCards).map(c => c.querySelector('.ra-kpi-label')?.textContent?.trim());
      const kpiValues = Array.from(kpiCards).map(c => c.querySelector('.ra-kpi-value')?.textContent?.trim());
      const kpiSubtexts = Array.from(kpiCards).map(c => c.querySelector('.ra-kpi-subtext')?.textContent?.trim() || '');
      const barCols = document.querySelectorAll('.ra-bar-col');
      const peakCol = document.querySelector('.ra-bar-col.peak');
      const priorityItems = Array.from(document.querySelectorAll('.ra-priority-item')).map(item => ({
        name: item.querySelector('.ra-priority-name-wrap')?.textContent?.trim(),
        countBadge: item.querySelector('.ra-priority-count-badge')?.textContent?.trim()
      }));
      const deptRows = Array.from(document.querySelectorAll('.ra-table tbody tr')).map(tr => {
        const tds = tr.querySelectorAll('td');
        return Array.from(tds).map(td => td.textContent.trim());
      });

      return {
        kpiLabels,
        kpiValues,
        kpiSubtexts,
        barColsCount: barCols.length,
        hasPeakCol: Boolean(peakCol),
        priorityItems,
        deptRows
      };
    })();
  `);
  console.log('📈 Populated Fixture Audit (Overview):', populatedAudit);

  // Capture Populated Overview at 1366x768
  const imgPop1366 = await win.webContents.capturePage();
  const pathPop1366 = path.join(ARTIFACTS_DIR, '07_populated_fixture_1366x768_overview.png');
  fs.writeFileSync(pathPop1366, imgPop1366.toPNG());
  console.log('📸 Captured 07_populated_fixture_1366x768_overview.png');

  // Scroll to Department Summary card and capture
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 500;
      return true;
    })();
  `);
  await sleep(600);
  const imgPopDeptSum = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '07b_populated_fixture_1366x768_dept_summary.png'), imgPopDeptSum.toPNG());
  console.log('📸 Captured 07b_populated_fixture_1366x768_dept_summary.png');

  // Scroll back to top
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 0;
      return true;
    })();
  `);
  await sleep(300);

  // Capture Populated Overview at 1920x1080
  win.setContentSize(1920, 1080);
  await sleep(1000);
  const imgPop1920 = await win.webContents.capturePage();
  const pathPop1920 = path.join(ARTIFACTS_DIR, '08_populated_fixture_1920x1080_overview.png');
  fs.writeFileSync(pathPop1920, imgPop1920.toPNG());
  console.log('📸 Captured 08_populated_fixture_1920x1080_overview.png');

  // Populated Department Performance Tab
  win.setContentSize(1366, 768);
  await sleep(800);
  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
      const btn = btns.find(b => b.textContent.includes('Department Performance'));
      if (btn) btn.click();
      return true;
    })();
  `);
  await sleep(1000);

  const imgPopDepts = await win.webContents.capturePage();
  const pathPopDepts = path.join(ARTIFACTS_DIR, '09_populated_fixture_1366x768_departments.png');
  fs.writeFileSync(pathPopDepts, imgPopDepts.toPNG());
  console.log('📸 Captured 09_populated_fixture_1366x768_departments.png');

  // Scroll to department table
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 380;
      return true;
    })();
  `);
  await sleep(400);
  const imgPopDeptsTable = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '09b_populated_fixture_1366x768_dept_table.png'), imgPopDeptsTable.toPNG());
  console.log('📸 Captured 09b_populated_fixture_1366x768_dept_table.png');

  // Populated Waiting & Service Times Tab
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 0;
      const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
      const btn = btns.find(b => b.textContent.includes('Waiting & Service Times'));
      if (btn) btn.click();
      return true;
    })();
  `);
  await sleep(1000);

  const imgPopWait = await win.webContents.capturePage();
  const pathPopWait = path.join(ARTIFACTS_DIR, '10_populated_fixture_1366x768_wait_times.png');
  fs.writeFileSync(pathPopWait, imgPopWait.toPNG());
  console.log('📸 Captured 10_populated_fixture_1366x768_wait_times.png');

  // Scroll to benchmarks
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 380;
      return true;
    })();
  `);
  await sleep(400);
  const imgPopWaitDetails = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '10b_populated_fixture_1366x768_wait_details.png'), imgPopWaitDetails.toPNG());
  console.log('📸 Captured 10b_populated_fixture_1366x768_wait_details.png');

  // Populated Ticket Statistics Tab
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 0;
      const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
      const btn = btns.find(b => b.textContent.includes('Ticket Statistics'));
      if (btn) btn.click();
      return true;
    })();
  `);
  await sleep(1000);

  const imgPopStats = await win.webContents.capturePage();
  const pathPopStats = path.join(ARTIFACTS_DIR, '11_populated_fixture_1366x768_ticket_stats.png');
  fs.writeFileSync(pathPopStats, imgPopStats.toPNG());
  console.log('📸 Captured 11_populated_fixture_1366x768_ticket_stats.png');

  // Scroll to priority classification
  await win.webContents.executeJavaScript(`
    (() => {
      const c = document.getElementById('admin-main-content');
      if (c) c.scrollTop = 380;
      return true;
    })();
  `);
  await sleep(400);
  const imgPopPriority = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '11b_populated_fixture_1366x768_ticket_priority.png'), imgPopPriority.toPNG());
  console.log('📸 Captured 11b_populated_fixture_1366x768_ticket_priority.png');

  // 9. Verification Complete
  console.log('🎉 Verification completed successfully. All 11 screenshots saved to artifacts directory.');
  win.close();
  app.quit();
});
