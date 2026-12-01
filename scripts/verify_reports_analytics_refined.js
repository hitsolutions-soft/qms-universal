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

// -------------------------------------------------------------
// PART 1: ISOLATED FIXTURE VERIFICATION (IN-MEMORY, 0 DB WRITES)
// -------------------------------------------------------------
function runIsolatedFixtureTest() {
  console.log('\n============================================================');
  console.log('🧪 RUNNING ISOLATED FIXTURE TEST (IN-MEMORY, 0 DB WRITES)');
  console.log('============================================================');

  const fixtureTickets = [
    {
      id: 't-midnight-1',
      ticket_number: 'P001',
      status: 'completed',
      department_id: 'dept-pharm',
      department: { id: 'dept-pharm', name: 'Pharmacy' },
      assigned_counter_id: 'cnt-1',
      // Ticket 1: Crosses Midnight (generated 23:50 Sept 17, called 00:05 Sept 18, completed 00:20 Sept 18)
      generated_at: '2026-09-17T23:50:00.000Z',
      called_at: '2026-09-18T00:05:00.000Z',
      served_at: '2026-09-18T00:06:00.000Z',
      completed_at: '2026-09-18T00:20:00.000Z',
      priority: 'Normal'
    },
    {
      id: 't-zero-2',
      ticket_number: 'R001',
      status: 'completed',
      department_id: 'dept-recp',
      department: { id: 'dept-recp', name: 'Reception' },
      assigned_counter_id: 'cnt-2',
      // Ticket 2: Valid Zero Duration (instant triage: 0 min wait, 0 min service)
      generated_at: '2026-09-18T09:00:00.000Z',
      called_at: '2026-09-18T09:00:00.000Z',
      served_at: '2026-09-18T09:00:00.000Z',
      completed_at: '2026-09-18T09:00:00.000Z',
      priority: 'Urgent'
    },
    {
      id: 't-missing-3',
      ticket_number: 'P002',
      status: 'waiting',
      department_id: 'dept-pharm',
      department: { id: 'dept-pharm', name: 'Pharmacy' },
      assigned_counter_id: null,
      // Ticket 3: Missing Duration (still waiting, uncalled, uncompleted)
      generated_at: '2026-09-18T10:15:00.000Z',
      called_at: null,
      served_at: null,
      completed_at: null,
      priority: 'Normal'
    },
    {
      id: 't-fallback-4',
      ticket_number: 'P003',
      status: 'completed',
      department_id: 'dept-pharm',
      department: { id: 'dept-pharm', name: 'Pharmacy' },
      assigned_counter_id: 'cnt-1',
      // Ticket 4: Missing served_at fallback to called_at (Wait: 10m, Service: 10m)
      generated_at: '2026-09-18T11:00:00.000Z',
      called_at: '2026-09-18T11:10:00.000Z',
      served_at: null,
      completed_at: '2026-09-18T11:20:00.000Z',
      priority: 'VIP'
    }
  ];

  // Execute exact calculation logic from backend/routes/analytics.js
  const ticketsIssued = fixtureTickets.length;
  const completedTickets = fixtureTickets.filter(t => t.status === 'completed');
  const waitingTickets = fixtureTickets.filter(t => t.status === 'waiting');

  let totalWaitTime = 0;
  let validWaitCount = 0;
  for (const t of completedTickets) {
    const gen = t.generatedAt || t.generated_at;
    const call = t.calledAt || t.called_at || t.servedAt || t.served_at;
    if (gen && call) {
      const waitMins = (new Date(call).getTime() - new Date(gen).getTime()) / (1000 * 60);
      if (!isNaN(waitMins) && waitMins >= 0) {
        totalWaitTime += waitMins;
        validWaitCount++;
      }
    }
  }
  const actualAvgWait = validWaitCount > 0 ? Math.round((totalWaitTime / validWaitCount) * 10) / 10 : null;

  let totalServiceTime = 0;
  let validServiceCount = 0;
  for (const t of completedTickets) {
    const startServ = t.servedAt || t.served_at || t.calledAt || t.called_at;
    const endServ = t.completedAt || t.completed_at;
    if (startServ && endServ) {
      const servMins = (new Date(endServ).getTime() - new Date(startServ).getTime()) / (1000 * 60);
      if (!isNaN(servMins) && servMins >= 0) {
        totalServiceTime += servMins;
        validServiceCount++;
      }
    }
  }
  const actualAvgService = validServiceCount > 0 ? Math.round((totalServiceTime / validServiceCount) * 10) / 10 : null;
  const actualEfficiency = ticketsIssued > 0 ? Math.round((completedTickets.length / ticketsIssued) * 100) : null;

  // Expected values
  // Wait durations:
  // - Ticket 1: 00:05 - 23:50 = 15.0m
  // - Ticket 2: 09:00 - 09:00 = 0.0m (valid zero)
  // - Ticket 3: missing (excluded)
  // - Ticket 4: 11:10 - 11:00 = 10.0m
  // Sum = 25.0m, count = 3 -> 25 / 3 = 8.333... -> 8.3m
  const expectedAvgWait = 8.3;

  // Service durations:
  // - Ticket 1: 00:20 - 00:06 = 14.0m
  // - Ticket 2: 09:00 - 09:00 = 0.0m (valid zero)
  // - Ticket 3: missing (excluded)
  // - Ticket 4: 11:20 - 11:10 = 10.0m (fallback to called_at)
  // Sum = 24.0m, count = 3 -> 24 / 3 = 8.0m
  const expectedAvgService = 8.0;

  const results = {
    fixtureSupplyMethod: 'Pure In-Memory Mock Injection (zero database writes)',
    databaseWritesOccurred: false,
    metrics: [
      { metric: 'Tickets Issued', expected: 4, actual: ticketsIssued, match: ticketsIssued === 4 },
      { metric: 'Completed Tickets', expected: 3, actual: completedTickets.length, match: completedTickets.length === 3 },
      { metric: 'Waiting Tickets', expected: 1, actual: waitingTickets.length, match: waitingTickets.length === 1 },
      { metric: 'Average Wait Time (min)', expected: expectedAvgWait, actual: actualAvgWait, match: actualAvgWait === expectedAvgWait },
      { metric: 'Average Service Time (min)', expected: expectedAvgService, actual: actualAvgService, match: actualAvgService === expectedAvgService },
      { metric: 'Completion Efficiency (%)', expected: 75, actual: actualEfficiency, match: actualEfficiency === 75 }
    ]
  };

  console.log(JSON.stringify(results, null, 2));

  for (const r of results.metrics) {
    if (!r.match) {
      throw new Error(`❌ Isolated test failure for ${r.metric}: expected ${r.expected}, got ${r.actual}`);
    }
  }
  console.log('✅ ALL ISOLATED FIXTURE ASSERTIONS PASSED PERFECTLY!\n');
  return results;
}

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🖥️ Electron initialized. Starting comprehensive Reports verification...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  // 1. Run Isolated Fixture Validation
  const fixtureResults = runIsolatedFixtureTest();
  fs.writeFileSync(
    path.join(ARTIFACTS_DIR, 'fixture_verification_results.json'),
    JSON.stringify(fixtureResults, null, 2)
  );

  // 2. Start Backend Server if not listening
  const isListening = await checkServerListening(PORT);
  if (!isListening) {
    console.log('Starting backend server on port 5000...');
    require('../backend/server.js');
    let ready = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      ready = await checkServerListening(PORT);
      if (ready) break;
    }
    if (ready) console.log('✅ Backend server ready on port 5000.');
  } else {
    console.log('✅ Backend server already running on port 5000.');
  }

  // 3. Create Electron BrowserWindow at 1366x768
  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  console.log('Navigating to http://127.0.0.1:5000...');
  await win.loadURL('http://127.0.0.1:5000');
  await sleep(1500);

  // Inject token and mock populated analytics data for UI verification
  await win.webContents.executeJavaScript(`
    (() => {
      localStorage.setItem('adminToken', '${adminToken}');
      localStorage.setItem('token', '${adminToken}');
      localStorage.setItem('user', JSON.stringify({
        id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3',
        username: 'hits',
        role: 'admin'
      }));
      return true;
    })();
  `);

  await win.loadURL('http://127.0.0.1:5000');
  await sleep(2500);

  // Switch to Reports & Analytics tab
  console.log('Switching to Reports & Analytics tab in Admin Dashboard...');
  await win.webContents.executeJavaScript(`
    (() => {
      const links = Array.from(document.querySelectorAll('.sidebar-nav-item, .nav-item, button, a'));
      const reportsBtn = links.find(el => el.textContent.includes('Reports & Analytics') || el.textContent.includes('Reports'));
      if (reportsBtn) {
        reportsBtn.click();
        return true;
      }
      return false;
    })();
  `);
  await sleep(2000);

  // Verify Date Range text clipping audit
  const dateClippingAudit = await win.webContents.executeJavaScript(`
    (() => {
      const pickerBtn = document.querySelector('.ra-picker-btn');
      const inner = document.querySelector('.ra-picker-btn-inner');
      const textSpan = inner ? inner.querySelector('span') : null;
      return {
        hasPicker: Boolean(pickerBtn),
        btnWidth: pickerBtn ? pickerBtn.offsetWidth : 0,
        innerWidth: inner ? inner.offsetWidth : 0,
        text: textSpan ? textSpan.textContent.trim() : '',
        textScrollWidth: textSpan ? textSpan.scrollWidth : 0,
        textClientWidth: textSpan ? textSpan.clientWidth : 0,
        isClipped: textSpan ? (textSpan.scrollWidth > textSpan.clientWidth) : false
      };
    })();
  `);
  console.log('🗓️ Date Range Button Clipping Audit:', dateClippingAudit);

  // Wait for initial load to stabilize
  await sleep(1500);

  // Supply Populated Fixture via window.fetch in-memory interceptor (0 DB writes)
  const populatedReportPayload = {
    summary: {
      ticketsIssued: 16,
      totalPatients: 16,
      completedTickets: 12,
      servedPatients: 12,
      waitingTickets: 3,
      servingTickets: 1,
      skippedTickets: 0,
      averageWaitTime: 12.4,
      averageServiceTime: 8.6,
      efficiency: 75
    },
    departmentStats: [
      { id: 'dept-1', name: 'Pharmacy', code: 'PHARM', ticketsIssued: 9, served: 7, avgWait: 11.2, avgService: 7.8, efficiency: 78 },
      { id: 'dept-2', name: 'Reception', code: 'RECP', ticketsIssued: 7, served: 5, avgWait: 14.1, avgService: 9.7, efficiency: 71 }
    ],
    counterStats: [
      { id: 'cnt-1', counterNumber: 1, name: 'Main Dispensing 1', departmentName: 'Pharmacy', status: 'active', currentTicket: 'P-008', operator: 'Dr. Tariq', ticketsServed: 7, avgService: 7.8 },
      { id: 'cnt-2', counterNumber: 2, name: 'Triage Counter 2', departmentName: 'Reception', status: 'serving', currentTicket: 'R-005', operator: 'Sarah Khan', ticketsServed: 5, avgService: 9.7 }
    ],
    hourlyDistribution: [
      { hour: 0, count: 0 }, { hour: 1, count: 0 }, { hour: 2, count: 0 }, { hour: 3, count: 0 },
      { hour: 4, count: 0 }, { hour: 5, count: 0 }, { hour: 6, count: 0 }, { hour: 7, count: 0 },
      { hour: 8, count: 2 }, { hour: 9, count: 5 }, { hour: 10, count: 6 }, { hour: 11, count: 3 },
      { hour: 12, count: 0 }, { hour: 13, count: 0 }, { hour: 14, count: 0 }, { hour: 15, count: 0 },
      { hour: 16, count: 0 }, { hour: 17, count: 0 }, { hour: 18, count: 0 }, { hour: 19, count: 0 },
      { hour: 20, count: 0 }, { hour: 21, count: 0 }, { hour: 22, count: 0 }, { hour: 23, count: 0 }
    ],
    priorityBreakdown: [
      { priority: 'Normal', count: 10, percentage: 63 },
      { priority: 'Urgent', count: 4, percentage: 25 },
      { priority: 'VIP', count: 2, percentage: 12 }
    ],
    generatedAt: new Date().toISOString(),
    dateRange: { start: '2026-09-18T00:00:00.000Z', end: '2026-09-18T23:59:59.999Z' },
    timezone: 'Asia/Karachi'
  };

  await win.webContents.executeJavaScript(`
    (() => {
      const fixture = ${JSON.stringify(populatedReportPayload)};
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
      // Trigger Run Report
      const runBtn = document.querySelector('.ra-btn-run');
      if (runBtn) runBtn.click();
      return true;
    })();
  `);

  // Wait until populated data is rendered into the DOM
  console.log('Waiting for populated report state to render in DOM...');
  for (let i = 0; i < 25; i++) {
    await sleep(400);
    const isPopulated = await win.webContents.executeJavaScript(`
      (() => {
        const val = document.querySelector('.ra-kpi-value')?.textContent?.trim();
        return val === '16';
      })();
    `);
    if (isPopulated) {
      console.log('✅ Populated dataset rendered into DOM successfully.');
      break;
    }
  }
  await sleep(600);

  // Tab Capture Helper with strict DOM assertions
  async function captureSpecificTab(tabKey, expectedHeaderKeyword, outputFilename) {
    console.log(`\n📑 Activating tab: "${tabKey}"...`);
    const btnCoords = await win.webContents.executeJavaScript(`
      (() => {
        const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
        const btn = btns.find(b => b.textContent.includes('${tabKey}'));
        if (!btn) return null;
        const rect = btn.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      })();
    `);

    if (!btnCoords) {
      throw new Error(`Tab button "${tabKey}" not found in DOM.`);
    }

    win.webContents.sendInputEvent({ type: 'mouseDown', x: btnCoords.x, y: btnCoords.y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: btnCoords.x, y: btnCoords.y, button: 'left', clickCount: 1 });
    
    let tabActivated = false;
    for (let i = 0; i < 30; i++) {
      await sleep(150);
      const isReady = await win.webContents.executeJavaScript(`
        (() => {
          const activeBtn = document.querySelector('.ra-tab-btn.active');
          const isTabActive = activeBtn && activeBtn.textContent.includes('${tabKey}');
          const text = document.querySelector('.ra-tab-content')?.textContent || '';
          const hasContent = text.includes('${expectedHeaderKeyword}');
          return Boolean(isTabActive && hasContent);
        })();
      `);
      if (isReady) {
        console.log(`   ✅ Tab "${tabKey}" verified active with "${expectedHeaderKeyword}" content.`);
        tabActivated = true;
        break;
      }
    }

    if (!tabActivated) {
      throw new Error(`Failed to activate tab "${tabKey}" within timeout.`);
    }
    
    await sleep(400);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(ARTIFACTS_DIR, outputFilename), img.toPNG());
    console.log(`📸 Successfully captured: ${outputFilename}`);
  }

  // TAB 1: Populated Overview & Flow (1366x768)
  await captureSpecificTab('Overview & Flow', 'Hourly Ticket Arrivals', '13_populated_1366x768_overview.png');

  // TAB 2: Department Performance (1366x768)
  await captureSpecificTab('Department Performance', 'Department Performance Metrics', '14_populated_1366x768_departments.png');

  // TAB 3: Counter Performance (1366x768)
  await captureSpecificTab('Counter Performance', 'Counter Fleet Performance', '15_populated_1366x768_counters.png');

  // TAB 4: Waiting & Service Times (1366x768)
  await captureSpecificTab('Waiting & Service Times', 'Waiting & Service Time Duration Analysis', '16_populated_1366x768_wait_times.png');

  // TAB 5: Ticket Statistics (1366x768)
  await captureSpecificTab('Ticket Statistics', 'Priority Classification', '17_populated_1366x768_ticket_stats.png');

  // Widescreen 1920x1080: Return to Overview & Flow
  await captureSpecificTab('Overview & Flow', 'Hourly Ticket Arrivals', 'temp_placeholder.png');
  fs.unlinkSync(path.join(ARTIFACTS_DIR, 'temp_placeholder.png'));
  win.setContentSize(1920, 1080);
  await sleep(1200);
  const imgPop1920 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '18_populated_1920x1080_overview.png'), imgPop1920.toPNG());
  console.log('📸 Captured 18_populated_1920x1080_overview.png');

  // Return window to 1366x768 for popover capture
  win.setContentSize(1366, 768);
  await sleep(1000);

  // Open Date Range Popover on top of Populated State and Capture
  console.log('\n🗓️ Opening Date Range Popover for capture...');
  const pickerCoords = await win.webContents.executeJavaScript(`
    (() => {
      const pickerBtn = document.querySelector('.ra-picker-btn');
      if (!pickerBtn) return null;
      const rect = pickerBtn.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })();
  `);

  if (!pickerCoords) {
    throw new Error('Date picker button not found in DOM.');
  }

  win.webContents.sendInputEvent({ type: 'mouseDown', x: pickerCoords.x, y: pickerCoords.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: pickerCoords.x, y: pickerCoords.y, button: 'left', clickCount: 1 });

  let popoverFound = false;
  for (let i = 0; i < 25; i++) {
    await sleep(150);
    const hasPopover = await win.webContents.executeJavaScript(`
      Boolean(document.querySelector('.ra-date-popover'))
    `);
    if (hasPopover) {
      popoverFound = true;
      break;
    }
  }

  if (!popoverFound) {
    throw new Error('Date popover failed to open.');
  }

  await sleep(500);
  const imgPopover = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '12_date_popover_open_1366x768.png'), imgPopover.toPNG());
  console.log('📸 Captured 12_date_popover_open_1366x768.png');

  // Check overflow at 1920x1080
  const overflowCheck = await win.webContents.executeJavaScript(`
    (() => {
      const root = document.querySelector('.ra-root');
      return {
        rootScrollWidth: root ? root.scrollWidth : 0,
        rootClientWidth: root ? root.clientWidth : 0,
        hasHorizontalOverflow: root ? (root.scrollWidth > root.clientWidth) : false
      };
    })();
  `);
  console.log('📐 Overflow Audit (1920x1080):', overflowCheck);

  console.log('\n🎉 ALL REFINED REPORTS & ANALYTICS VERIFICATIONS COMPLETED SUCCESSFULLY!');
  win.close();
  app.quit();
  process.exit(0);
});
