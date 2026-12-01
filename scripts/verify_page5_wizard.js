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
  console.log('🚀 Initializing Express backend for Page 5 verification...');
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
      primaryIp: '192.168.1.10'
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

  // Helper to set input value and dispatch React synthetic events
  async function setInputValue(selector, value) {
    return win.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (el) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, ${JSON.stringify(value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        return false;
      })()
    `);
  }

  // 1. Advance through Step 1 (Welcome)
  console.log('👉 Step 1: Welcome -> Continue...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-continue');
      if (btn) btn.click();
    })()
  `);
  await sleep(800);

  // 2. Fill Hospital Name and advance to Step 3
  console.log('👉 Step 2: Hospital Information -> Filling and advancing...');
  await setInputValue('#input-hospital-name', 'Razi Hospital');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(800);

  // 3. Step 3: Select Main Server role and advance to Step 4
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

  // 4. Step 4: Network connection -> Advance to Step 5
  console.log('👉 Step 4: Network Connection -> Advancing to Step 5...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(1200);

  // 5. Audit Step 5: Initial State (Main Server Mode)
  console.log('\n🔍 Inspecting Page 5 (Administrator) Layout & Initial State...');
  const initialAudit = await win.webContents.executeJavaScript(`
    (() => {
      const stepItems = Array.from(document.querySelectorAll('.qms-step-nav-item'));
      const step1 = stepItems[0];
      const step2 = stepItems[1];
      const step3 = stepItems[2];
      const step4 = stepItems[3];
      const step5 = stepItems[4];
      const step6 = stepItems[5];
      const step7 = stepItems[6];

      const step1Completed = step1 && step1.classList.contains('completed');
      const step2Completed = step2 && step2.classList.contains('completed');
      const step3Completed = step3 && step3.classList.contains('completed');
      const step4Completed = step4 && step4.classList.contains('completed');
      const step5Active = step5 && step5.classList.contains('active') && step5.getAttribute('aria-current') === 'step';
      const step6Disabled = step6 && (step6.hasAttribute('disabled') || step6.getAttribute('aria-disabled') === 'true');
      const step7Disabled = step7 && (step7.hasAttribute('disabled') || step7.getAttribute('aria-disabled') === 'true');

      const meta = document.querySelector('.qms-step-meta')?.innerText?.trim();
      const heading = document.querySelector('.qms-step-heading')?.innerText?.trim();
      const intro = document.querySelector('.qms-step-intro')?.innerText?.trim();
      const adminBadge = document.querySelector('.qms-admin-badge')?.innerText?.trim();

      const usernameInput = document.getElementById('input-admin-username');
      const passwordInput = document.getElementById('input-admin-password');
      const confirmPasswordInput = document.getElementById('input-admin-confirm-password');

      const usernamePlaceholder = usernameInput?.getAttribute('placeholder');
      const usernameAutocomplete = usernameInput?.getAttribute('autocomplete');
      const usernameValue = usernameInput?.value;

      const passwordType = passwordInput?.getAttribute('type');
      const passwordPlaceholder = passwordInput?.getAttribute('placeholder');
      const passwordAutocomplete = passwordInput?.getAttribute('autocomplete');

      const confirmType = confirmPasswordInput?.getAttribute('type');
      const confirmPlaceholder = confirmPasswordInput?.getAttribute('placeholder');
      const confirmAutocomplete = confirmPasswordInput?.getAttribute('autocomplete');

      const toggleBtns = Array.from(document.querySelectorAll('.qms-btn-toggle-password'));
      const passwordToggleLabel = toggleBtns[0]?.getAttribute('aria-label');
      const confirmToggleLabel = toggleBtns[1]?.getAttribute('aria-label');

      const reqCard = document.querySelector('.qms-password-requirements-card');
      const reqItems = Array.from(document.querySelectorAll('.qms-requirement-item'));
      const req1Met = reqItems[0]?.classList.contains('is-met');
      const req2Met = reqItems[1]?.classList.contains('is-met');

      const noticeBox = document.querySelector('.qms-security-notice');
      const noticeTitle = noticeBox?.querySelector('.qms-notice-title')?.innerText?.trim();
      const noticeBody = noticeBox?.querySelector('.qms-notice-body')?.innerText?.trim();

      const btnBack = document.getElementById('btn-wizard-back');
      const btnNext = document.getElementById('btn-wizard-next');

      const hasVerticalScrollbar = document.documentElement.scrollHeight > window.innerHeight ||
                                   document.body.scrollHeight > window.innerHeight;

      return {
        step1Completed,
        step2Completed,
        step3Completed,
        step4Completed,
        step5Active,
        step6Disabled,
        step7Disabled,
        meta,
        heading,
        intro,
        adminBadge,
        usernamePlaceholder,
        usernameAutocomplete,
        usernameValue,
        passwordType,
        passwordPlaceholder,
        passwordAutocomplete,
        confirmType,
        confirmPlaceholder,
        confirmAutocomplete,
        passwordToggleLabel,
        confirmToggleLabel,
        req1Met,
        req2Met,
        noticeTitle,
        noticeBody,
        btnBackText: btnBack?.innerText?.trim(),
        btnNextText: btnNext?.innerText?.trim(),
        hasVerticalScrollbar
      };
    })()
  `);

  console.log('Audit Results (Page 5 Initial):', JSON.stringify(initialAudit, null, 2));

  // Capture Screenshot 1: Page 5 Initial at 1366x768
  const initialImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page5_initial_1366x768.png'), initialImg.toPNG());
  console.log('📸 Saved page5_initial_1366x768.png');

  // 6. Test Empty Submission Validation on Continue
  console.log('\n👉 Testing Validation on Continue with empty fields...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(600);

  const validationAudit = await win.webContents.executeJavaScript(`
    (() => {
      const userErr = document.getElementById('error-admin-username')?.innerText?.trim();
      const passErr = document.getElementById('error-admin-password')?.innerText?.trim();
      const confirmErr = document.getElementById('error-admin-confirm-password')?.innerText?.trim();

      const userInvalid = document.getElementById('input-admin-username')?.getAttribute('aria-invalid');
      const passInvalid = document.getElementById('input-admin-password')?.getAttribute('aria-invalid');
      const confirmInvalid = document.getElementById('input-admin-confirm-password')?.getAttribute('aria-invalid');

      const activeId = document.activeElement?.id;

      return {
        userErr,
        passErr,
        confirmErr,
        userInvalid,
        passInvalid,
        confirmInvalid,
        activeId
      };
    })()
  `);

  console.log('Validation Audit Results (Empty fields):', JSON.stringify(validationAudit, null, 2));

  // Capture Screenshot 2: Validation Errors
  const validationImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page5_validation_errors_1366x768.png'), validationImg.toPNG());
  console.log('📸 Saved page5_validation_errors_1366x768.png');

  // 7. Test Short Password & Trivial Password Validation
  console.log('\n👉 Testing Short Password Validation (< 8 chars)...');
  await setInputValue('#input-admin-username', 'admin');
  await setInputValue('#input-admin-password', 'short');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(400);

  const shortPassAudit = await win.webContents.executeJavaScript(`
    (() => ({
      passErr: document.getElementById('error-admin-password')?.innerText?.trim(),
      req1Met: document.querySelectorAll('.qms-requirement-item')[0]?.classList.contains('is-met')
    }))()
  `);
  console.log('Short Password Audit:', JSON.stringify(shortPassAudit));

  console.log('\n👉 Testing Trivial Password Validation (admin123)...');
  await setInputValue('#input-admin-password', 'admin123');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(400);

  const trivialPassAudit = await win.webContents.executeJavaScript(`
    (() => ({
      passErr: document.getElementById('error-admin-password')?.innerText?.trim(),
      req1Met: document.querySelectorAll('.qms-requirement-item')[0]?.classList.contains('is-met')
    }))()
  `);
  console.log('Trivial Password Audit:', JSON.stringify(trivialPassAudit));

  // 8. Test Password Mismatch Validation
  console.log('\n👉 Testing Password Mismatch Validation...');
  await setInputValue('#input-admin-password', 'HospitalQMS2026!');
  await setInputValue('#input-admin-confirm-password', 'Mismatched2026!');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(400);

  const mismatchAudit = await win.webContents.executeJavaScript(`
    (() => ({
      confirmErr: document.getElementById('error-admin-confirm-password')?.innerText?.trim(),
      req1Met: document.querySelectorAll('.qms-requirement-item')[0]?.classList.contains('is-met'),
      req2Met: document.querySelectorAll('.qms-requirement-item')[1]?.classList.contains('is-met')
    }))()
  `);
  console.log('Mismatch Audit:', JSON.stringify(mismatchAudit));

  // 9. Test Show/Hide Toggles
  console.log('\n👉 Testing Show/Hide Password Toggles...');
  const toggleAuditBefore = await win.webContents.executeJavaScript(`
    (() => {
      const passInput = document.getElementById('input-admin-password');
      const toggleBtns = Array.from(document.querySelectorAll('.qms-btn-toggle-password'));
      toggleBtns[0].click(); // Click Show
      return {
        typeAfterClick: passInput.getAttribute('type'),
        labelAfterClick: toggleBtns[0].getAttribute('aria-label')
      };
    })()
  `);
  console.log('Toggle After Show Click:', JSON.stringify(toggleAuditBefore));

  await win.webContents.executeJavaScript(`
    (() => {
      const passInput = document.getElementById('input-admin-password');
      const toggleBtns = Array.from(document.querySelectorAll('.qms-btn-toggle-password'));
      toggleBtns[0].click(); // Click Hide again so password is NEVER visible in screenshots!
    })()
  `);

  const toggleAuditAfter = await win.webContents.executeJavaScript(`
    (() => ({
      typeAfterHide: document.getElementById('input-admin-password').getAttribute('type'),
      labelAfterHide: document.querySelectorAll('.qms-btn-toggle-password')[0].getAttribute('aria-label')
    }))()
  `);
  console.log('Toggle After Hide Click:', JSON.stringify(toggleAuditAfter));

  // 10. Enter Valid Matching Passwords & Verify Satisfied State
  console.log('\n👉 Entering valid matching password...');
  await setInputValue('#input-admin-confirm-password', 'HospitalQMS2026!');
  await sleep(400);

  const satisfiedAudit = await win.webContents.executeJavaScript(`
    (() => {
      const reqItems = Array.from(document.querySelectorAll('.qms-requirement-item'));
      return {
        req1Met: reqItems[0]?.classList.contains('is-met'),
        req2Met: reqItems[1]?.classList.contains('is-met'),
        hasErrors: document.querySelectorAll('.qms-field-error').length > 0,
        passwordType: document.getElementById('input-admin-password')?.getAttribute('type'),
        confirmType: document.getElementById('input-admin-confirm-password')?.getAttribute('type')
      };
    })()
  `);
  console.log('Satisfied State Audit:', JSON.stringify(satisfiedAudit, null, 2));

  // Capture Screenshot 3: Satisfied Requirements (Masked passwords)
  const satisfiedImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page5_satisfied_1366x768.png'), satisfiedImg.toPNG());
  console.log('📸 Saved page5_satisfied_1366x768.png');

  // 11. Test Advance to Step 6 (Review Setup) & Retention on Back
  console.log('\n👉 Testing Advance to Step 6 (Review setup) and Back navigation...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(1000);

  const step6Audit = await win.webContents.executeJavaScript(`
    (() => ({
      stepItems: Array.from(document.querySelectorAll('.qms-step-nav-item')).map(s => ({
        label: s.innerText?.trim(),
        completed: s.classList.contains('completed'),
        active: s.classList.contains('active')
      })),
      summaryUser: document.querySelector('.summary-table')?.innerText?.includes('admin')
    }))()
  `);
  console.log('Step 6 Transition Audit:', JSON.stringify(step6Audit));

  console.log('👉 Navigating Back from Step 6 to Step 5...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-back');
      if (btn) btn.click();
    })()
  `);
  await sleep(1000);

  const step5RetentionAudit = await win.webContents.executeJavaScript(`
    (() => ({
      username: document.getElementById('input-admin-username')?.value,
      hasPassword: Boolean(document.getElementById('input-admin-password')?.value),
      hasConfirm: Boolean(document.getElementById('input-admin-confirm-password')?.value),
      req1Met: document.querySelectorAll('.qms-requirement-item')[0]?.classList.contains('is-met'),
      req2Met: document.querySelectorAll('.qms-requirement-item')[1]?.classList.contains('is-met')
    }))()
  `);
  console.log('Step 5 Memory Retention Audit:', JSON.stringify(step5RetentionAudit));

  // 12. Test Client Role Mode (Counter Terminal)
  console.log('\n👉 Testing Client Role Mode (Counter Terminal)...');
  // Navigate back to Step 4, then Step 3
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-back')?.click();
    })()
  `);
  await sleep(800);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-back')?.click();
    })()
  `);
  await sleep(800);

  // Select Counter role
  console.log('👉 Selecting Counter role on Step 3...');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-counter');
      if (card) card.click();
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(800);

  // In Step 4, enter server IP and advance
  await setInputValue('#input-server-host', '192.168.1.100');
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(1000);

  // Now in Step 5 for Client Role
  const clientModeAudit = await win.webContents.executeJavaScript(`
    (() => {
      const heading = document.querySelector('.qms-step-heading')?.innerText?.trim();
      const roleBadge = document.querySelector('.qms-role-badge')?.innerText?.trim();
      const centralCard = document.querySelector('.qms-central-auth-card');
      const centralTitle = centralCard?.querySelector('.qms-central-auth-title')?.innerText?.trim();
      const hasAdminInputs = Boolean(document.getElementById('input-admin-username'));

      return {
        heading,
        roleBadge,
        centralTitle,
        hasAdminInputs
      };
    })()
  `);
  console.log('Client Mode Audit:', JSON.stringify(clientModeAudit, null, 2));

  // Capture Screenshot 4: Client Role Mode
  const clientImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page5_client_mode_1366x768.png'), clientImg.toPNG());
  console.log('📸 Saved page5_client_mode_1366x768.png');

  // Return to Main Server mode for multi-res captures
  console.log('\n👉 Returning to Main Server mode for multi-resolution captures...');
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-back')?.click();`);
  await sleep(800);
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-back')?.click();`);
  await sleep(800);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('role-card-server')?.click();
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(800);
  await win.webContents.executeJavaScript(`document.getElementById('btn-wizard-next')?.click();`);
  await sleep(1000);

  // Fill valid admin account with masked passwords
  await setInputValue('#input-admin-username', 'admin');
  await setInputValue('#input-admin-password', 'HospitalQMS2026!');
  await setInputValue('#input-admin-confirm-password', 'HospitalQMS2026!');
  await sleep(500);

  // 13. Multi-resolution captures
  // 1920x1080
  console.log('\n📐 Testing 1920x1080 resolution...');
  win.setContentSize(1920, 1080);
  await sleep(1000);
  const fhdImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page5_1920x1080.png'), fhdImg.toPNG());
  console.log('📸 Saved page5_1920x1080.png');

  // 125% DPI scale simulation (1092x614)
  console.log('\n📐 Testing 125% DPI scale constraint (1092x614)...');
  win.setContentSize(1092, 614);
  await sleep(1000);
  const scaleImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page5_125scale.png'), scaleImg.toPNG());
  console.log('📸 Saved page5_125scale.png');

  console.log('\n🎉 Page 5 Verification Completed Successfully!');
  win.close();
  app.quit();
});
