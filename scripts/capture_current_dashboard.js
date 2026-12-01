const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '8h' }
);

const cp = spawn(CHROME_PATH, [
  '--headless=new',
  '--remote-debugging-port=9223',
  '--no-first-run',
  '--hide-scrollbars',
  '--disable-extensions',
  '--disable-gpu',
  'about:blank'
]);

setTimeout(async () => {
  try {
    const list = await new Promise((res, rej) => http.get('http://127.0.0.1:9223/json/list', r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => res(JSON.parse(d)));
    }).on('error', rej));

    const pageTarget = list.find(t => t.type === 'page') || list[0];
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise(r => ws.onopen = r);

    let id = 1;
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const cur = id++;
      const timer = setTimeout(() => reject(new Error('timeout ' + method)), 8000);
      const handler = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id === cur) {
          clearTimeout(timer);
          ws.removeEventListener('message', handler);
          if (msg.error) reject(msg.error);
          else resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cur, method, params }));
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: 'http://127.0.0.1:5000' });
    await new Promise(r => setTimeout(r, 1000));

    const authPayload = JSON.stringify({
      accessToken: adminToken,
      token: adminToken,
      user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'Admin', role: 'admin', name: 'Admin' }),
      component: 'admin',
      isAuthenticated: 'true'
    });
    await send('Runtime.evaluate', {
      expression: `(() => {
        const p = ${authPayload};
        for (const [k, v] of Object.entries(p)) {
          localStorage.setItem(k, v);
          sessionStorage.setItem(k, v);
        }
      })()`,
      awaitPromise: true
    });

    await send('Page.navigate', { url: 'http://127.0.0.1:5000/#/admin/dashboard' });
    await new Promise(r => setTimeout(r, 2500));

    const takeScreenshot = async (w, h, filename) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await new Promise(r => setTimeout(r, 500));
      const res = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(__dirname, '..', filename), Buffer.from(res.data, 'base64'));
      console.log(`Saved screenshot ${filename}`);
    };

    await takeScreenshot(1920, 1080, 'current_dashboard_before_1920.png');
    await takeScreenshot(1366, 768, 'current_dashboard_before_1366.png');
  } catch (e) {
    console.error('Error:', e);
  } finally {
    cp.kill();
    process.exit(0);
  }
}, 1500);
