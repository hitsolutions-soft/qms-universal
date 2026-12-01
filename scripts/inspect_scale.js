const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const jwt = require('../backend/node_modules/jsonwebtoken');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '8h' }
);

const cp = spawn(CHROME_PATH, [
  '--headless=new',
  '--remote-debugging-port=9222',
  '--no-first-run',
  '--hide-scrollbars',
  '--disable-extensions',
  '--disable-gpu',
  'about:blank'
]);

setTimeout(async () => {
  try {
    const list = await new Promise((res, rej) => http.get('http://127.0.0.1:9222/json/list', r => {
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
      const timer = setTimeout(() => reject(new Error('timeout ' + method)), 5000);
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
      user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', name: 'System Administrator' }),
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

    const checkSizes = async (w, h, dsf) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
      await new Promise(r => setTimeout(r, 300));
      const res = await send('Runtime.evaluate', {
        expression: `(() => {
          const sidebar = document.querySelector('.admin-sidebar');
          const header = document.querySelector('.admin-header-theme');
          const heading = document.querySelector('.qms-page-heading');
          const menuItem = document.querySelector('.menu-item');
          const content = document.querySelector('.admin-content-area');
          const kpiCard = document.querySelector('.qms-kpi-card');
          const summaryGrid = document.querySelector('.qms-infra-grid-4');
          const summaryCard = document.querySelector('.qms-infra-card');
          const pageHeader = document.querySelector('.qms-page-header');
          return {
            viewport: {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              devicePixelRatio: window.devicePixelRatio
            },
            sidebar: sidebar ? {
              width: Math.round(sidebar.getBoundingClientRect().width),
              computedWidth: getComputedStyle(sidebar).width
            } : null,
            header: header ? {
              height: Math.round(header.getBoundingClientRect().height),
              computedHeight: getComputedStyle(header).height
            } : null,
            bodyText: {
              fontSize: getComputedStyle(document.body).fontSize,
              lineHeight: getComputedStyle(document.body).lineHeight
            },
            pageHeader: pageHeader ? {
              alignItems: getComputedStyle(pageHeader).alignItems,
              borderBottom: getComputedStyle(pageHeader).borderBottom
            } : null,
            heading: heading ? {
              fontSize: getComputedStyle(heading).fontSize,
              textAlign: getComputedStyle(heading).textAlign
            } : null,
            menuItem: menuItem ? {
              height: Math.round(menuItem.getBoundingClientRect().height),
              fontSize: getComputedStyle(menuItem).fontSize,
              padding: getComputedStyle(menuItem).padding
            } : null,
            contentPadding: content ? getComputedStyle(content).padding : null,
            kpiCard: kpiCard ? {
              height: Math.round(kpiCard.getBoundingClientRect().height),
              padding: getComputedStyle(kpiCard).padding
            } : null,
            summaryCard: summaryCard ? {
              height: Math.round(summaryCard.getBoundingClientRect().height),
              padding: getComputedStyle(summaryCard).padding
            } : null,
            summaryGrid: summaryGrid ? {
              height: Math.round(summaryGrid.getBoundingClientRect().height)
            } : null
          };
        })()`,
        returnByValue: true,
        awaitPromise: true
      });
      console.log(`--- METRICS AT ${w}x${h} (DPI ${dsf}) ---`);
      console.log(JSON.stringify(res.result?.value, null, 2));
    };

    await checkSizes(1920, 1080, 1);
    await checkSizes(1366, 768, 1);
  } catch (e) {
    console.error('Error:', e);
  } finally {
    cp.kill();
    process.exit(0);
  }
}, 1500);
