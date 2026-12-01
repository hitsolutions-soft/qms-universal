const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const CONVERSATION_ID = 'b6ac3800-1de4-4566-89a1-114ea41424d1';
const ARTIFACTS_DIR = path.join('C:\\Users\\bader\\.gemini\\antigravity-ide\\brain', CONVERSATION_ID);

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
  const http = require('http');
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
  });
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const isListening = await checkServerListening(5000);
  if (!isListening) {
    console.log('Starting backend server on port 5000...');
    require('../backend/server.js');
    let ready = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      ready = await checkServerListening(5000);
      if (ready) break;
    }
    console.log('Server ready:', ready);
  }

  const win = new BrowserWindow({ width: 1366, height: 768, show: false });
  win.webContents.on('console-message', (e, level, message) => {
    console.log('PAGE LOG:', message);
  });
  await win.loadURL('http://127.0.0.1:5000');
  await sleep(1500);

  await win.webContents.executeJavaScript(`
    localStorage.setItem('adminToken', '${adminToken}');
    localStorage.setItem('token', '${adminToken}');
    localStorage.setItem('user', JSON.stringify({ id: '4c1d69aa', username: 'hits', role: 'admin' }));
  `);

  await win.loadURL('http://127.0.0.1:5000');
  await sleep(2000);

  await win.webContents.executeJavaScript(`
    const links = Array.from(document.querySelectorAll('.sidebar-nav-item, .nav-item, button, a'));
    const reportsBtn = links.find(el => el.textContent.includes('Reports & Analytics') || el.textContent.includes('Reports'));
    if (reportsBtn) reportsBtn.click();
  `);
  await sleep(1500);

  // Supply Populated Fixture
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

  // Wait until initial load finishes so runBtn is not disabled
  console.log('Waiting for initial load to finish...');
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    const notDisabled = await win.webContents.executeJavaScript(`
      (() => {
        const btn = document.querySelector('.ra-btn-run');
        return Boolean(btn && !btn.disabled);
      })()
    `);
    if (notDisabled) {
      console.log('Run button is enabled.');
      break;
    }
  }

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
      const runBtn = document.querySelector('.ra-btn-run');
      if (runBtn) runBtn.click();
      return true;
    })();
  `);
  // Wait until populated data is loaded into the DOM and NOT loading
  console.log('Waiting for populated data to finish loading...');
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    const ready = await win.webContents.executeJavaScript(`
      (() => {
        const val = document.querySelector('.ra-kpi-value')?.textContent?.trim();
        const isLoading = Boolean(document.querySelector('.ra-loading-box'));
        return val === '16' && !isLoading;
      })()
    `);
    if (ready) {
      console.log('Populated data confirmed in DOM.');
      break;
    }
  }
  await sleep(500);

  // Click Department Performance tab
  console.log('Finding Department Performance tab coordinates...');
  const coords = await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
      const btn = btns.find(b => b.textContent.includes('Department Performance'));
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()
  `);
  console.log('Dept coords:', coords);

  win.webContents.sendInputEvent({ type: 'mouseDown', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });

  for (let i = 0; i < 30; i++) {
    await sleep(200);
    const active = await win.webContents.executeJavaScript(`
      (() => {
        const a = document.querySelector('.ra-tab-btn.active');
        const h3 = document.querySelector('.ra-tab-content h3');
        return Boolean(a && a.textContent.includes('Department Performance') && h3 && h3.textContent.includes('Department Performance Metrics'));
      })()
    `);
    if (active) {
      console.log('Department tab confirmed active in DOM.');
      break;
    }
  }
  await sleep(400);

  const status = await win.webContents.executeJavaScript(`
    (() => {
      const active = document.querySelector('.ra-tab-btn.active');
      const h3 = document.querySelector('.ra-tab-content h3');
      return {
        activeTab: active ? active.textContent.trim() : null,
        h3: h3 ? h3.textContent.trim() : null
      };
    })()
  `);
  console.log('Tab status:', status);

  // Force Chromium surface repaint
  win.setContentSize(1367, 768);
  await sleep(150);
  win.setContentSize(1366, 768);
  await sleep(300);

  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, '14_populated_1366x768_departments.png'), img.toPNG());
  console.log('📸 Wrote 14_populated_1366x768_departments.png');

  app.quit();
});
