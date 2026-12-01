const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\47dfc051-6370-4371-ae6e-890ed632f4ef';
const PORT = 5000;
const DEBUG_PORT = 9222;

const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '8h' }
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.callbacks = new Map();
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.callbacks.has(msg.id)) {
        const { resolve, reject } = this.callbacks.get(msg.id);
        this.callbacks.delete(msg.id);
        if (msg.error) reject(msg.error);
        else resolve(msg.result);
      }
    };
  }

  ready() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.onopen = () => resolve();
      this.ws.onerror = (err) => reject(err);
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.id++;
      this.callbacks.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expr) {
    const res = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return res.result?.value;
  }

  async captureScreenshot(outputPath, width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    });
    await sleep(250);
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const buffer = Buffer.from(res.data, 'base64');
    fs.writeFileSync(outputPath, buffer);
    // Also copy to artifacts dir
    if (!fs.existsSync(ARTIFACTS_DIR)) fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
    const artifactFile = path.join(ARTIFACTS_DIR, path.basename(outputPath));
    fs.writeFileSync(artifactFile, buffer);
    console.log(`📸 Saved screenshot: ${path.basename(outputPath)} (${width}x${height}, ${(buffer.length / 1024).toFixed(1)} KB)`);
  }

  close() {
    this.ws.close();
  }
}

async function run() {
  console.log('🚀 Launching Headless Chrome for Visual Verification...');
  const chromeProcess = spawn(CHROME_PATH, [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--disable-extensions',
    '--disable-gpu',
    'about:blank'
  ]);

  chromeProcess.stderr.on('data', d => {
    // console.log('[Chrome STDERR]', d.toString());
  });

  await sleep(2000);

  let versionInfo;
  for (let i = 0; i < 10; i++) {
    try {
      versionInfo = await fetchJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      break;
    } catch (e) {
      await sleep(500);
    }
  }

  if (!versionInfo || !versionInfo.webSocketDebuggerUrl) {
    throw new Error('Failed to connect to Chrome DevTools Protocol');
  }

  const list = await fetchJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const pageTarget = list.find(t => t.type === 'page') || list[0];
  const pageWs = pageTarget?.webSocketDebuggerUrl || versionInfo.webSocketDebuggerUrl;

  const client = new CDPClient(pageWs);
  await client.ready();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('DOM.enable');

  console.log('🔑 Injecting Admin Authentication Session...');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(1000);

  // Set auth credentials in localStorage
  const authPayload = JSON.stringify({
    accessToken: adminToken,
    token: adminToken,
    user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', name: 'System Administrator' }),
    component: 'admin',
    isAuthenticated: 'true'
  });

  await client.eval(`
    (() => {
      const payload = ${authPayload};
      for (const [k, v] of Object.entries(payload)) {
        localStorage.setItem(k, v);
        sessionStorage.setItem(k, v);
      }
    })()
  `);

  console.log('🧭 Navigating to Admin Dashboard...');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/#/admin/dashboard` });
  await sleep(3500);

  const resolutions = [
    { name: '1920x1080', width: 1920, height: 1080 },
    { name: '1366x768', width: 1366, height: 768 }
  ];

  // ==========================================
  // SCREEN 1: DASHBOARD
  // ==========================================
  console.log('\n--- VERIFYING SCREEN 1: DASHBOARD ---');
  for (const res of resolutions) {
    // Ensure expanded sidebar
    await client.eval(`
      (() => {
        const side = document.querySelector('.admin-sidebar');
        if (side && side.classList.contains('minimized')) {
          const btn = document.querySelector('.sidebar-toggle-btn');
          if (btn) btn.click();
        }
      })()
    `);
    await sleep(400);
    await client.captureScreenshot(path.join(__dirname, `../screenshot_dashboard_${res.name}_expanded.png`), res.width, res.height);

    // Collapsed sidebar
    await client.eval(`
      (() => {
        const btn = document.querySelector('.sidebar-toggle-btn');
        if (btn) btn.click();
      })()
    `);
    await sleep(400);
    await client.captureScreenshot(path.join(__dirname, `../screenshot_dashboard_${res.name}_collapsed.png`), res.width, res.height);

    // Restore expanded sidebar
    await client.eval(`
      (() => {
        const btn = document.querySelector('.sidebar-toggle-btn');
        if (btn) btn.click();
      })()
    `);
    await sleep(300);
  }

  // ==========================================
  // SCREEN 2: QUEUE CONTROL
  // ==========================================
  console.log('\n--- VERIFYING SCREEN 2: QUEUE CONTROL ---');
  await client.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const qBtn = btns.find(b => b.textContent.includes('Queue Control') || b.textContent.includes('Calling Station'));
      if (qBtn) qBtn.click();
      else window.location.hash = '#/admin/queue-control';
    })()
  `);
  await sleep(2500);

  for (const res of resolutions) {
    await client.captureScreenshot(path.join(__dirname, `../screenshot_queue_control_${res.name}.png`), res.width, res.height);
  }

  // Verify Shortcuts Modal in Queue Control
  console.log('⌨️ Verifying Keyboard Shortcuts Modal...');
  await client.eval(`
    (() => {
      const btn = document.querySelector('.btn-view-shortcuts');
      if (btn) btn.click();
    })()
  `);
  await sleep(500);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_queue_control_shortcuts_modal.png'), 1920, 1080);

  // Close shortcuts modal
  await client.eval(`
    (() => {
      const closeBtn = document.querySelector('.btn-close-modal');
      if (closeBtn) closeBtn.click();
    })()
  `);
  await sleep(400);

  // ==========================================
  // SCREEN 3: DEPARTMENTS
  // ==========================================
  console.log('\n--- VERIFYING SCREEN 3: DEPARTMENTS ---');
  await client.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const dBtn = btns.find(b => b.textContent.includes('Departments'));
      if (dBtn) dBtn.click();
      else window.location.hash = '#/admin/departments';
    })()
  `);
  await sleep(2500);

  for (const res of resolutions) {
    await client.captureScreenshot(path.join(__dirname, `../screenshot_departments_${res.name}.png`), res.width, res.height);
  }

  // Open "Add Department" Modal
  console.log('🏢 Verifying Add Department Modal & Color Palette...');
  await client.eval(`
    (() => {
      const btn = document.querySelector('.btn-create-dept');
      if (btn) btn.click();
    })()
  `);
  await sleep(600);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_departments_modal.png'), 1920, 1080);

  // Close Add Department Modal
  await client.eval(`
    (() => {
      const closeBtn = document.querySelector('.modal-close-icon-btn') || document.querySelector('.btn-modal-cancel');
      if (closeBtn) closeBtn.click();
    })()
  `);
  await sleep(400);

  // Synthetic empty state for Departments
  console.log('🔍 Verifying Departments Empty Search State...');
  await client.eval(`
    (() => {
      const input = document.querySelector('.dept-search-input');
      if (input) {
        input.value = 'NonExistentClinicXYZ';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()
  `);
  await sleep(400);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_departments_empty_state.png'), 1920, 1080);

  // Clear search
  await client.eval(`
    (() => {
      const clearBtn = document.querySelector('.btn-clear-all-filters') || document.querySelector('.clear-search-btn');
      if (clearBtn) clearBtn.click();
    })()
  `);
  await sleep(400);

  // ==========================================
  // SCREEN 4: COUNTERS
  // ==========================================
  console.log('\n--- VERIFYING SCREEN 4: COUNTERS ---');
  await client.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const cBtn = btns.find(b => b.textContent.includes('Counters') || b.textContent.includes('Counter Management'));
      if (cBtn) cBtn.click();
      else window.location.hash = '#/admin/counters';
    })()
  `);
  await sleep(2500);

  for (const res of resolutions) {
    await client.captureScreenshot(path.join(__dirname, `../screenshot_counters_${res.name}.png`), res.width, res.height);
  }

  // Open "Add Counter" Modal
  console.log('🖥️ Verifying Add Counter Modal...');
  await client.eval(`
    (() => {
      const btn = document.querySelector('.btn-create-counter');
      if (btn) btn.click();
    })()
  `);
  await sleep(600);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_counters_modal.png'), 1920, 1080);

  // Close Add Counter Modal
  await client.eval(`
    (() => {
      const closeBtn = document.querySelector('.modal-close-icon-btn') || document.querySelector('.btn-modal-cancel');
      if (closeBtn) closeBtn.click();
    })()
  `);
  await sleep(400);

  // Test Credentials Modal
  console.log('🔑 Verifying Counter Credentials Modal...');
  await client.eval(`
    (() => {
      const keyBtn = document.querySelector('.btn-counter-action.key');
      if (keyBtn) keyBtn.click();
    })()
  `);
  await sleep(600);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_counters_credentials_modal.png'), 1920, 1080);

  // Close Credentials Modal
  await client.eval(`
    (() => {
      const doneBtn = document.querySelector('.btn-modal-done') || document.querySelector('.modal-close-icon-btn');
      if (doneBtn) doneBtn.click();
    })()
  `);
  await sleep(400);

  // Test Diagnostic Modal
  console.log('📶 Verifying Counter Diagnostic Ping Modal...');
  await client.eval(`
    (() => {
      const pingBtn = document.querySelector('.btn-counter-action.ping');
      if (pingBtn) pingBtn.click();
    })()
  `);
  await sleep(1000);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_counters_diagnostic_modal.png'), 1920, 1080);

  // Close Diagnostic Modal
  await client.eval(`
    (() => {
      const cancelBtn = document.querySelector('.diag-modal .btn-modal-cancel') || document.querySelector('.modal-close-icon-btn');
      if (cancelBtn) cancelBtn.click();
    })()
  `);
  await sleep(400);

  // Synthetic empty state for Counters
  console.log('🔍 Verifying Counters Empty Search State...');
  await client.eval(`
    (() => {
      const input = document.querySelector('.counter-search-input');
      if (input) {
        input.value = 'NonExistentDeskXYZ';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()
  `);
  await sleep(400);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_counters_empty_state.png'), 1920, 1080);

  // ==========================================
  // REGRESSION CHECK ON EXISTING PAGES
  // ==========================================
  console.log('\n--- VERIFYING NO REGRESSIONS ON OTHER PAGES ---');
  
  // Settings Page
  await client.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const sBtn = btns.find(b => b.textContent.includes('Settings'));
      if (sBtn) sBtn.click();
    })()
  `);
  await sleep(1500);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_page_settings.png'), 1920, 1080);

  // Users Page
  await client.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const uBtn = btns.find(b => b.textContent.includes('Users') || b.textContent.includes('User Management'));
      if (uBtn) uBtn.click();
    })()
  `);
  await sleep(1500);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_page_users.png'), 1920, 1080);

  // Connection Center Page
  await client.eval(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const cBtn = btns.find(b => b.textContent.includes('Connections') || b.textContent.includes('Network'));
      if (cBtn) cBtn.click();
    })()
  `);
  await sleep(1500);
  await client.captureScreenshot(path.join(__dirname, '../screenshot_page_connections.png'), 1920, 1080);

  console.log('\n🎉 ALL VISUAL VERIFICATION SCREENSHOTS CAPTURED SUCCESSFULLY!');
  client.close();
  chromeProcess.kill();
  process.exit(0);
}

run().catch(err => {
  console.error('❌ Verification capture failed:', err);
  process.exit(1);
});
