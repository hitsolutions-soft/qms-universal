const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const CONVERSATION_ID = '39d998b6-2eab-42cd-9d58-51e010305167';
const ARTIFACTS_DIR = path.join('C:\\Users\\bader\\.gemini\\antigravity-ide\\brain', CONVERSATION_ID);

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    show: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, webSecurity: false }
  });

  await win.loadURL('http://127.0.0.1:5000/#/admin?tab=settings');
  await new Promise(r => setTimeout(r, 1500));

  await win.webContents.executeJavaScript(`
    localStorage.setItem('token', 'test-token');
    localStorage.setItem('accessToken', 'test-token');
    localStorage.setItem('user', JSON.stringify({ id: '1', username: 'hits', role: 'admin', permissions: { canManageSettings: true } }));
  `);

  await win.loadURL('http://127.0.0.1:5000/#/admin?tab=settings');
  await new Promise(r => setTimeout(r, 2000));

  // Click Maintenance tab
  await win.webContents.executeJavaScript(`
    const btn = document.getElementById('tab-btn-maintenance');
    if (btn) btn.click();
  `);
  await new Promise(r => setTimeout(r, 800));

  // Scroll down to Database Telemetry & Metadata
  await win.webContents.executeJavaScript(`
    const root = document.querySelector('.settings-root');
    if (root) root.scrollTop = 450;
  `);
  win.webContents.invalidate();
  await new Promise(r => setTimeout(r, 1000));

  const img = await win.webContents.capturePage();
  const filename = 'screenshot_settings_telemetry_1920x1080.png';
  fs.writeFileSync(path.join(ARTIFACTS_DIR, filename), img.toPNG());
  fs.writeFileSync(path.join(__dirname, '..', filename), img.toPNG());
  console.log('✅ Captured maintenance telemetry screenshot.');

  win.destroy();
  app.quit();
  process.exit(0);
});
