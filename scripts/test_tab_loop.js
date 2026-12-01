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

  const tabNames = [
    'Overview & Flow',
    'Department Performance',
    'Counter Performance',
    'Waiting & Service Times',
    'Ticket Statistics'
  ];

  for (const name of tabNames) {
    const coords = await win.webContents.executeJavaScript(`
      (() => {
        const btns = Array.from(document.querySelectorAll('.ra-tab-btn'));
        const btn = btns.find(b => b.textContent.includes('${name}'));
        if (!btn) return null;
        const rect = btn.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2), text: btn.textContent.trim() };
      })()
    `);
    console.log('Tab coords for', name, coords);
    if (coords) {
      win.webContents.sendInputEvent({ type: 'mouseDown', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
      await sleep(500);

      const active = await win.webContents.executeJavaScript(`
        (() => {
          const a = document.querySelector('.ra-tab-btn.active');
          const h3 = document.querySelector('.ra-tab-content h3');
          const btns = Array.from(document.querySelectorAll('.ra-tab-btn')).map(b => ({
            text: b.textContent.trim(),
            className: b.className,
            borderBottom: getComputedStyle(b).borderBottomColor,
            color: getComputedStyle(b).color
          }));
          return { activeBtn: a ? a.textContent.trim() : null, h3: h3 ? h3.textContent.trim() : null, btns };
        })()
      `);
      console.log('Result after click:', JSON.stringify(active, null, 2));
    }
  }

  app.quit();
});
