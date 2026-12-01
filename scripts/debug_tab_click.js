const { app, BrowserWindow } = require('electron');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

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
  await sleep(2000);

  // Inspect what elements exist
  const audit = await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
      const picker = document.querySelector('.ra-picker-btn');
      return {
        tabCount: btns.length,
        tabTexts: btns.map(b => b.textContent.trim()),
        hasPicker: Boolean(picker),
        pickerText: picker ? picker.textContent.trim() : ''
      };
    })();
  `);
  console.log('AUDIT INITIAL:', JSON.stringify(audit, null, 2));

  // Try clicking Department Performance using sendInputEvent
  const deptPos = await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
      const deptBtn = btns.find(b => b.textContent.includes('Department Performance'));
      if (!deptBtn) return null;
      const rect = deptBtn.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })();
  `);
  console.log('Dept button pos:', deptPos);

  if (deptPos) {
    win.webContents.sendInputEvent({ type: 'mouseDown', x: deptPos.x, y: deptPos.y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: deptPos.x, y: deptPos.y, button: 'left', clickCount: 1 });
    await sleep(500);

    const afterClick = await win.webContents.executeJavaScript(`
      (() => {
        const active = document.querySelector('.ra-tab-btn.active');
        const contentHeader = document.querySelector('.ra-tab-content h3, .ra-tab-content h2, .ra-card-title');
        return {
          activeTab: active ? active.textContent.trim() : null,
          contentHeader: contentHeader ? contentHeader.textContent.trim() : null
        };
      })();
    `);
    console.log('AFTER INPUT EVENT CLICK:', JSON.stringify(afterClick, null, 2));
  }

  // Also test Date Picker popover with sendInputEvent
  const pickerPos = await win.webContents.executeJavaScript(`
    (() => {
      const picker = document.querySelector('.ra-picker-btn');
      if (!picker) return null;
      const rect = picker.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })();
  `);
  console.log('Picker pos:', pickerPos);

  if (pickerPos) {
    win.webContents.sendInputEvent({ type: 'mouseDown', x: pickerPos.x, y: pickerPos.y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: pickerPos.x, y: pickerPos.y, button: 'left', clickCount: 1 });
    await sleep(500);

    const popoverOpen = await win.webContents.executeJavaScript(`
      Boolean(document.querySelector('.ra-date-popover'))
    `);
    console.log('POPOVER OPEN AFTER CLICK:', popoverOpen);
  }

  app.quit();
});
