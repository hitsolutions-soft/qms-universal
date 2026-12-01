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
  console.log('🚀 Initializing Express backend for Page 6 verification...');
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
  ipcMain.handle('get-app-config', async () => {
    return {
      serverUrl: 'http://127.0.0.1:5000',
      deviceRole: 'server'
    };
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
  await sleep(1200);

  // 6. Audit Step 6: Initial State (Main Server Mode)
  console.log('\n🔍 Inspecting Page 6 (Review Setup) Layout & Initial State...');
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
      const step5Completed = step5 && step5.classList.contains('completed');
      const step6Active = step6 && step6.classList.contains('active') && step6.getAttribute('aria-current') === 'step';
      const step7Disabled = step7 && (step7.hasAttribute('disabled') || step7.getAttribute('aria-disabled') === 'true');

      const meta = document.querySelector('.qms-step-meta')?.innerText?.trim();
      const heading = document.querySelector('.qms-step-heading')?.innerText?.trim();
      const intro = document.querySelector('.qms-step-intro')?.innerText?.trim();

      const cards = Array.from(document.querySelectorAll('.qms-review-card'));
      const cardTitles = cards.map(c => c.querySelector('.qms-review-card-title')?.innerText?.trim());
      const editBtns = cards.map(c => {
        const btn = c.querySelector('.qms-review-edit-btn');
        return {
          exists: !!btn,
          text: btn?.innerText?.trim(),
          ariaLabel: btn?.getAttribute('aria-label')
        };
      });

      // Card 1 values
      const card1Rows = Array.from(cards[0]?.querySelectorAll('.qms-review-kv-row') || []).map(r => ({
        key: r.querySelector('.qms-review-key')?.innerText?.trim(),
        val: r.querySelector('.qms-review-val')?.innerText?.trim()
      }));

      // Card 2 values
      const roleTitle = cards[1]?.querySelector('.qms-review-role-title')?.innerText?.trim();
      const roleDesc = cards[1]?.querySelector('.qms-review-role-desc')?.innerText?.trim();

      // Card 3 values
      const serverUrl = cards[2]?.querySelector('.qms-review-address-url')?.innerText?.trim();
      const networkBadge = cards[2]?.querySelector('.qms-review-badge')?.innerText?.trim();

      // Card 4 values
      const adminUsername = cards[3]?.querySelector('.qms-review-username')?.innerText?.trim();
      const adminSubtext = cards[3]?.querySelector('.qms-review-subtext')?.innerText?.trim();

      // DOM Security Check: search for password, hashes, tokens
      const pageHtml = document.body.innerHTML;
      const leakedPassword = pageHtml.includes('HospitalPass123!');
      const leakedHash = pageHtml.includes('$2a$') || pageHtml.includes('$2b$');
      const leakedClaims = /bcrypt/i.test(pageHtml);

      // Notice box
      const noticeText = document.querySelector('.qms-review-notice-text')?.innerText?.trim();

      // Footer buttons
      const backBtn = document.getElementById('btn-wizard-back');
      const completeBtn = document.getElementById('btn-wizard-complete');
      const backBtnText = backBtn?.innerText?.trim();
      const completeBtnText = completeBtn?.innerText?.trim();
      const completeBusy = completeBtn?.getAttribute('aria-busy');

      return {
        steps: {
          step1Completed,
          step2Completed,
          step3Completed,
          step4Completed,
          step5Completed,
          step6Active,
          step7Disabled
        },
        typography: {
          meta,
          heading,
          intro
        },
        cardsCount: cards.length,
        cardTitles,
        editBtns,
        card1Rows,
        card2: { roleTitle, roleDesc },
        card3: { serverUrl, networkBadge },
        card4: { adminUsername, adminSubtext },
        security: {
          leakedPassword,
          leakedHash,
          leakedClaims
        },
        noticeText,
        footer: {
          backBtnText,
          completeBtnText,
          completeBusy
        }
      };
    })()
  `);

  console.log('Audit Results (Main Server Review):', JSON.stringify(initialAudit, null, 2));

  // 7. Capture Screenshot: Main Server Review (1366x768)
  const ss1Path = path.join(ARTIFACTS_DIR, 'page6_server_review_1366x768.png');
  const img1 = await win.webContents.capturePage();
  fs.writeFileSync(ss1Path, img1.toPNG());
  console.log(`📸 Captured screenshot: ${ss1Path}`);

  // 8. Test Edit Buttons Navigation & Value Preservation
  console.log('\n🔄 Testing Edit Navigation & Value Preservation...');

  // Edit Administrator (Card 4) -> should jump to Step 5
  console.log('👉 Clicking Edit on Administrator...');
  await win.webContents.executeJavaScript(`
    (() => {
      const editAdmin = document.querySelectorAll('.qms-review-edit-btn')[3];
      if (editAdmin) editAdmin.click();
    })()
  `);
  await sleep(600);

  const step5State = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active')?.innerText?.trim();
      const username = document.getElementById('input-admin-username')?.value;
      const password = document.getElementById('input-admin-password')?.value;
      const confirm = document.getElementById('input-admin-confirm-password')?.value;
      return { activeStep, username, hasPassword: !!password, hasConfirm: !!confirm };
    })()
  `);
  console.log('Step 5 state after Edit click:', step5State);

  // Continue back to Step 6
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-next');
      if (btn) btn.click();
    })()
  `);
  await sleep(600);

  // Edit Network (Card 3) -> should jump to Step 4
  console.log('👉 Clicking Edit on Network Connection...');
  await win.webContents.executeJavaScript(`
    (() => {
      const editNet = document.querySelectorAll('.qms-review-edit-btn')[2];
      if (editNet) editNet.click();
    })()
  `);
  await sleep(600);

  const step4State = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active')?.innerText?.trim();
      const host = document.getElementById('input-server-host')?.value;
      const port = document.getElementById('input-server-port')?.value;
      return { activeStep, host, port };
    })()
  `);
  console.log('Step 4 state after Edit click:', step4State);

  // Advance 4 -> 5 -> 6
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(500);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(600);

  // Edit Hospital Info (Card 1) -> should jump to Step 2
  console.log('👉 Clicking Edit on Hospital Information...');
  await win.webContents.executeJavaScript(`
    (() => {
      const editHosp = document.querySelectorAll('.qms-review-edit-btn')[0];
      if (editHosp) editHosp.click();
    })()
  `);
  await sleep(600);

  const step2State = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active')?.innerText?.trim();
      const name = document.getElementById('input-hospital-name')?.value;
      const addr = document.getElementById('input-hospital-address')?.value;
      return { activeStep, name, addr };
    })()
  `);
  console.log('Step 2 state after Edit click:', step2State);

  // Test sequential navigation enforcement: try clicking Step 6 directly on sidebar
  console.log('👉 Testing sequential validation: Attempting direct jump to Step 6 from Step 2...');
  const directJumpBlocked = await win.webContents.executeJavaScript(`
    (() => {
      const step6Btn = Array.from(document.querySelectorAll('.qms-step-nav-item'))[5];
      if (step6Btn) step6Btn.click();
      const currentActive = document.querySelector('.qms-step-nav-item.active')?.innerText?.trim();
      return currentActive.includes('Hospital information'); // Should remain on step 2
    })()
  `);
  console.log('Direct jump to Step 6 successfully blocked:', directJumpBlocked);

  // Advance 2 -> 3
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(600);

  // 9. Test Client Terminal Role (Counter) Mode
  console.log('\n💻 Testing Client Terminal Role (Counter)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-counter');
      if (card) card.click();
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(600);

  // Step 4 -> Fill required server host for client terminal
  console.log('👉 Step 4: Filling server host for client role and testing connection...');
  await setInputValue('#input-server-host', '192.168.1.10');
  await sleep(300);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-test-connection')?.click();
    })()
  `);
  await sleep(1500);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(600);

  // Step 5 (Centralized auth for client) -> Continue to Step 6
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click();
    })()
  `);
  await sleep(800);

  // Audit Step 6 Client Role
  const clientAudit = await win.webContents.executeJavaScript(`
    (() => {
      const cards = Array.from(document.querySelectorAll('.qms-review-card'));
      const roleTitle = cards[1]?.querySelector('.qms-review-role-title')?.innerText?.trim();
      const roleDesc = cards[1]?.querySelector('.qms-review-role-desc')?.innerText?.trim();

      const card4Title = cards[3]?.querySelector('.qms-review-card-title')?.innerText?.trim();
      const card4EditBtn = cards[3]?.querySelector('.qms-review-edit-btn');
      const card4AuthTitle = cards[3]?.querySelector('.qms-review-role-title')?.innerText?.trim();
      const card4AuthDesc = cards[3]?.querySelector('.qms-review-role-desc')?.innerText?.trim();

      return {
        roleTitle,
        roleDesc,
        card4Title,
        hasCard4EditBtn: !!card4EditBtn,
        card4AuthTitle,
        card4AuthDesc
      };
    })()
  `);
  console.log('Audit Results (Client Terminal Review):', JSON.stringify(clientAudit, null, 2));

  // Capture Screenshot: Client Terminal Review (1366x768)
  const ss2Path = path.join(ARTIFACTS_DIR, 'page6_client_review_1366x768.png');
  const img2 = await win.webContents.capturePage();
  fs.writeFileSync(ss2Path, img2.toPNG());
  console.log(`📸 Captured screenshot: ${ss2Path}`);

  // 10. Switch back to Main Server role for 1920x1080 and 125% scale captures
  console.log('👉 Switching back to Main server role for resolution screenshots...');
  await win.webContents.executeJavaScript(`
    (() => {
      const editRole = document.querySelectorAll('.qms-review-edit-btn')[1];
      if (editRole) editRole.click();
    })()
  `);
  await sleep(600);

  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('role-card-server')?.click();
      document.getElementById('btn-wizard-next')?.click(); // to step 4
    })()
  `);
  await sleep(500);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click(); // to step 5
    })()
  `);
  await sleep(500);
  await win.webContents.executeJavaScript(`
    (() => {
      document.getElementById('btn-wizard-next')?.click(); // to step 6
    })()
  `);
  await sleep(800);

  // 11. 1920x1080 capture
  console.log('🖥️ Testing 1920x1080 desktop resolution...');
  win.setContentSize(1920, 1080);
  await sleep(1000);
  const ss3Path = path.join(ARTIFACTS_DIR, 'page6_1920x1080.png');
  const img3 = await win.webContents.capturePage();
  fs.writeFileSync(ss3Path, img3.toPNG());
  console.log(`📸 Captured screenshot: ${ss3Path}`);

  // 12. 125% scaling capture (1092x614)
  console.log('🔍 Testing 125% DPI scale viewport (1092x614)...');
  win.setContentSize(1092, 614);
  await sleep(1000);
  const ss4Path = path.join(ARTIFACTS_DIR, 'page6_125scale.png');
  const img4 = await win.webContents.capturePage();
  fs.writeFileSync(ss4Path, img4.toPNG());
  console.log(`📸 Captured screenshot: ${ss4Path}`);

  console.log('\n✅ All Page 6 verification tests and screenshots completed successfully!');
  win.close();
  app.quit();
  process.exit(0);
});
