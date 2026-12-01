const { app, BrowserWindow } = require('electron');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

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
app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  console.log('🔄 Checking Queue Control in normal unmocked flow...');

  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: false,
    frame: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  // Track network requests to verify real API traffic
  const apiRequests = [];
  win.webContents.session.webRequest.onCompleted({ urls: ['*://*/*'] }, (details) => {
    if (details.url.includes('/api/')) {
      apiRequests.push({
        url: details.url,
        statusCode: details.statusCode,
        method: details.method
      });
    }
  });

  // Authenticate session in localStorage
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

  // Navigate directly to Queue Control through normal application flow
  console.log('Navigating to /#/admin/queue-control...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin/queue-control`);
  await sleep(2500);

  // Inspect client environment: confirm native fetch, lack of mock variables, real DOM data
  const clientCheck = await win.webContents.executeJavaScript(`
    (() => {
      return {
        isNativeFetch: window.fetch.toString().includes('[native code]'),
        hasMockActiveTicket: typeof window.__mockActiveTicket !== 'undefined',
        hasMockQueue: typeof window.__mockQueue !== 'undefined',
        selectedCounterText: document.querySelector('.qc-counter-select')?.selectedOptions[0]?.textContent?.trim() || null,
        counterOptionsCount: document.querySelectorAll('.qc-counter-select option').length,
        departmentText: document.querySelector('.qc-dept-pill')?.textContent?.trim() || null,
        callNextDisabled: document.querySelector('.qc-btn-call-next')?.disabled,
        recallDisabled: document.querySelector('.qc-action-btn:nth-child(1)')?.disabled,
        skipDisabled: document.querySelector('.qc-action-btn:nth-child(2)')?.disabled,
        completeDisabled: document.querySelector('.qc-action-btn:nth-child(3)')?.disabled,
        holdDisabled: document.querySelector('.qc-action-btn:nth-child(4)')?.disabled,
        transferDisabled: document.querySelector('.qc-action-btn:nth-child(5)')?.disabled,
        activeTicketText: document.querySelector('.qc-active-ticket-num')?.textContent?.trim() || 'NO TICKET',
        waitingListCount: document.querySelectorAll('.qc-queue-item').length
      };
    })()
  `);

  console.log('\n--- Client Environment Verification ---');
  console.log('Native fetch confirmed:', clientCheck.isNativeFetch);
  console.log('No mock objects present:', !clientCheck.hasMockActiveTicket && !clientCheck.hasMockQueue);
  console.log('Real counter loaded:', clientCheck.selectedCounterText, `(options: ${clientCheck.counterOptionsCount})`);
  console.log('Department loaded:', clientCheck.departmentText);
  console.log('Active ticket:', clientCheck.activeTicketText);
  console.log('Waiting items in real DB:', clientCheck.waitingListCount);

  console.log('\n--- Real API Calls Recorded by Network Layer ---');
  apiRequests.forEach(req => {
    console.log(`[HTTP ${req.statusCode}] ${req.method} ${req.url}`);
  });

  const allApisOk = apiRequests.length > 0 && apiRequests.every(r => r.statusCode >= 200 && r.statusCode < 400);
  console.log('\nAll API requests succeeded:', allApisOk);

  app.quit();
});
