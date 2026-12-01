const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\39d998b6-2eab-42cd-9d58-51e010305167';
const adminToken = 'test-admin-token';

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false
    }
  });

  win.webContents.setAudioMuted(true);

  // Load app and authenticate
  await win.loadURL(`http://127.0.0.1:5000/#/admin?tab=settings`);
  await new Promise(r => setTimeout(r, 1500));

  await win.webContents.executeJavaScript(`
    localStorage.setItem('token', '${adminToken}');
    localStorage.setItem('accessToken', '${adminToken}');
    localStorage.setItem('user', JSON.stringify({
      id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3',
      username: 'hits',
      role: 'admin',
      permissions: { canManageSettings: true }
    }));
  `);

  await win.loadURL(`http://127.0.0.1:5000/#/admin?tab=settings`);
  await new Promise(r => setTimeout(r, 2000));

  // Make sure we are on Hospital & General
  await win.webContents.executeJavaScript(`
    const btn = document.getElementById('tab-btn-general');
    if (btn) btn.click();
  `);
  await new Promise(r => setTimeout(r, 800));

  // Find which container is scrollable and scroll it
  const debugInfo = await win.webContents.executeJavaScript(`
    (() => {
      const waitCard = document.getElementById('section-patient-wait-time') || document.querySelector('.settings-wait-time-row');
      const getRect = el => el ? { top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, height: el.getBoundingClientRect().height } : null;
      const rectBefore = getRect(waitCard);
      
      const root = document.querySelector('.settings-root');
      if (root) root.scrollTop = 620;

      const scroller = document.querySelector('.admin-content-area');
      if (scroller) scroller.scrollTop = 620;

      window.scrollTo(0, 450);

      const rectAfter = getRect(waitCard);
      return { rectBefore, rectAfter, rootScroll: root?.scrollTop, areaScroll: scroller?.scrollTop, winScroll: window.scrollY };
    })()
  `);
  console.log('Debug info:', JSON.stringify(debugInfo, null, 2));
  
  win.webContents.invalidate();
  await new Promise(r => setTimeout(r, 1200));

  const image1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'screenshot_settings_wait_time_1366x768.png'), image1366.toPNG());
  fs.writeFileSync(path.join(__dirname, '..', 'screenshot_settings_wait_time_1366x768.png'), image1366.toPNG());
  console.log('✅ 1366x768 wait time screenshot captured.');

  // Now resize to 1920x1080 and scroll slightly to center slider
  win.setContentSize(1920, 1080);
  await new Promise(r => setTimeout(r, 800));

  await win.webContents.executeJavaScript(`
    const root = document.querySelector('.settings-root');
    if (root) root.scrollTop = 250;
  `);
  win.webContents.invalidate();
  await new Promise(r => setTimeout(r, 1000));

  const image1920 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'screenshot_settings_wait_time_1920x1080.png'), image1920.toPNG());
  fs.writeFileSync(path.join(__dirname, '..', 'screenshot_settings_wait_time_1920x1080.png'), image1920.toPNG());
  console.log('✅ 1920x1080 wait time screenshot captured.');

  win.destroy();
  app.quit();
  process.exit(0);
});
