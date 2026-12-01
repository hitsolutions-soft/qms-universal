const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');

const PORT = 5001;
const PREVIEW_CONFIG_DIR = path.join(__dirname, '..', '.setup-preview');
const PREVIEW_CONFIG_FILE = path.join(PREVIEW_CONFIG_DIR, 'qms-config.json');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function loadPgCredentials() {
  const candidates = [
    path.join(__dirname, '..', 'backend', 'data', 'pg-credentials.json'),
    'C:\\ProgramData\\HospitalQMS\\credentials.json'
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const creds = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (creds && (creds.host || creds.port) && creds.database) return creds;
      }
    } catch (_) {}
  }
  return { host: '127.0.0.1', port: 5433, user: 'postgres', password: '' };
}

function resetPreviewConfigFile() {
  if (!fs.existsSync(PREVIEW_CONFIG_DIR)) fs.mkdirSync(PREVIEW_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(PREVIEW_CONFIG_FILE, JSON.stringify({
    setupCompleted: false,
    deviceRole: 'server',
    serverHost: '127.0.0.1',
    serverPort: PORT,
    serverUrl: `http://127.0.0.1:${PORT}`,
    deviceId: 'preview-setup-wizard',
    hospitalName: '',
    updatedAt: new Date().toISOString()
  }, null, 2), 'utf8');
}

async function resetPreviewDbSetupStatus() {
  const creds = loadPgCredentials();
  const { Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));
  const pool = new Pool({ ...creds, database: 'hospital_qms_preview' });
  try {
    await pool.query("UPDATE system_settings SET is_setup_complete = false, hospital_name = 'Hospital Name'");
  } catch (e) {
    console.warn('DB reset status warning:', e.message);
  } finally {
    await pool.end();
  }
}

app.whenReady().then(async () => {
  resetPreviewConfigFile();
  await resetPreviewDbSetupStatus();

  ipcMain.handle('get-app-config', async () => {
    try {
      if (fs.existsSync(PREVIEW_CONFIG_FILE)) {
        return JSON.parse(fs.readFileSync(PREVIEW_CONFIG_FILE, 'utf8'));
      }
    } catch (_) {}
    return { setupCompleted: false, deviceRole: 'server', serverHost: '127.0.0.1', serverPort: PORT };
  });

  ipcMain.handle('save-app-config', async (event, newConfig) => {
    console.log('[IPC save-app-config RECEIVED]', JSON.stringify(newConfig));
    const merged = { ...newConfig, serverPort: PORT, updatedAt: new Date().toISOString() };
    fs.writeFileSync(PREVIEW_CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
    return { success: true, config: merged };
  });

  ipcMain.handle('get-network-interfaces', async () => {
    return { success: true, hostname: os.hostname(), primaryIp: '10.1.36.56', interfaces: [] };
  });

  ipcMain.handle('test-server-connection', async () => ({ success: true, reachable: true, apiAvailable: true }));

  const win = new BrowserWindow({
    width: 1024,
    height: 682,
    useContentSize: true,
    show: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, '..', 'preload.js')
    }
  });

  win.webContents.on('console-message', (event, level, message) => {
    console.log(`[PAGE LOG lvl=${level}]`, message);
  });

  await win.loadURL(`http://127.0.0.1:${PORT}/#/setup`);
  await sleep(2000);

  const evalInPage = async (fnStr) => win.webContents.executeJavaScript(fnStr);

  // Navigate Step 1 -> 2
  await evalInPage(`document.getElementById('btn-wizard-continue').click()`);
  await sleep(400);

  // Step 2 -> 3
  await evalInPage(`
    const setVal = (input, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal(document.getElementById('input-hospital-name'), 'City General Hospital');
    document.getElementById('btn-wizard-next').click();
  `);
  await sleep(400);

  // Step 3 -> 4
  await evalInPage(`document.getElementById('btn-wizard-next').click()`);
  await sleep(400);

  // Step 4 -> 5
  await evalInPage(`document.getElementById('btn-wizard-next').click()`);
  await sleep(400);

  // Step 5 -> 6
  await evalInPage(`
    const setVal = (input, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal(document.getElementById('input-admin-username'), 'admin');
    setVal(document.getElementById('input-admin-password'), 'AdminPass123!');
    setVal(document.getElementById('input-admin-confirm-password'), 'AdminPass123!');
    document.getElementById('btn-wizard-next').click();
  `);
  await sleep(600);

  console.log('--- AT STEP 6 ---');
  const step6State = await evalInPage(`
    (() => {
      const h2 = document.querySelector('h2')?.innerText;
      const btn = document.getElementById('btn-wizard-complete')?.innerText;
      return { h2, btn };
    })()
  `);
  console.log('Step 6 DOM:', step6State);

  // Install a MutationObserver or track changes in the page
  await evalInPage(`
    window.__wizardStepLog = [];
    setInterval(() => {
      const h1 = document.querySelector('.qms-wizard-app-name')?.innerText;
      const h2 = document.querySelector('h2')?.innerText;
      const meta = document.querySelector('.qms-welcome-meta, .qms-step-meta')?.innerText;
      const completeCard = Boolean(document.querySelector('.qms-complete-summary-card'));
      const activeEl = document.activeElement?.tagName + '.' + document.activeElement?.className;
      window.__wizardStepLog.push({
        time: Date.now(),
        h2,
        meta,
        completeCard,
        activeEl,
        url: window.location.href
      });
    }, 200);
  `);

  console.log('--- CLICKING COMPLETE SETUP ---');
  await evalInPage(`document.getElementById('btn-wizard-complete').click()`);

  for (let i = 0; i < 15; i++) {
    await sleep(500);
    const logs = await evalInPage(`window.__wizardStepLog.slice(-3)`);
    console.log(`[T+${(i + 1) * 500}ms]`, JSON.stringify(logs));
  }

  const finalHtml = await evalInPage(`
    (() => {
      const scroll = document.querySelector('.qms-wizard-content-scroll');
      return scroll ? scroll.innerHTML.substring(0, 300) : 'NO SCROLL AREA';
    })()
  `);
  console.log('Final Scroll HTML preview:', finalHtml);

  resetPreviewConfigFile();
  await resetPreviewDbSetupStatus();
  app.quit();
});
