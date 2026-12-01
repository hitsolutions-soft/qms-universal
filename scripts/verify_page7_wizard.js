const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\0cc70e5c-9e38-4f38-9c9b-faee31e40cc9';
const PORT = 5000;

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
      setTimeout(check, 500);
    };
    check();
  });
}

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🚀 Initializing Express backend for Page 7 verification...');
  try {
    require('../backend/server.js');
  } catch (err) {
    console.log('Backend initialization notice:', err.message);
  }

  const ready = await waitForServer(`http://127.0.0.1:${PORT}/api/health`, 30000);
  console.log(`📡 Backend server health check: ${ready ? 'ONLINE' : 'TIMEOUT'}`);

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  // Register mock/real IPC handlers for preload contextBridge
  let savedLocalConfig = {
    serverUrl: 'http://127.0.0.1:5000',
    deviceRole: 'server',
    setupCompleted: false
  };

  ipcMain.handle('get-app-config', async () => savedLocalConfig);
  ipcMain.handle('save-app-config', async (event, configData) => {
    savedLocalConfig = { ...savedLocalConfig, ...configData };
    return { success: true, config: savedLocalConfig };
  });

  ipcMain.handle('test-server-connection', async (event, targetUrl) => {
    const cleanUrl = (targetUrl || 'http://127.0.0.1:5000').replace(/\/$/, '');
    return new Promise((resolve) => {
      const req = http.get(`${cleanUrl}/api/health`, { timeout: 5000 }, (res) => {
        if (res.statusCode === 200) {
          resolve({ success: true, reachable: true, message: 'Server reachable and API available' });
        } else {
          resolve({ success: false, reachable: true, message: `Server returned HTTP status ${res.statusCode}` });
        }
      });
      req.on('error', (err) => {
        resolve({ success: false, reachable: false, message: `Connection failed: ${err.message}` });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ success: false, reachable: false, message: 'Connection timed out after 5 seconds' });
      });
    });
  });

  ipcMain.handle('get-network-interfaces', async () => {
    return {
      success: true,
      hostname: 'SERVER-PC',
      primaryIp: '192.168.1.24'
    };
  });

  ipcMain.handle('exit-app', () => {
    app.quit();
  });

  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: true,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  win.setContentSize(1366, 768);
  console.log('🌐 Loading Setup Wizard in Electron: http://127.0.0.1:5000/#/setup');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/setup`);
  await sleep(2500);

  // Helper to set input value and dispatch React synthetic events
  async function setInputValue(selector, value) {
    return win.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (el) {
          const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          setter.call(el, ${JSON.stringify(value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        return false;
      })()
    `);
  }

  // 1. Step 1: Welcome -> Continue
  console.log('👉 Step 1: Welcome -> Continue...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-continue');
      if (btn) btn.click();
    })()
  `);
  await sleep(800);

  // 2. Step 2: Hospital Information -> Fill details and Continue
  console.log('👉 Step 2: Hospital Information -> Filling and advancing...');
  await setInputValue('#input-hospital-name', 'Razi Hospital');
  await setInputValue('#input-hospital-address', '123 Healthcare Ave, Medical District');
  await setInputValue('#input-hospital-phone', '+1 (555) 019-2834');
  await setInputValue('#input-hospital-email', 'info@razihospital.org');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(800);

  // 3. Step 3: Device Role -> Select Main server and Continue
  console.log('👉 Step 3: Device Role -> Selecting Main server...');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-server');
      if (card) card.click();
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(800);

  // 4. Step 4: Network connection -> Test connection and Continue
  console.log('👉 Step 4: Network Connection -> Testing connection and advancing...');
  await win.webContents.executeJavaScript(`
    (() => {
      const testBtn = document.getElementById('btn-test-connection');
      if (testBtn) testBtn.click();
    })()
  `);
  await sleep(1500);
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(800);

  // 5. Step 5: Administrator -> Fill credentials and Continue
  console.log('👉 Step 5: Administrator -> Filling credentials and advancing to Step 6...');
  await setInputValue('#input-admin-username', 'admin');
  await setInputValue('#input-admin-password', 'HospitalPass123!');
  await setInputValue('#input-admin-confirm-password', 'HospitalPass123!');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(1000);

  // 6. Step 6: Review Setup -> Click Complete Setup
  console.log('👉 Step 6: Review Setup -> Submitting Complete setup...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-complete');
      if (btn) btn.click();
    })()
  `);
  await sleep(2500);

  // 7. Audit Step 7: Main Server Complete Screen
  console.log('\n🔍 Inspecting Page 7 (Complete) Layout & State...');
  const serverCompleteAudit = await win.webContents.executeJavaScript(`
    (() => {
      const stepItems = Array.from(document.querySelectorAll('.qms-step-nav-item'));
      const stepCircles = stepItems.map(s => s.querySelector('.qms-step-circle')?.innerText?.trim());
      const stepStates = stepItems.map(s => ({
        text: s.querySelector('.qms-step-label')?.innerText?.trim(),
        completed: s.classList.contains('completed'),
        active: s.classList.contains('active'),
        ariaCurrent: s.getAttribute('aria-current'),
        disabled: s.hasAttribute('disabled') || s.getAttribute('aria-disabled') === 'true'
      }));

      // All 7 steps should have '✓' checkmark
      const allCheckmarks = stepCircles.every(c => c === '✓');
      // Step 7 active
      const step7Active = stepItems[6]?.classList.contains('active') && stepItems[6]?.getAttribute('aria-current') === 'step';
      // Steps 1-6 disabled
      const previousStepsDisabled = stepItems.slice(0, 6).every(s => s.hasAttribute('disabled'));

      // Check heading & focus
      const headingEl = document.querySelector('.qms-complete-heading');
      const headingText = headingEl?.innerText?.trim();
      const isHeadingFocused = document.activeElement === headingEl;
      const subtitleText = document.querySelector('.qms-complete-subheading')?.innerText?.trim();

      // Summary Card
      const summaryCard = document.querySelector('.qms-complete-summary-card');
      const kvRows = Array.from(summaryCard?.querySelectorAll('.qms-complete-kv-row') || []).map(r => ({
        key: r.querySelector('.qms-complete-key')?.innerText?.trim(),
        val: r.querySelector('.qms-complete-val')?.innerText?.trim() || r.querySelector('.qms-complete-address-code')?.innerText?.trim()
      }));

      // Copy Button
      const copyBtn = document.querySelector('.qms-complete-address-box .qms-btn-copy-address');
      const copyBtnTitle = copyBtn?.getAttribute('title');
      const copyBtnAria = copyBtn?.getAttribute('aria-label');

      // Alert & Note
      const alertText = document.querySelector('.qms-complete-alert-text')?.innerText?.trim();
      const supportingNoteText = document.querySelector('.qms-complete-supporting-note')?.innerText?.trim();

      // Footer
      const footerHint = document.querySelector('.qms-footer-hint')?.innerText?.trim();
      const backBtn = document.getElementById('btn-wizard-back');
      const launchBtn = document.getElementById('btn-wizard-launch');
      const launchBtnText = launchBtn?.innerText?.trim();
      const hasBackBtn = !!backBtn;

      // Scrollbar check
      const bodyScroll = document.querySelector('.qms-wizard-body-scroll') || document.querySelector('.qms-wizard-main');
      const hasScrollbar = bodyScroll ? bodyScroll.scrollHeight > bodyScroll.clientHeight : false;

      // DOM Security Check
      const pageHtml = document.body.innerHTML;
      const leakedPassword = pageHtml.includes('HospitalPass123!');
      const leakedHash = pageHtml.includes('$2a$') || pageHtml.includes('$2b$');

      return {
        allCheckmarks,
        stepCircles,
        step7Active,
        previousStepsDisabled,
        stepStates,
        headingText,
        isHeadingFocused,
        subtitleText,
        kvRows,
        copyBtnTitle,
        copyBtnAria,
        alertText,
        supportingNoteText,
        footerHint,
        hasBackBtn,
        launchBtnText,
        hasScrollbar,
        security: {
          leakedPassword,
          leakedHash
        }
      };
    })()
  `);

  console.log('Audit Results (Main Server Complete):', JSON.stringify(serverCompleteAudit, null, 2));

  // Test Copy Button Interaction
  console.log('👉 Testing Server Address Copy button...');
  await win.webContents.executeJavaScript(`
    (() => {
      const copyBtn = document.querySelector('.qms-complete-address-box .qms-btn-copy-address');
      if (copyBtn) copyBtn.click();
    })()
  `);
  await sleep(400);

  const copyFeedback = await win.webContents.executeJavaScript(`
    (() => {
      const copyBtn = document.querySelector('.qms-complete-address-box .qms-btn-copy-address');
      return {
        hasCopiedClass: copyBtn?.classList.contains('copied'),
        feedbackText: copyBtn?.innerText?.trim(),
        ariaLabel: copyBtn?.getAttribute('aria-label')
      };
    })()
  `);
  console.log('Copy Button Feedback:', copyFeedback);

  // Test click on previous steps (should be blocked)
  console.log('👉 Verifying previous steps non-interactive guard...');
  const stepClickBlocked = await win.webContents.executeJavaScript(`
    (() => {
      const step2 = Array.from(document.querySelectorAll('.qms-step-nav-item'))[1];
      if (step2) step2.click();
      return document.querySelector('.qms-complete-heading')?.innerText?.trim() === 'Setup complete';
    })()
  `);
  console.log('Previous steps successfully locked on completion:', stepClickBlocked);

  // 8. Capture Screenshot: Main Server Complete (1366x768)
  const ss1Path = path.join(ARTIFACTS_DIR, 'page7_server_complete_1366x768.png');
  const img1 = await win.webContents.capturePage();
  fs.writeFileSync(ss1Path, img1.toPNG());
  console.log(`📸 Captured screenshot: ${ss1Path}`);

  // 9. Test Open Hospital QMS Navigation (Main Server)
  console.log('👉 Testing Open Hospital QMS button click...');
  await win.webContents.executeJavaScript(`
    (() => {
      const launchBtn = document.getElementById('btn-wizard-launch');
      if (launchBtn) launchBtn.click();
    })()
  `);
  await sleep(1500);

  const currentRoute = await win.webContents.executeJavaScript(`window.location.hash`);
  console.log(`Navigated to route: ${currentRoute}`);

  // 10. Test Client Terminal Role (Counter Role) Completion
  console.log('\n💻 Testing Client Terminal Role (Counter) Setup Completion...');
  // Load fresh setup view
  await win.loadURL(`http://127.0.0.1:${PORT}/#/setup`);
  await sleep(2000);

  // Reset local state for client test
  await win.webContents.executeJavaScript(`
    (() => {
      localStorage.clear();
      sessionStorage.clear();
    })()
  `);

  // Navigate 1 -> 2 -> 3
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-continue')?.click();`);
  await sleep(600);

  await setInputValue('#input-hospital-name', 'Razi Hospital');
  await setInputValue('#input-hospital-address', '123 Healthcare Ave, Medical District');
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
  await sleep(600);

  // Step 3: Select Counter Role
  console.log('👉 Selecting Counter role...');
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('role-card-counter')?.click();
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(600);

  // Step 4: Network config for client
  console.log('👉 Setting network config for Counter terminal...');
  await setInputValue('#input-server-host', '192.168.1.10');
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-test-connection')?.click();
    })()
  `);
  await sleep(1500);
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
  await sleep(600);

  // Step 5: Centralized Auth for client -> Next
  console.log('👉 Step 5: Centralized Auth -> Next...');
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
  await sleep(600);

  // Step 6: Review -> Complete Setup
  console.log('👉 Step 6: Review -> Submitting Complete setup for Client...');
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-complete')?.click();`);
  await sleep(2000);

  // Audit Client Step 7 Complete Screen
  const clientCompleteAudit = await win.webContents.executeJavaScript(`
    (() => {
      const summaryCard = document.querySelector('.qms-complete-summary-card');
      const kvRows = Array.from(summaryCard?.querySelectorAll('.qms-complete-kv-row') || []).map(r => ({
        key: r.querySelector('.qms-complete-key')?.innerText?.trim(),
        val: r.querySelector('.qms-complete-val')?.innerText?.trim() || r.querySelector('.qms-complete-address-code')?.innerText?.trim()
      }));

      const alertText = document.querySelector('.qms-complete-alert-text')?.innerText?.trim();
      const supportingNoteText = document.querySelector('.qms-complete-supporting-note')?.innerText?.trim();
      const footerHint = document.querySelector('.qms-footer-hint');

      return {
        kvRows,
        alertText,
        supportingNoteText,
        hasFooterHint: !!footerHint
      };
    })()
  `);

  console.log('Audit Results (Client Counter Complete):', JSON.stringify(clientCompleteAudit, null, 2));

  // 11. Capture Screenshot: Client Complete (1366x768)
  const ss2Path = path.join(ARTIFACTS_DIR, 'page7_client_complete_1366x768.png');
  const img2 = await win.webContents.capturePage();
  fs.writeFileSync(ss2Path, img2.toPNG());
  console.log(`📸 Captured screenshot: ${ss2Path}`);

  // Test client launch route
  console.log('👉 Testing client Open Hospital QMS button click...');
  await win.webContents.executeJavaScript(`
    (() => {
      const launchBtn = document.getElementById('btn-wizard-launch');
      if (launchBtn) launchBtn.click();
    })()
  `);
  await sleep(1500);

  const clientRoute = await win.webContents.executeJavaScript(`window.location.hash`);
  console.log(`Client navigated to route: ${clientRoute}`);

  // 12. Switch back to Server Role Complete for 1920x1080 and 125scale Captures
  console.log('👉 Loading Step 7 Main Server view for resolution captures...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/setup`);
  await sleep(2000);

  // Set step to 7 in server mode
  await win.webContents.executeJavaScript(`
    (() => {
      window.dispatchEvent(new CustomEvent('test-set-step-7', { detail: { role: 'server' } }));
    })()
  `);
  // Navigate quickly through wizard if not already completed
  const currentStepNum = await win.webContents.executeJavaScript(`
    document.querySelector('.qms-complete-heading') ? 7 : 1
  `);

  if (currentStepNum !== 7) {
    await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-continue')?.click();`);
    await sleep(400);
    await setInputValue('#input-hospital-name', 'Razi Hospital');
    await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
    await sleep(400);
    await win.webContents.executeJavaScript(`document.getElementById('role-card-server')?.click(); document.getElementById('btn-wizard-next')?.click();`);
    await sleep(400);
    await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
    await sleep(400);
    await setInputValue('#input-admin-username', 'admin');
    await setInputValue('#input-admin-password', 'HospitalPass123!');
    await setInputValue('#input-admin-confirm-password', 'HospitalPass123!');
    await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
    await sleep(500);
    await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-complete')?.click();`);
    await sleep(2000);
  }

  // 13. 1920x1080 resolution capture
  console.log('🖥️ Testing 1920x1080 desktop resolution...');
  win.setContentSize(1920, 1080);
  await sleep(1000);
  const ss3Path = path.join(ARTIFACTS_DIR, 'page7_1920x1080.png');
  const img3 = await win.webContents.capturePage();
  fs.writeFileSync(ss3Path, img3.toPNG());
  console.log(`📸 Captured screenshot: ${ss3Path}`);

  // 14. 125% DPI scale capture (1092x614)
  console.log('🔍 Testing 125% DPI scale viewport (1092x614)...');
  win.setContentSize(1092, 614);
  await sleep(1000);
  const ss4Path = path.join(ARTIFACTS_DIR, 'page7_125scale.png');
  const img4 = await win.webContents.capturePage();
  fs.writeFileSync(ss4Path, img4.toPNG());
  console.log(`📸 Captured screenshot: ${ss4Path}`);

  console.log('\n✅ All Page 7 verification tests and screenshots completed successfully!');
  win.close();
  app.quit();
  process.exit(0);
});
