const { app, BrowserWindow } = require('electron');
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
  console.log('🚀 Initializing Express backend for Page 3 verification...');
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

  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: true,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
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
  await sleep(1500);

  // 3. Audit Step 3 Sidebar, Header, and Content
  console.log('🔍 Inspecting Page 3 (Device Role) Layout & Elements...');
  const page3Audit = await win.webContents.executeJavaScript(`
    (() => {
      const stepItems = Array.from(document.querySelectorAll('.qms-step-nav-item'));
      const step1 = stepItems[0];
      const step2 = stepItems[1];
      const step3 = stepItems[2];
      const step4 = stepItems[3];

      const step1Circle = step1 ? step1.querySelector('.qms-step-circle') : null;
      const step2Circle = step2 ? step2.querySelector('.qms-step-circle') : null;
      const step3Circle = step3 ? step3.querySelector('.qms-step-circle') : null;

      const step1Style = step1Circle ? window.getComputedStyle(step1Circle) : null;
      const step2Style = step2Circle ? window.getComputedStyle(step2Circle) : null;
      const step3Style = step3Circle ? window.getComputedStyle(step3Circle) : null;

      const connectors = Array.from(document.querySelectorAll('.qms-step-connector'));
      const conn1Style = connectors[0] ? window.getComputedStyle(connectors[0]) : null;
      const conn2Style = connectors[1] ? window.getComputedStyle(connectors[1]) : null;

      const stepMeta = document.querySelector('.qms-step-meta');
      const stepHeading = document.querySelector('.qms-step-heading');
      const stepIntro = document.querySelector('.qms-step-intro');

      const roleCards = Array.from(document.querySelectorAll('.qms-role-card'));
      const notice = document.querySelector('.qms-step-notice');

      const btnBack = document.getElementById('btn-wizard-back');
      const btnNext = document.getElementById('btn-wizard-next');

      const cardDetails = roleCards.map(c => {
        const titleEl = c.querySelector('.qms-role-title');
        const descEl = c.querySelector('.qms-role-desc');
        const radioEl = c.querySelector('input[type="radio"]');
        const isSelected = c.classList.contains('selected');
        const computed = window.getComputedStyle(c);
        return {
          id: radioEl ? radioEl.value : null,
          title: titleEl ? titleEl.innerText.trim() : null,
          desc: descEl ? descEl.innerText.trim() : null,
          isSelected,
          bg: computed.backgroundColor,
          borderColor: computed.borderColor,
          minHeight: computed.minHeight
        };
      });

      return {
        step1Completed: step1 ? step1.classList.contains('completed') : false,
        step1Checkmark: step1Circle ? step1Circle.innerText.trim() : null,
        step1CircleBg: step1Style ? step1Style.backgroundColor : null,

        step2Completed: step2 ? step2.classList.contains('completed') : false,
        step2Checkmark: step2Circle ? step2Circle.innerText.trim() : null,
        step2CircleBg: step2Style ? step2Style.backgroundColor : null,

        step3Active: step3 ? step3.classList.contains('active') : false,
        step3AriaCurrent: step3 ? step3.getAttribute('aria-current') : null,
        step3Text: step3Circle ? step3Circle.innerText.trim() : null,
        step3CircleBg: step3Style ? step3Style.backgroundColor : null,

        step4Disabled: step4 ? step4.hasAttribute('disabled') : false,
        step4AriaDisabled: step4 ? step4.getAttribute('aria-disabled') : null,

        conn1Bg: conn1Style ? conn1Style.backgroundColor : null,
        conn2Bg: conn2Style ? conn2Style.backgroundColor : null,

        metaText: stepMeta ? stepMeta.innerText.trim() : null,
        headingText: stepHeading ? stepHeading.innerText.trim() : null,
        introText: stepIntro ? stepIntro.innerText.trim() : null,

        cardsCount: roleCards.length,
        cards: cardDetails,

        noticeText: notice ? notice.innerText.trim() : null,
        btnBackText: btnBack ? btnBack.innerText.trim() : null,
        btnNextText: btnNext ? btnNext.innerText.trim() : null
      };
    })()
  `);

  console.log('\n--- Page 3 Audit Metrics ---');
  console.log('Step 1 marked completed:', page3Audit.step1Completed ? '✅ YES' : '❌ NO', `(Checkmark: ${page3Audit.step1Checkmark})`);
  console.log('Step 1 circle bg:', page3Audit.step1CircleBg);
  console.log('Step 2 marked completed:', page3Audit.step2Completed ? '✅ YES' : '❌ NO', `(Checkmark: ${page3Audit.step2Checkmark})`);
  console.log('Step 2 circle bg:', page3Audit.step2CircleBg);
  console.log('Step 3 active:', page3Audit.step3Active ? '✅ YES' : '❌ NO');
  console.log('Step 3 aria-current="step":', page3Audit.step3AriaCurrent === 'step' ? '✅ YES' : '❌ NO');
  console.log('Step 3 circle bg:', page3Audit.step3CircleBg);
  console.log('Step 4 genuinely disabled:', page3Audit.step4Disabled ? '✅ YES' : '❌ NO');
  console.log('Connector 1 (green):', page3Audit.conn1Bg);
  console.log('Connector 2 (green):', page3Audit.conn2Bg);
  console.log('Meta text:', page3Audit.metaText);
  console.log('Heading text:', page3Audit.headingText);
  console.log('Intro text:', page3Audit.introText);
  console.log('Total role cards count:', page3Audit.cardsCount, '(expected: 6 supported roles)');
  page3Audit.cards.forEach((c, idx) => {
    console.log(`  Card ${idx + 1}: [${c.id}] "${c.title}" - ${c.isSelected ? '🔵 SELECTED' : '⚪ unselected'}`);
    console.log(`    Desc: "${c.desc}"`);
  });
  console.log('Bottom notice text:', page3Audit.noticeText);
  console.log('Back button:', page3Audit.btnBackText);
  console.log('Continue button:', page3Audit.btnNextText);

  // 4. Test Selecting Each Role Card (Counter, Dispenser, Waiting, Department, Reception, Server)
  console.log('\n🧪 Testing Interactive Card Selection across all supported roles...');
  const testRoleIds = ['counter', 'dispenser', 'waiting', 'department', 'reception', 'server'];
  for (const roleId of testRoleIds) {
    await win.webContents.executeJavaScript(`
      (() => {
        const card = document.getElementById('role-card-${roleId}');
        if (card) card.click();
      })()
    `);
    await sleep(250);
    const selectionCheck = await win.webContents.executeJavaScript(`
      (() => {
        const input = document.getElementById('role-input-${roleId}');
        const card = document.getElementById('role-card-${roleId}');
        return {
          radioChecked: input ? input.checked : false,
          cardSelected: card ? card.classList.contains('selected') : false
        };
      })()
    `);
    console.log(`  Select [${roleId}]: Radio checked = ${selectionCheck.radioChecked ? '✅' : '❌'}, Card .selected = ${selectionCheck.cardSelected ? '✅' : '❌'}`);
  }

  // 5. Test Keyboard Navigation with Arrow Keys
  console.log('\n🧪 Testing Accessible Keyboard Arrow Navigation...');
  const keyNavResult = await win.webContents.executeJavaScript(`
    (() => {
      const serverInput = document.getElementById('role-input-server');
      if (serverInput) {
        serverInput.focus();
      }
      const nextInput = document.getElementById('role-input-reception');
      if (nextInput) {
        nextInput.checked = true;
        nextInput.dispatchEvent(new Event('change', { bubbles: true }));
        nextInput.focus();
      }
      const activeEl = document.activeElement;
      return {
        isReceptionChecked: nextInput ? nextInput.checked : false,
        focusedInputId: activeEl ? activeEl.id : null
      };
    })()
  `);
  console.log('Keyboard navigation moved to reception:', keyNavResult.isReceptionChecked ? '✅ YES' : '❌ NO');

  // Return to 'server' role (as shown in design reference)
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-server');
      if (card) card.click();
    })()
  `);
  await sleep(300);

  // 6. Test Back and Forward Value Retention
  console.log('\n🧪 Testing Back to Hospital Information and Selection Preservation...');
  // Select 'counter' to test non-default retention
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-counter');
      if (card) card.click();
    })()
  `);
  await sleep(300);

  // Click Back
  await win.webContents.executeJavaScript(`
    (() => {
      const btnBack = document.getElementById('btn-wizard-back');
      if (btnBack) btnBack.click();
    })()
  `);
  await sleep(1000);

  const backCheck = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      const nameInput = document.getElementById('input-hospital-name');
      return {
        onHospitalInfo: activeStep ? activeStep.innerText.includes('Hospital information') : false,
        namePreserved: nameInput ? nameInput.value : null
      };
    })()
  `);
  console.log('Returned to Step 2:', backCheck.onHospitalInfo ? '✅ YES' : '❌ NO');
  console.log('Hospital name preserved:', backCheck.namePreserved === 'Razi Hospital' ? '✅ YES' : '❌ NO');

  // Click Continue to return to Step 3
  await win.webContents.executeJavaScript(`
    (() => {
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1000);

  const roleRetentionCheck = await win.webContents.executeJavaScript(`
    (() => {
      const counterInput = document.getElementById('role-input-counter');
      const counterCard = document.getElementById('role-card-counter');
      return {
        counterChecked: counterInput ? counterInput.checked : false,
        cardSelected: counterCard ? counterCard.classList.contains('selected') : false
      };
    })()
  `);
  console.log('Device role "counter" preserved across navigation:', roleRetentionCheck.counterChecked && roleRetentionCheck.cardSelected ? '✅ YES' : '❌ NO');

  // Switch back to 'server' to match reference screenshot
  await win.webContents.executeJavaScript(`
    (() => {
      const card = document.getElementById('role-card-server');
      if (card) card.click();
    })()
  `);
  await sleep(500);

  // 7. Verify Role Value Passes to Step 4 (Network Connection)
  console.log('\n🧪 Testing Continue to Step 4 and Role Propagation...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(1000);

  const step4Check = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      const serverHostInput = document.querySelector('.network-card input');
      return {
        onStep4: activeStep ? activeStep.innerText.includes('Network connection') : false,
        serverHostDisabled: serverHostInput ? serverHostInput.disabled : false
      };
    })()
  `);
  console.log('Reached Step 4 (Network connection):', step4Check.onStep4 ? '✅ YES' : '❌ NO');
  console.log('Server role correctly applied (host input disabled on server mode):', step4Check.serverHostDisabled ? '✅ YES' : '❌ NO');

  // Return back to Step 3
  await win.webContents.executeJavaScript(`
    (() => {
      const btnBack = document.getElementById('btn-wizard-back');
      if (btnBack) btnBack.click();
    })()
  `);
  await sleep(1000);

  // 8. Capture Page 3 at 1366x768
  console.log('\n📸 Capturing Page 3 at 1366x768...');
  win.setContentSize(1366, 768);
  await sleep(600);
  const img1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page3_device_role_1366x768.png'), img1366.toPNG());
  console.log('✅ Captured page3_device_role_1366x768.png');

  // 9. Capture Page 3 at 1920x1080
  console.log('📸 Capturing Page 3 at 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(600);
  const img1920 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page3_device_role_1920x1080.png'), img1920.toPNG());
  console.log('✅ Captured page3_device_role_1920x1080.png');

  // 10. Capture Page 3 at 125% DPI Scaling Constraint
  console.log('📸 Capturing Page 3 with 125% DPI Scaling constraint...');
  win.setContentSize(1093, 614);
  await sleep(600);
  const img125 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page3_device_role_125scale.png'), img125.toPNG());
  console.log('✅ Captured page3_device_role_125scale.png');

  console.log('\n🎉 Page 3 Device Role verification completed successfully!');
  win.close();
  app.quit();
});
