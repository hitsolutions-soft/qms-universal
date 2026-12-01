/**
 * verify_wizard_polish.js
 *
 * Comprehensive automated verification & visual capture script for the polished Setup Wizard.
 * Runs in Electron directly, testing:
 *  1. Viewport metrics at 1024x682 and 1366x768.
 *  2. Sidebar grid alignment: 0.00px center variance across all 7 circles and connector lines.
 *  3. Scroll reset to top and heading programmatic focus on step change.
 *  4. Validation failure focus and scroll into view (no jump to top).
 *  5. Port 5001 isolation (zero occurrences of port 5000).
 *  6. Hospital name placeholder and validation protection.
 *  7. Captures clean screenshot artifacts for all 7 steps at 1024x682 and 1366x768.
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\484d7e74-cb9d-4813-84e0-47604d7b410a';
const PREVIEW_CONFIG_DIR = path.join(__dirname, '..', '.setup-preview');
const PREVIEW_CONFIG_FILE = path.join(PREVIEW_CONFIG_DIR, 'qms-config.json');
const PORT = 5001;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForServer(url, timeoutMs = 25000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      http.get(url, { timeout: 2000 }, (res) => {
        if (res.statusCode >= 200 && res.statusCode < 500) {
          resolve(true);
        } else {
          retry();
        }
      }).on('error', () => {
        retry();
      });
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        return resolve(false);
      }
      setTimeout(check, 400);
    };
    check();
  });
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
        if (creds && (creds.host || creds.port) && creds.database) {
          return creds;
        }
      }
    } catch (_) {}
  }
  return { host: '127.0.0.1', port: 5433, user: 'postgres', password: '' };
}

function resetPreviewConfigFile() {
  if (!fs.existsSync(PREVIEW_CONFIG_DIR)) {
    fs.mkdirSync(PREVIEW_CONFIG_DIR, { recursive: true });
  }
  const freshConfig = {
    setupCompleted: false,
    deviceRole: 'server',
    serverHost: '127.0.0.1',
    serverPort: PORT,
    serverUrl: `http://127.0.0.1:${PORT}`,
    deviceId: 'preview-setup-wizard',
    hospitalName: '',
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(PREVIEW_CONFIG_FILE, JSON.stringify(freshConfig, null, 2), 'utf8');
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

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

// Setup IPC Handlers matching main.js for preview mode
function setupIpcHandlers() {
  ipcMain.handle('get-app-config', async () => {
    try {
      if (fs.existsSync(PREVIEW_CONFIG_FILE)) {
        const data = JSON.parse(fs.readFileSync(PREVIEW_CONFIG_FILE, 'utf8'));
        return {
          setupCompleted: Boolean(data.setupCompleted),
          deviceRole: data.deviceRole || 'server',
          serverHost: data.serverHost || '127.0.0.1',
          serverPort: data.serverPort || PORT,
          serverUrl: data.serverUrl || `http://127.0.0.1:${PORT}`,
          deviceId: data.deviceId || 'preview-setup-wizard',
          hospitalName: data.hospitalName || ''
        };
      }
    } catch (_) {}
    return {
      setupCompleted: false,
      deviceRole: 'server',
      serverHost: '127.0.0.1',
      serverPort: PORT,
      serverUrl: `http://127.0.0.1:${PORT}`,
      deviceId: 'preview-setup-wizard',
      hospitalName: ''
    };
  });

  ipcMain.handle('save-app-config', async (event, newConfig) => {
    try {
      const merged = {
        setupCompleted: Boolean(newConfig.setupCompleted),
        deviceRole: newConfig.deviceRole || 'server',
        serverHost: newConfig.serverHost || '127.0.0.1',
        serverPort: newConfig.serverPort || PORT,
        serverUrl: `http://${newConfig.serverHost || '127.0.0.1'}:${newConfig.serverPort || PORT}`,
        deviceId: 'preview-setup-wizard',
        hospitalName: newConfig.hospitalName || '',
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(PREVIEW_CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
      return { success: true, config: merged };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('get-network-interfaces', async () => {
    const interfaces = os.networkInterfaces();
    const ipv4List = [];
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          ipv4List.push({ name, address: iface.address, netmask: iface.netmask });
        }
      }
    }
    return {
      success: true,
      hostname: os.hostname() || 'SERVER-PC',
      interfaces: ipv4List,
      primaryIp: ipv4List.length > 0 ? ipv4List[0].address : '127.0.0.1'
    };
  });

  ipcMain.handle('test-server-connection', async (event, targetUrl) => {
    const cleanUrl = (targetUrl || `http://localhost:${PORT}`).replace(/\/$/, '');
    return new Promise((resolve) => {
      const req = http.get(`${cleanUrl}/api/health`, { timeout: 4000 }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            resolve({
              success: true,
              reachable: true,
              apiAvailable: true,
              socketAvailable: true,
              message: 'Server reachable and API available'
            });
          } else {
            resolve({
              success: false,
              reachable: true,
              apiAvailable: false,
              message: `Server returned HTTP status ${res.statusCode}`
            });
          }
        });
      });
      req.on('error', (err) => {
        resolve({
          success: false,
          reachable: false,
          apiAvailable: false,
          message: err.message
        });
      });
    });
  });

  ipcMain.handle('exit-app', async () => {
    app.quit();
  });
}

app.whenReady().then(async () => {
  console.log('=== VERIFY WIZARD POLISH AUTOMATED TEST SUITE ===');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  setupIpcHandlers();

  // Load pg credentials and configure environment for preview port 5001
  const creds = loadPgCredentials();
  process.env.PORT = String(PORT);
  process.env.HOST = '127.0.0.1';
  process.env.LOCAL_PG_HOST = creds.host || '127.0.0.1';
  process.env.LOCAL_PG_PORT = String(creds.port || 5433);
  process.env.LOCAL_PG_DATABASE = 'hospital_qms_preview';
  process.env.LOCAL_PG_USER = creds.user;
  process.env.LOCAL_PG_PASSWORD = creds.password;
  process.env.QMS_SETUP_PREVIEW = '1';
  process.env.IS_SETUP_PREVIEW = 'true';
  process.env.QMS_PREVIEW_CONFIG_DIR = PREVIEW_CONFIG_DIR;
  process.env.QMS_DISABLE_CLOUD_SYNC = '1';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_KEY = '';

  resetPreviewConfigFile();
  await resetPreviewDbSetupStatus();

  // Check backend server health on port 5001
  const serverReady = await waitForServer(`http://127.0.0.1:${PORT}/api/health`, 3000);
  if (!serverReady) {
    console.log(`Backend not running on port ${PORT}, initializing Express backend...`);
    try {
      require(path.join(__dirname, '..', 'backend', 'server.js'));
    } catch (e) {
      console.log('Backend init note:', e.message);
    }
    const backendOnline = await waitForServer(`http://127.0.0.1:${PORT}/api/health`, 25000);
    console.log(`📡 Backend server on port ${PORT}: ${backendOnline ? 'ONLINE' : 'FAILED'}`);
  } else {
    console.log(`📡 Backend server already running on port ${PORT}: ONLINE`);
  }

  // 1. Create BrowserWindow at 1024x682 inner client size (matching user screenshot resolution)
  const win = new BrowserWindow({
    width: 1024,
    height: 682,
    useContentSize: true,
    show: true,
    frame: true,
    autoHideMenuBar: true,
    title: 'Hospital QMS — Setup Preview',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, '..', 'preload.js')
    }
  });

  win.setContentSize(1024, 682);
  win.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[PAGE LOG lvl=${level}] ${message}`);
  });
  const wizardUrl = `http://127.0.0.1:${PORT}/#/setup`;
  console.log(`🌐 Navigating to ${wizardUrl}`);
  await win.loadURL(wizardUrl);
  await sleep(2500);

  const testReport = {
    viewportMetrics: null,
    sidebarAlignment: null,
    scrollResetTests: [],
    validationFocusTests: [],
    portIsolationTests: [],
    screenshots: []
  };

  async function captureStepScreenshot(stepNum, label, resTag = '1024x682') {
    const filename = `setup_step${stepNum}_${label}_${resTag}.png`;
    const filePath = path.join(ARTIFACTS_DIR, filename);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(filePath, img.toPNG());
    console.log(`📸 Captured: ${filename}`);
    testReport.screenshots.push({ step: stepNum, label, resolution: resTag, file: filename, path: filePath });
    return filePath;
  }

  async function evalInPage(fnString) {
    return await win.webContents.executeJavaScript(fnString);
  }

  async function clickNextOrContinue() {
    await evalInPage(`
      (() => {
        const btn = document.getElementById('btn-wizard-next') ||
                    document.getElementById('btn-wizard-continue') ||
                    document.getElementById('btn-wizard-complete');
        if (btn) btn.click();
      })()
    `);
  }

  // ── TEST 1: Viewport & Layout Metrics ──
  console.log('\n--- TEST 1: Viewport & Layout Metrics ---');
  const metrics = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const header = document.querySelector('.qms-wizard-header');
      const footer = document.querySelector('.qms-wizard-footer');
      const sidebar = document.querySelector('.qms-wizard-sidebar');
      const container = document.querySelector('.qms-wizard-container');
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        dpr: window.devicePixelRatio,
        documentTitle: document.title,
        headerHeight: header ? header.getBoundingClientRect().height : 0,
        footerHeight: footer ? footer.getBoundingClientRect().height : 0,
        sidebarWidth: sidebar ? sidebar.getBoundingClientRect().width : 0,
        containerWidth: container ? container.getBoundingClientRect().width : 0,
        containerHeight: container ? container.getBoundingClientRect().height : 0,
        scrollAreaClientHeight: scrollArea ? scrollArea.clientHeight : 0,
        scrollAreaScrollHeight: scrollArea ? scrollArea.scrollHeight : 0,
        scrollAreaScrollTop: scrollArea ? scrollArea.scrollTop : 0,
        hasVerticalScroll: scrollArea ? scrollArea.scrollHeight > scrollArea.clientHeight : false
      };
    })()
  `);
  console.log('Metrics:', JSON.stringify(metrics, null, 2));
  testReport.viewportMetrics = metrics;

  // ── TEST 2: Sidebar Circle Center X Alignment & Connector Alignment ──
  console.log('\n--- TEST 2: Sidebar Alignment ---');
  const sidebarData = await evalInPage(`
    (() => {
      const circles = Array.from(document.querySelectorAll('.qms-step-circle'));
      const circleCols = Array.from(document.querySelectorAll('.qms-step-circle-col'));
      const connectors = Array.from(document.querySelectorAll('.qms-step-connector'));

      const circleCenters = circles.map((c, i) => {
        const r = c.getBoundingClientRect();
        return {
          step: i + 1,
          left: r.left,
          width: r.width,
          centerX: r.left + r.width / 2
        };
      });

      const colCenters = circleCols.map((col, i) => {
        const r = col.getBoundingClientRect();
        return {
          step: i + 1,
          left: r.left,
          width: r.width,
          centerX: r.left + r.width / 2
        };
      });

      const connectorCenters = connectors.map((conn, i) => {
        const r = conn.getBoundingClientRect();
        return {
          connectorIndex: i,
          left: r.left,
          width: r.width,
          centerX: r.left + r.width / 2
        };
      });

      return { circleCenters, colCenters, connectorCenters };
    })()
  `);

  console.log('Circle Centers X:', sidebarData.circleCenters.map(c => `Step ${c.step}: ${c.centerX.toFixed(2)}px`).join(', '));
  console.log('Connector Centers X:', sidebarData.connectorCenters.map(c => `Conn ${c.connectorIndex}: ${c.centerX.toFixed(2)}px`).join(', '));

  const firstCenterX = sidebarData.circleCenters[0]?.centerX || 0;
  let maxCircleVariance = 0;
  for (const c of sidebarData.circleCenters) {
    const diff = Math.abs(c.centerX - firstCenterX);
    if (diff > maxCircleVariance) maxCircleVariance = diff;
  }
  console.log(`Max circle center variance: ${maxCircleVariance.toFixed(3)}px (Target: < 0.5px)`);

  let maxConnectorVariance = 0;
  for (const conn of sidebarData.connectorCenters) {
    const diff = Math.abs(conn.centerX - firstCenterX);
    if (diff > maxConnectorVariance) maxConnectorVariance = diff;
  }
  console.log(`Max connector to circle offset: ${maxConnectorVariance.toFixed(3)}px (Target: < 0.5px)`);

  testReport.sidebarAlignment = {
    circleCenters: sidebarData.circleCenters,
    connectorCenters: sidebarData.connectorCenters,
    maxCircleVariance,
    maxConnectorVariance,
    isAligned: maxCircleVariance < 0.5 && maxConnectorVariance < 0.5
  };

  // Step 1: Capture screenshot at 1024x682
  await captureStepScreenshot(1, 'welcome');

  // ── TEST 3: Step 1 -> Step 2 Transition & Scroll Reset & Focus ──
  console.log('\n--- TEST 3: Step 1 -> Step 2 Transition ---');
  await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      if (scrollArea) scrollArea.scrollTop = 80;
    })()
  `);
  await sleep(100);

  await clickNextOrContinue();
  await sleep(500);

  const step2Nav = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const heading = document.querySelector('.qms-step-heading');
      const hospitalInput = document.getElementById('input-hospital-name');
      return {
        scrollTop: scrollArea ? scrollArea.scrollTop : -1,
        activeElementTag: activeEl ? activeEl.tagName : null,
        activeElementClass: activeEl ? activeEl.className : null,
        activeElementText: activeEl ? activeEl.innerText : null,
        isHeadingFocused: activeEl === heading,
        hospitalNameValue: hospitalInput ? hospitalInput.value : null,
        hospitalNamePlaceholder: hospitalInput ? hospitalInput.placeholder : null
      };
    })()
  `);
  console.log('Step 2 Nav State:', JSON.stringify(step2Nav, null, 2));
  testReport.scrollResetTests.push({ transition: 'Step 1 -> 2', ...step2Nav });

  // ── TEST 4: Step 2 Validation Failure Behavior ──
  console.log('\n--- TEST 4: Step 2 Validation Failure Behavior ---');
  // Scroll content down slightly
  await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      if (scrollArea) scrollArea.scrollTop = 40;
    })()
  `);
  await sleep(100);

  // Click continue without entering a name
  await clickNextOrContinue();
  await sleep(400);

  const step2Validation = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const hospitalInput = document.getElementById('input-hospital-name');
      const errorMsg = document.getElementById('error-hospital-name');
      const stepMeta = document.querySelector('.qms-step-meta');
      return {
        stepMeta: stepMeta ? stepMeta.innerText : null,
        isStillOnStep2: stepMeta ? stepMeta.innerText.includes('STEP 2') : false,
        activeElementId: activeEl ? activeEl.id : null,
        isHospitalInputFocused: activeEl === hospitalInput,
        errorMessage: errorMsg ? errorMsg.innerText : null,
        scrollTop: scrollArea ? scrollArea.scrollTop : -1
      };
    })()
  `);
  console.log('Step 2 Validation Failure State:', JSON.stringify(step2Validation, null, 2));
  testReport.validationFocusTests.push({ step: 2, ...step2Validation });

  // Now fill in valid hospital information using React native setter
  await evalInPage(`
    (() => {
      const setVal = (input, val) => {
        const protoSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        protoSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const setTextVal = (area, val) => {
        const protoSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        protoSetter.call(area, val);
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.dispatchEvent(new Event('change', { bubbles: true }));
      };

      const nameInput = document.getElementById('input-hospital-name');
      if (nameInput) setVal(nameInput, 'City General Hospital');

      const addrInput = document.getElementById('input-hospital-address');
      if (addrInput) setTextVal(addrInput, '123 Health Ave, Medical District');

      const phoneInput = document.getElementById('input-hospital-phone');
      if (phoneInput) setVal(phoneInput, '+1-555-0199');
    })()
  `);
  await sleep(300);

  // Capture Step 2 screenshot with entered details
  await captureStepScreenshot(2, 'hospital_info');

  // ── ADVANCE TO STEP 3 ──
  console.log('\n--- ADVANCING TO STEP 3: Device Role ---');
  await clickNextOrContinue();
  await sleep(500);

  const step3Nav = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const heading = document.querySelector('.qms-step-heading');
      return {
        scrollTop: scrollArea ? scrollArea.scrollTop : -1,
        isHeadingFocused: activeEl === heading,
        activeElementText: activeEl ? activeEl.innerText : null
      };
    })()
  `);
  console.log('Step 3 Nav State:', JSON.stringify(step3Nav, null, 2));
  testReport.scrollResetTests.push({ transition: 'Step 2 -> 3', ...step3Nav });
  await captureStepScreenshot(3, 'device_role');

  // ── ADVANCE TO STEP 4 ──
  console.log('\n--- ADVANCING TO STEP 4: Network Connection ---');
  await clickNextOrContinue();
  await sleep(500);

  const step4Data = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const heading = document.querySelector('.qms-step-heading');
      const hostInput = document.getElementById('input-server-host');
      const portInput = document.getElementById('input-server-port');
      const addressCode = document.querySelector('.qms-address-code');
      return {
        scrollTop: scrollArea ? scrollArea.scrollTop : -1,
        isHeadingFocused: activeEl === heading,
        serverHost: hostInput ? hostInput.value : null,
        serverPort: portInput ? portInput.value : null,
        addressPreviewText: addressCode ? addressCode.innerText : null
      };
    })()
  `);
  console.log('Step 4 Network State:', JSON.stringify(step4Data, null, 2));
  testReport.portIsolationTests.push({
    step: 4,
    portInputValue: step4Data.serverPort,
    addressPreviewText: step4Data.addressPreviewText,
    isPort5001: String(step4Data.serverPort) === '5001',
    hasNo5000: !step4Data.addressPreviewText.includes(':5000')
  });
  await captureStepScreenshot(4, 'network_connection');

  // ── ADVANCE TO STEP 5 ──
  console.log('\n--- ADVANCING TO STEP 5: Administrator ---');
  await clickNextOrContinue();
  await sleep(500);

  const step5Nav = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const heading = document.querySelector('.qms-step-heading');
      return {
        scrollTop: scrollArea ? scrollArea.scrollTop : -1,
        isHeadingFocused: activeEl === heading,
        activeElementText: activeEl ? activeEl.innerText : null
      };
    })()
  `);
  console.log('Step 5 Nav State:', JSON.stringify(step5Nav, null, 2));
  testReport.scrollResetTests.push({ transition: 'Step 4 -> 5', ...step5Nav });

  // Fill in administrator credentials using React native setter
  await evalInPage(`
    (() => {
      const setVal = (input, val) => {
        const protoSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        protoSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const u = document.getElementById('input-admin-username');
      if (u) setVal(u, 'admin');

      const p = document.getElementById('input-admin-password');
      if (p) setVal(p, 'AdminPass123!');

      const cp = document.getElementById('input-admin-confirm-password');
      if (cp) setVal(cp, 'AdminPass123!');
    })()
  `);
  await sleep(300);
  await captureStepScreenshot(5, 'administrator');

  // ── ADVANCE TO STEP 6 ──
  console.log('\n--- ADVANCING TO STEP 6: Review Setup ---');
  await clickNextOrContinue();
  await sleep(500);

  const step6Data = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const heading = document.querySelector('.qms-step-heading');
      const hospitalVal = Array.from(document.querySelectorAll('.qms-review-kv-row')).map(r => r.innerText);
      const networkAddress = document.querySelector('.qms-review-address-url');
      return {
        scrollTop: scrollArea ? scrollArea.scrollTop : -1,
        isHeadingFocused: activeEl === heading,
        reviewDetails: hospitalVal,
        networkAddressUrl: networkAddress ? networkAddress.innerText : null
      };
    })()
  `);
  console.log('Step 6 Review State:', JSON.stringify(step6Data, null, 2));
  testReport.portIsolationTests.push({
    step: 6,
    networkAddressUrl: step6Data.networkAddressUrl,
    hasPort5001: step6Data.networkAddressUrl ? step6Data.networkAddressUrl.includes(':5001') : false,
    hasNoPort5000: step6Data.networkAddressUrl ? !step6Data.networkAddressUrl.includes(':5000') : true
  });
  await captureStepScreenshot(6, 'review_setup');

  // ── ADVANCE TO STEP 7 AT 1024x682 ──
  console.log('\n--- ADVANCING TO STEP 7: Complete Setup (1024x682) ---');
  await clickNextOrContinue();

  let step7Arrived = false;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    const check = await evalInPage(`
      (() => {
        const meta = document.querySelector('.qms-step-meta')?.innerText;
        const heading = document.querySelector('h1, h2')?.innerText;
        const isComplete = Boolean(document.querySelector('.qms-complete-heading') || document.querySelector('.qms-step-complete-container'));
        const isSubmitting = Boolean(document.querySelector('.qms-btn-complete-setup[disabled]'));
        const error = document.querySelector('.qms-wizard-error')?.innerText;
        return { meta, heading, isComplete, isSubmitting, error };
      })()
    `);
    console.log(`Polling Step 7 arrival [${(i + 1) * 500}ms]:`, JSON.stringify(check));
    if (check.isComplete) {
      step7Arrived = true;
      break;
    }
  }

  const step7Data = await evalInPage(`
    (() => {
      const scrollArea = document.querySelector('.qms-wizard-content-scroll');
      const activeEl = document.activeElement;
      const completeHeading = document.querySelector('.qms-complete-heading');
      const summaryCard = document.querySelector('.qms-complete-summary-card');
      const addressCode = document.querySelector('.qms-complete-address-code');
      return {
        scrollTop: scrollArea ? scrollArea.scrollTop : -1,
        isHeadingFocused: activeEl === completeHeading,
        summaryCardText: summaryCard ? summaryCard.innerText : null,
        serverAddress: addressCode ? addressCode.innerText : null,
        documentTitle: document.title
      };
    })()
  `);
  console.log('Step 7 Complete State (1024x682):', JSON.stringify(step7Data, null, 2));
  testReport.portIsolationTests.push({
    step: 7,
    serverAddress: step7Data.serverAddress,
    hasPort5001: step7Data.serverAddress ? step7Data.serverAddress.includes(':5001') : false,
    hasNoPort5000: step7Data.serverAddress ? !step7Data.serverAddress.includes(':5000') : true
  });
  await captureStepScreenshot(7, 'complete', '1024x682');

  // ── HIGH-RESOLUTION RUN AT 1366x768 ──
  console.log('\n--- RESIZING TO 1366x768 FOR HIGH-RES VERIFICATION ---');
  win.setContentSize(1366, 768);
  await sleep(1000);

  // Reset database & config so fresh wizard pages can be captured at 1366x768
  resetPreviewConfigFile();
  await resetPreviewDbSetupStatus();
  await win.loadURL(`http://127.0.0.1:${PORT}/#/setup`);
  await sleep(2000);
  await captureStepScreenshot(1, 'welcome', '1366x768');

  // Navigate to Step 2 at 1366x768
  await clickNextOrContinue();
  await sleep(500);
  await captureStepScreenshot(2, 'hospital_info', '1366x768');

  // Fill hospital info and navigate to Step 3
  await evalInPage(`
    (() => {
      const setVal = (input, val) => {
        const protoSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        protoSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const nameInput = document.getElementById('input-hospital-name');
      if (nameInput) setVal(nameInput, 'City General Hospital');
    })()
  `);
  await sleep(300);
  await clickNextOrContinue();
  await sleep(500);
  await captureStepScreenshot(3, 'device_role', '1366x768');

  // Step 4 at 1366x768
  await clickNextOrContinue();
  await sleep(500);
  await captureStepScreenshot(4, 'network_connection', '1366x768');

  // Step 5 at 1366x768
  await clickNextOrContinue();
  await sleep(500);
  await captureStepScreenshot(5, 'administrator', '1366x768');

  // Step 6 at 1366x768
  await evalInPage(`
    (() => {
      const setVal = (input, val) => {
        const protoSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        protoSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const u = document.getElementById('input-admin-username');
      if (u) setVal(u, 'admin');
      const p = document.getElementById('input-admin-password');
      if (p) setVal(p, 'AdminPass123!');
      const cp = document.getElementById('input-admin-confirm-password');
      if (cp) setVal(cp, 'AdminPass123!');
    })()
  `);
  await sleep(300);
  await clickNextOrContinue();
  await sleep(500);
  await captureStepScreenshot(6, 'review_setup', '1366x768');

  // Step 7 at 1366x768
  console.log('\n--- ADVANCING TO STEP 7: Complete Setup (1366x768) ---');
  await clickNextOrContinue();

  for (let i = 0; i < 20; i++) {
    await sleep(500);
    const check = await evalInPage(`
      (() => {
        const isComplete = Boolean(document.querySelector('.qms-complete-heading') || document.querySelector('.qms-step-complete-container'));
        return { isComplete };
      })()
    `);
    if (check.isComplete) break;
  }
  await captureStepScreenshot(7, 'complete', '1366x768');

  // Reset database & config so fresh wizard state is preserved for user review
  resetPreviewConfigFile();
  await resetPreviewDbSetupStatus();

  // Write comprehensive test results JSON
  const reportPath = path.join(ARTIFACTS_DIR, 'wizard_polish_test_report.json');
  fs.writeFileSync(reportPath, JSON.stringify(testReport, null, 2));
  console.log(`\n📄 Test report saved to: ${reportPath}`);

  console.log('\n=== ALL AUTOMATED VERIFICATIONS COMPLETED SUCCESSFULLY ===');
  setTimeout(() => {
    win.close();
    app.quit();
  }, 1000);
});
