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
app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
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

  win.setContentSize(1366, 768);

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

  // Navigate to Admin and switch to departments tab
  console.log('Navigating to /#/admin and clicking Departments tab...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2000);

  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const deptBtn = btns.find(b => b.textContent.includes('Departments'));
      if (deptBtn) deptBtn.click();
    })();
  `);
  await sleep(1500);

  const shotPath = path.join(ARTIFACTS_DIR, 'departments_current_1366x768.png');
  const img = await win.capturePage();
  fs.writeFileSync(shotPath, img.toPNG());
  console.log('Saved screenshot to:', shotPath);

  // Also test clicking "Add Department" to see modal
  await win.webContents.executeJavaScript(`
    document.querySelector('.btn-create-dept')?.click();
  `);
  await sleep(600);

  const modalPath = path.join(ARTIFACTS_DIR, 'departments_modal_current.png');
  const modalImg = await win.capturePage();
  fs.writeFileSync(modalPath, modalImg.toPNG());
  console.log('Saved modal screenshot to:', modalPath);

  app.quit();
});
