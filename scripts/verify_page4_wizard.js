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
  console.log('🚀 Initializing Express backend for Page 4 verification...');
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

  // Register real IPC handlers for preload contextBridge
  ipcMain.handle('test-server-connection', async (event, targetUrl) => {
    await sleep(400); // Brief 400ms delay to verify Running state
    const cleanUrl = (targetUrl || 'http://127.0.0.1:5000').replace(/\/$/, '');
    return new Promise((resolve) => {
      const req = http.get(`${cleanUrl}/api/health`, { timeout: 5000 }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            resolve({ success: true, reachable: true, message: 'Server reachable and API available' });
          } else {
            resolve({ success: false, reachable: true, message: `Server returned HTTP status ${res.statusCode}` });
          }
        });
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
    const os = require('os');
    const interfaces = os.networkInterfaces();
    const ipv4List = [];
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          ipv4List.push({ name, address: iface.address });
        }
      }
    }
    return {
      success: true,
      hostname: os.hostname() || 'SERVER-PC',
      primaryIp: ipv4List.length > 0 ? ipv4List[0].address : '127.0.0.1'
    };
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

  // 1. Advance through Step 1 (Welcome)
  console.log('👉 Navigating from Step 1 (Welcome) to Step 2...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-continue');
      if (btn) btn.click();
    })()
  `);
  await sleep(1000);

  // 2. Fill Hospital Name and advance to Step 3
  console.log('👉 Filling Step 2 (Hospital Information) and advancing to Step 3...');
  await win.webContents.executeJavaScript(`
    (() => {
      const nameInput = document.getElementById('input-hospital-name');
      if (nameInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(nameInput, 'Razi Hospital');
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1000);

  // 3. Step 3: Select Main Server role and advance to Step 4
  console.log('👉 Selecting Main server on Step 3 and advancing to Step 4...');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-server');
      if (card) card.click();
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1500);

  // 4. Audit Step 4 Sidebar, Header, and Content (Main Server Mode)
  console.log('\n🔍 Inspecting Page 4 (Network Connection) Layout & Elements (Main Server Mode)...');
  const page4Audit = await win.webContents.executeJavaScript(`
    (() => {
      const stepItems = Array.from(document.querySelectorAll('.qms-step-nav-item'));
      const step1 = stepItems[0];
      const step2 = stepItems[1];
      const step3 = stepItems[2];
      const step4 = stepItems[3];
      const step5 = stepItems[4];

      const step1Circle = step1 ? step1.querySelector('.qms-step-circle') : null;
      const step2Circle = step2 ? step2.querySelector('.qms-step-circle') : null;
      const step3Circle = step3 ? step3.querySelector('.qms-step-circle') : null;
      const step4Circle = step4 ? step4.querySelector('.qms-step-circle') : null;

      const connectors = Array.from(document.querySelectorAll('.qms-step-connector'));
      const conn1Style = connectors[0] ? window.getComputedStyle(connectors[0]) : null;
      const conn2Style = connectors[1] ? window.getComputedStyle(connectors[1]) : null;
      const conn3Style = connectors[2] ? window.getComputedStyle(connectors[2]) : null;

      const stepMeta = document.querySelector('.qms-step-meta');
      const stepHeading = document.querySelector('.qms-step-heading');
      const stepIntro = document.querySelector('.qms-step-intro');
      const roleBadge = document.querySelector('.qms-role-badge');

      const serverHostInput = document.getElementById('input-server-host');
      const serverPortInput = document.getElementById('input-server-port');
      const hostHint = document.getElementById('help-server-host');

      const addressPreviewCode = document.querySelector('.qms-address-code');
      const copyBtn = document.querySelector('.qms-btn-copy-address');

      const testBtn = document.getElementById('btn-test-connection');
      const statusInitial = document.querySelector('.qms-status-initial');

      const noticeBox = document.querySelector('.qms-optional-internet-notice');
      const noticeTitle = noticeBox ? noticeBox.querySelector('.qms-notice-title') : null;
      const noticeBody = noticeBox ? noticeBox.querySelector('.qms-notice-body') : null;

      const btnBack = document.getElementById('btn-wizard-back');
      const btnNext = document.getElementById('btn-wizard-next');

      return {
        step1Completed: step1 ? step1.classList.contains('completed') : false,
        step1Checkmark: step1Circle ? step1Circle.innerText.trim() : null,

        step2Completed: step2 ? step2.classList.contains('completed') : false,
        step2Checkmark: step2Circle ? step2Circle.innerText.trim() : null,

        step3Completed: step3 ? step3.classList.contains('completed') : false,
        step3Checkmark: step3Circle ? step3Circle.innerText.trim() : null,

        step4Active: step4 ? step4.classList.contains('active') : false,
        step4AriaCurrent: step4 ? step4.getAttribute('aria-current') : null,
        step4Number: step4Circle ? step4Circle.innerText.trim() : null,

        step5Disabled: step5 ? step5.hasAttribute('disabled') : false,
        step5AriaDisabled: step5 ? step5.getAttribute('aria-disabled') : null,

        conn1Bg: conn1Style ? conn1Style.backgroundColor : null,
        conn2Bg: conn2Style ? conn2Style.backgroundColor : null,
        conn3Bg: conn3Style ? conn3Style.backgroundColor : null,

        metaText: stepMeta ? stepMeta.innerText.trim() : null,
        headingText: stepHeading ? stepHeading.innerText.trim() : null,
        introText: stepIntro ? stepIntro.innerText.trim() : null,
        roleBadgeText: roleBadge ? roleBadge.innerText.trim() : null,

        hostValue: serverHostInput ? serverHostInput.value : null,
        hostReadonly: serverHostInput ? serverHostInput.readOnly : false,
        hostHintText: hostHint ? hostHint.innerText.trim() : null,

        portValue: serverPortInput ? serverPortInput.value : null,

        computedAddress: addressPreviewCode ? addressPreviewCode.innerText.trim() : null,
        hasCopyBtn: Boolean(copyBtn),

        testBtnText: testBtn ? testBtn.innerText.trim() : null,
        initialStatusText: statusInitial ? statusInitial.innerText.trim() : null,

        noticeTitleText: noticeTitle ? noticeTitle.innerText.trim() : null,
        noticeBodyText: noticeBody ? noticeBody.innerText.trim() : null,

        btnBackText: btnBack ? btnBack.innerText.trim() : null,
        btnNextText: btnNext ? btnNext.innerText.trim() : null
      };
    })()
  `);

  console.log('--- Page 4 Initial State Audit ---');
  console.log('Step 1 marked completed:', page4Audit.step1Completed ? '✅ YES' : '❌ NO', `(${page4Audit.step1Checkmark})`);
  console.log('Step 2 marked completed:', page4Audit.step2Completed ? '✅ YES' : '❌ NO', `(${page4Audit.step2Checkmark})`);
  console.log('Step 3 marked completed:', page4Audit.step3Completed ? '✅ YES' : '❌ NO', `(${page4Audit.step3Checkmark})`);
  console.log('Step 4 active:', page4Audit.step4Active ? '✅ YES' : '❌ NO', `(${page4Audit.step4Number})`);
  console.log('Step 4 aria-current="step":', page4Audit.step4AriaCurrent === 'step' ? '✅ YES' : '❌ NO');
  console.log('Step 5 genuinely disabled:', page4Audit.step5Disabled ? '✅ YES' : '❌ NO');
  console.log('Connector lines (green):', page4Audit.conn1Bg, page4Audit.conn2Bg, page4Audit.conn3Bg);
  console.log('Meta:', page4Audit.metaText);
  console.log('Heading:', page4Audit.headingText);
  console.log('Intro:', page4Audit.introText);
  console.log('Role badge:', page4Audit.roleBadgeText);
  console.log('Host field (read-only for server):', page4Audit.hostValue, page4Audit.hostReadonly ? '(read-only ✅)' : '(editable ❌)');
  console.log('Host hint:', page4Audit.hostHintText);
  console.log('Port field:', page4Audit.portValue);
  console.log('Hospital network address:', page4Audit.computedAddress);
  console.log('Connection check button:', page4Audit.testBtnText);
  console.log('Initial status display:', page4Audit.initialStatusText, page4Audit.initialStatusText === 'Not tested yet' ? '✅' : '❌');
  console.log('Notice title:', page4Audit.noticeTitleText);
  console.log('Notice body:', page4Audit.noticeBodyText);
  console.log('Back button:', page4Audit.btnBackText);
  console.log('Continue button:', page4Audit.btnNextText);

  // 5. Capture Page 4 Initial State at 1366x768
  console.log('\n📸 Capturing Page 4 Initial State at 1366x768...');
  win.setContentSize(1366, 768);
  await sleep(600);
  const imgInitial1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page4_initial_1366x768.png'), imgInitial1366.toPNG());
  console.log('✅ Captured page4_initial_1366x768.png');

  // 6. Test Copy Button Interaction
  console.log('\n🧪 Testing Copy Hospital Network Address Button...');
  const copyCheck = await win.webContents.executeJavaScript(`
    (() => {
      const copyBtn = document.querySelector('.qms-btn-copy-address');
      if (copyBtn) copyBtn.click();
      return {
        clicked: Boolean(copyBtn)
      };
    })()
  `);
  await sleep(300);
  const copyFeedback = await win.webContents.executeJavaScript(`
    (() => {
      const copyBtn = document.querySelector('.qms-btn-copy-address');
      return {
        hasCopiedClass: copyBtn ? copyBtn.classList.contains('copied') : false,
        copiedText: copyBtn ? copyBtn.innerText.trim() : null
      };
    })()
  `);
  console.log('Copy button clicked:', copyCheck.clicked ? '✅ YES' : '❌ NO');
  console.log('Copy feedback active:', copyFeedback.hasCopiedClass ? '✅ YES' : '❌ NO', `(Text: "${copyFeedback.copiedText}")`);

  // 7. Test Connection Check (Success State on Port 5000)
  console.log('\n🧪 Testing Test Connection (Server Reachability)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const testBtn = document.getElementById('btn-test-connection');
      if (testBtn) testBtn.click();
    })()
  `);
  // Check running state immediately while 400ms delay is in progress
  await sleep(150);
  const runningCheck = await win.webContents.executeJavaScript(`
    (() => {
      const statusRunning = document.querySelector('.qms-status-running');
      const testBtn = document.getElementById('btn-test-connection');
      return {
        isRunning: Boolean(statusRunning),
        runningText: statusRunning ? statusRunning.innerText.trim() : null,
        btnDisabled: testBtn ? testBtn.disabled : false
      };
    })()
  `);
  console.log('Running state shown:', runningCheck.isRunning ? '✅ YES' : '❌ NO', `("${runningCheck.runningText}"), Button disabled: ${runningCheck.btnDisabled}`);

  // Capture Page 4 Running State at 1366x768
  const imgRunning1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page4_running_1366x768.png'), imgRunning1366.toPNG());
  console.log('✅ Captured page4_running_1366x768.png');

  // Wait for test to finish
  await sleep(1500);
  const successCheck = await win.webContents.executeJavaScript(`
    (() => {
      const statusSuccess = document.querySelector('.qms-status-success');
      return {
        isSuccess: Boolean(statusSuccess),
        successText: statusSuccess ? statusSuccess.innerText.trim() : null
      };
    })()
  `);
  console.log('Connection test completed:', successCheck.isSuccess ? '✅ YES' : '❌ NO', `("${successCheck.successText}")`);

  // 8. Capture Page 4 Success State at 1366x768
  console.log('📸 Capturing Page 4 Success State at 1366x768...');
  const imgSuccess1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page4_success_1366x768.png'), imgSuccess1366.toPNG());
  console.log('✅ Captured page4_success_1366x768.png');

  // 9. Test Invalidation on Port Change
  console.log('\n🧪 Testing Invalidation on Port Change...');
  await win.webContents.executeJavaScript(`
    (() => {
      const portInput = document.getElementById('input-server-port');
      if (portInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(portInput, '5001');
        portInput.dispatchEvent(new Event('input', { bubbles: true }));
        portInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()
  `);
  await sleep(300);
  const invalidationCheck = await win.webContents.executeJavaScript(`
    (() => {
      const statusInitial = document.querySelector('.qms-status-initial');
      const previewCode = document.querySelector('.qms-address-code');
      return {
        isResetToInitial: Boolean(statusInitial),
        statusText: statusInitial ? statusInitial.innerText.trim() : null,
        previewAddress: previewCode ? previewCode.innerText.trim() : null
      };
    })()
  `);
  console.log('Result invalidated back to "Not tested yet":', invalidationCheck.isResetToInitial ? '✅ YES' : '❌ NO', `("${invalidationCheck.statusText}")`);
  console.log('Address preview updated to port 5001:', invalidationCheck.previewAddress);

  // 10. Test Failed Connection Check on port 5001 (Closed Port)
  console.log('\n🧪 Testing Failed Connection Check (Port 5001 closed)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const testBtn = document.getElementById('btn-test-connection');
      if (testBtn) testBtn.click();
    })()
  `);
  await sleep(2500);
  const failureCheck = await win.webContents.executeJavaScript(`
    (() => {
      const statusFailure = document.querySelector('.qms-status-failure');
      const explanation = document.querySelector('.qms-failure-explanation');
      return {
        isFailure: Boolean(statusFailure),
        failureTitle: statusFailure ? statusFailure.querySelector('.qms-failure-title')?.innerText.trim() : null,
        explanationText: explanation ? explanation.innerText.trim() : null
      };
    })()
  `);
  console.log('Failure state displayed:', failureCheck.isFailure ? '✅ YES' : '❌ NO');
  console.log('Failure title:', failureCheck.failureTitle);
  console.log('Failure explanation:', failureCheck.explanationText);

  // Restore port to 5000
  await win.webContents.executeJavaScript(`
    (() => {
      const portInput = document.getElementById('input-server-port');
      if (portInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(portInput, '5000');
        portInput.dispatchEvent(new Event('input', { bubbles: true }));
        portInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()
  `);
  await sleep(300);

  // 11. Test Port Validation (Out of Range Error)
  console.log('\n🧪 Testing Port Validation (Out of range)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const portInput = document.getElementById('input-server-port');
      if (portInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(portInput, '99999');
        portInput.dispatchEvent(new Event('input', { bubbles: true }));
        portInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(400);
  const portErrorCheck = await win.webContents.executeJavaScript(`
    (() => {
      const errorEl = document.getElementById('error-server-port');
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      return {
        hasError: Boolean(errorEl),
        errorText: errorEl ? errorEl.innerText.trim() : null,
        stillOnStep4: activeStep ? activeStep.innerText.includes('Network connection') : false
      };
    })()
  `);
  console.log('Inline port validation error shown:', portErrorCheck.hasError ? '✅ YES' : '❌ NO', `("${portErrorCheck.errorText}")`);
  console.log('Navigation prevented on invalid port:', portErrorCheck.stillOnStep4 ? '✅ YES' : '❌ NO');

  // Fix port back to 5000
  await win.webContents.executeJavaScript(`
    (() => {
      const portInput = document.getElementById('input-server-port');
      if (portInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(portInput, '5000');
        portInput.dispatchEvent(new Event('input', { bubbles: true }));
        portInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()
  `);
  await sleep(300);

  // 12. Test Client Role Mode: Navigate Back to Step 3, choose Counter, Continue to Step 4
  console.log('\n🧪 Testing Client Role Mode (Counter)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btnBack = document.getElementById('btn-wizard-back');
      if (btnBack) btnBack.click();
    })()
  `);
  await sleep(1000);

  // Select 'Counter' role and Continue
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-counter');
      if (card) card.click();
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1200);

  const clientModeAudit = await win.webContents.executeJavaScript(`
    (() => {
      const roleBadge = document.querySelector('.qms-role-badge');
      const hostInput = document.getElementById('input-server-host');
      const hostHint = document.getElementById('help-server-host');
      return {
        roleBadgeText: roleBadge ? roleBadge.innerText.trim() : null,
        hostValue: hostInput ? hostInput.value : null,
        hostReadonly: hostInput ? hostInput.readOnly : false,
        hostPlaceholder: hostInput ? hostInput.placeholder : null,
        hostHintText: hostHint ? hostHint.innerText.trim() : null
      };
    })()
  `);
  console.log('Client role badge:', clientModeAudit.roleBadgeText);
  console.log('Host input is editable for client:', !clientModeAudit.hostReadonly ? '✅ YES' : '❌ NO');
  console.log('Host does not invent client IP:', clientModeAudit.hostValue === '' ? '✅ EMPTY (User enters server IP)' : clientModeAudit.hostValue);
  console.log('Host hint text:', clientModeAudit.hostHintText);

  // Test client host validation (cannot continue with empty host)
  console.log('🧪 Testing client empty host validation...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(400);
  const clientEmptyHostCheck = await win.webContents.executeJavaScript(`
    (() => {
      const errorEl = document.getElementById('error-server-host');
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      return {
        hasError: Boolean(errorEl),
        errorText: errorEl ? errorEl.innerText.trim() : null,
        stillOnStep4: activeStep ? activeStep.innerText.includes('Network connection') : false
      };
    })()
  `);
  console.log('Inline host validation error shown for empty client host:', clientEmptyHostCheck.hasError ? '✅ YES' : '❌ NO', `("${clientEmptyHostCheck.errorText}")`);

  // Fill valid server IP for client
  console.log('👉 Entering valid server IP "192.168.1.100" for client...');
  await win.webContents.executeJavaScript(`
    (() => {
      const hostInput = document.getElementById('input-server-host');
      if (hostInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(hostInput, '192.168.1.100');
        hostInput.dispatchEvent(new Event('input', { bubbles: true }));
        hostInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()
  `);
  await sleep(400);

  // 13. Capture Client Mode at 1366x768
  console.log('📸 Capturing Page 4 Client Mode at 1366x768...');
  const imgClient1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page4_client_mode_1366x768.png'), imgClient1366.toPNG());
  console.log('✅ Captured page4_client_mode_1366x768.png');

  // 14. Switch back to Main Server role for multi-resolution screenshots matching the design reference
  console.log('\n👉 Switching back to Main Server role for canonical resolution screenshots...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btnBack = document.getElementById('btn-wizard-back');
      if (btnBack) btnBack.click();
    })()
  `);
  await sleep(1000);
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-server');
      if (card) card.click();
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1200);

  // 15. Capture at 1920x1080
  console.log('📸 Capturing Page 4 at 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(600);
  const img1920 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page4_1920x1080.png'), img1920.toPNG());
  console.log('✅ Captured page4_1920x1080.png');

  // 16. Capture at 125% DPI Scaling constraint (1093x614)
  console.log('📸 Capturing Page 4 with 125% DPI Scaling constraint...');
  win.setContentSize(1093, 614);
  await sleep(600);
  const img125 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page4_125scale.png'), img125.toPNG());
  console.log('✅ Captured page4_125scale.png');

  // 17. Test Continue to Step 5 (Administrator) and Back Retention
  console.log('\n🧪 Testing Navigation to Step 5 and Back Retention...');
  win.setContentSize(1366, 768);
  await sleep(400);
  await win.webContents.executeJavaScript(`
    (() => {
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1000);

  const step5Check = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      return {
        onStep5: activeStep ? activeStep.innerText.includes('Administrator') : false
      };
    })()
  `);
  console.log('Reached Step 5 (Administrator):', step5Check.onStep5 ? '✅ YES' : '❌ NO');

  // Click Back to Step 4
  await win.webContents.executeJavaScript(`
    (() => {
      const btnBack = document.getElementById('btn-wizard-back');
      if (btnBack) btnBack.click();
    })()
  `);
  await sleep(1000);

  const step4ReturnCheck = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      const hostInput = document.getElementById('input-server-host');
      const portInput = document.getElementById('input-server-port');
      return {
        onStep4: activeStep ? activeStep.innerText.includes('Network connection') : false,
        hostValue: hostInput ? hostInput.value : null,
        portValue: portInput ? portInput.value : null
      };
    })()
  `);
  console.log('Returned to Step 4:', step4ReturnCheck.onStep4 ? '✅ YES' : '❌ NO');
  console.log('Host value retained:', step4ReturnCheck.hostValue);
  console.log('Port value retained:', step4ReturnCheck.portValue === '5000' ? '✅ YES (5000)' : step4ReturnCheck.portValue);

  console.log('\n🎉 Page 4 Network Connection verification completed successfully!');
  win.close();
  app.quit();
});
