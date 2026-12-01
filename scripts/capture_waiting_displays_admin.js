const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\a55a63ed-d1e0-4afb-85d8-795f9d8e8f7f';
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

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🖥️ Electron initialized. Capturing Waiting Displays admin management...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  const isListening = await checkServerListening(PORT);
  if (!isListening) {
    console.error('Server not listening on port 5000');
    process.exit(1);
  }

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

  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(800);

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
    })();
  `);

  console.log('Navigating to Waiting Displays tab...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2500);

  // Click Waiting Displays menu item
  const tabClicked = await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      console.log('Available menu items:', btns.map(b => b.textContent.trim()));
      const waitBtn = btns.find(b => b.textContent.includes('Waiting Displays') || b.textContent.includes('waiting'));
      if (waitBtn) {
        waitBtn.click();
        return true;
      }
      return false;
    })();
  `);
  console.log('Waiting Displays tab clicked:', tabClicked);
  await sleep(2500);

  // Capture 1366x768 screenshot
  const shot1366 = await win.webContents.capturePage();
  const path1366 = path.join(ARTIFACTS_DIR, 'waiting_displays_admin_1366x768.png');
  fs.writeFileSync(path1366, shot1366.toPNG());
  console.log(`📸 Saved 1366x768 screenshot: ${path1366}`);

  // Inspect page details
  const pageDetails = await win.webContents.executeJavaScript(`
    (() => {
      const title = document.querySelector('.disp-title, h1, h2')?.textContent?.trim();
      const subtitle = document.querySelector('.disp-subtitle, .subtitle, p')?.textContent?.trim();
      const metricCards = Array.from(document.querySelectorAll('.disp-metric-card, .disp-summary-card, .metric-card')).map(c => c.textContent.trim().replace(/\\s+/g, ' '));
      const cards = Array.from(document.querySelectorAll('.disp-card, .display-card, .device-card')).map(c => c.textContent.trim().replace(/\\s+/g, ' '));
      return { title, subtitle, metricCards, cardsCount: cards.length, cardsSnippet: cards.slice(0, 3) };
    })()
  `);
  console.log('Page details:', JSON.stringify(pageDetails, null, 2));

  // Open modal (Add or Edit)
  console.log('Opening dialog modal...');
  const modalOpened = await win.webContents.executeJavaScript(`
    (() => {
      const editBtn = document.querySelector('.disp-card-actions button, .disp-action-btn, button[title*="Edit"]');
      if (editBtn) {
        editBtn.click();
        return 'edit';
      }
      const addBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Add Display') || b.textContent.includes('Register'));
      if (addBtn) {
        addBtn.click();
        return 'add';
      }
      return null;
    })();
  `);
  console.log('Modal opened mode:', modalOpened);
  await sleep(1500);

  // Capture dialog screenshot
  const shotDialog = await win.webContents.capturePage();
  const pathDialog = path.join(ARTIFACTS_DIR, 'waiting_displays_dialog.png');
  fs.writeFileSync(pathDialog, shotDialog.toPNG());
  console.log(`📸 Saved Dialog screenshot: ${pathDialog}`);

  // Close modal
  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.disp-modal-close, .modal-close, button[aria-label="Close dialog"], .btn-cancel');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(800);

  // Resize to 1920x1080
  win.setContentSize(1920, 1080);
  await sleep(1000);

  const shot1920 = await win.webContents.capturePage();
  const path1920 = path.join(ARTIFACTS_DIR, 'waiting_displays_admin_1920x1080.png');
  fs.writeFileSync(path1920, shot1920.toPNG());
  console.log(`📸 Saved 1920x1080 screenshot: ${path1920}`);

  app.quit();
});
