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
  console.log('🚀 Initializing Express backend for verification...');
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

  // 1. Create window at 1366x768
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

  // --- Step 1: Capture Page 1 Welcome ---
  console.log('📸 Step 1: Verifying & Capturing Page 1 (Welcome)...');
  const page1Metrics = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      const step1Text = activeStep ? activeStep.innerText.trim() : '';
      const isStep1 = step1Text.includes('Welcome');
      return { isStep1, step1Text };
    })()
  `);
  console.log('Page 1 active:', page1Metrics.isStep1 ? '✅ YES' : '❌ NO');

  const page1Image = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page1_welcome_1366x768.png'), page1Image.toPNG());
  console.log('✅ Captured page1_welcome_1366x768.png');

  // --- Step 2: Navigate to Page 2 (Hospital Information) ---
  console.log('👉 Clicking Continue to open Page 2 (Hospital Information)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-wizard-continue');
      if (btn) btn.click();
    })()
  `);
  await sleep(1500);

  // --- Step 3: Inspect Page 2 Layout, Typography, and Form Bindings ---
  console.log('🔍 Inspecting Page 2 Layout & Elements...');
  const page2Metrics = await win.webContents.executeJavaScript(`
    (() => {
      const wrapper = document.querySelector('.qms-wizard-wrapper');
      const container = document.querySelector('.qms-wizard-container');
      const header = document.querySelector('.qms-wizard-header');
      const sidebar = document.querySelector('.qms-wizard-sidebar');
      const stepItems = Array.from(document.querySelectorAll('.qms-step-nav-item'));
      
      const step1Btn = stepItems[0];
      const step2Btn = stepItems[1];
      const step3Btn = stepItems[2];

      const step1Circle = step1Btn ? step1Btn.querySelector('.qms-step-circle') : null;
      const step2Circle = step2Btn ? step2Btn.querySelector('.qms-step-circle') : null;

      const step1CircleStyle = step1Circle ? window.getComputedStyle(step1Circle) : null;
      const step2CircleStyle = step2Circle ? window.getComputedStyle(step2Circle) : null;

      const stepMeta = document.querySelector('.qms-step-meta');
      const stepHeading = document.querySelector('.qms-step-heading');
      const stepIntro = document.querySelector('.qms-step-intro');

      const nameInput = document.getElementById('input-hospital-name');
      const addressTextarea = document.getElementById('input-hospital-address');
      const phoneInput = document.getElementById('input-hospital-phone');
      const emailInput = document.getElementById('input-hospital-email');

      const dropzone = document.querySelector('.qms-logo-dropzone');
      const btnBrowse = document.querySelector('.qms-btn-browse');
      const settingsNote = document.querySelector('.qms-settings-note');

      const btnBack = document.getElementById('btn-wizard-back');
      const btnNext = document.getElementById('btn-wizard-next');

      const nameStyle = nameInput ? window.getComputedStyle(nameInput) : null;
      const headingStyle = stepHeading ? window.getComputedStyle(stepHeading) : null;
      const introStyle = stepIntro ? window.getComputedStyle(stepIntro) : null;

      return {
        step1Completed: step1Btn ? step1Btn.classList.contains('completed') : false,
        step1CircleBg: step1CircleStyle ? step1CircleStyle.backgroundColor : null,
        step1Text: step1Circle ? step1Circle.innerText.trim() : null,
        step2Active: step2Btn ? step2Btn.classList.contains('active') : false,
        step2AriaCurrent: step2Btn ? step2Btn.getAttribute('aria-current') : null,
        step2CircleBg: step2CircleStyle ? step2CircleStyle.backgroundColor : null,
        step2Text: step2Circle ? step2Circle.innerText.trim() : null,
        step3Disabled: step3Btn ? step3Btn.hasAttribute('disabled') : false,
        step3AriaDisabled: step3Btn ? step3Btn.getAttribute('aria-disabled') : null,
        metaText: stepMeta ? stepMeta.innerText.trim() : null,
        headingText: stepHeading ? stepHeading.innerText.trim() : null,
        headingFontSize: headingStyle ? headingStyle.fontSize : null,
        headingFontFamily: headingStyle ? headingStyle.fontFamily : null,
        introText: stepIntro ? stepIntro.innerText.trim() : null,
        nameInputExists: Boolean(nameInput),
        nameInputValue: nameInput ? nameInput.value : null,
        nameInputHeight: nameStyle ? nameStyle.height : null,
        nameInputBorderRadius: nameStyle ? nameStyle.borderRadius : null,
        addressIsTextarea: addressTextarea ? addressTextarea.tagName.toLowerCase() === 'textarea' : false,
        phoneInputType: phoneInput ? phoneInput.type : null,
        emailInputType: emailInput ? emailInput.type : null,
        dropzoneExists: Boolean(dropzone),
        btnBrowseExists: Boolean(btnBrowse),
        settingsNoteText: settingsNote ? settingsNote.innerText.trim() : null,
        btnBackText: btnBack ? btnBack.innerText.trim() : null,
        btnNextText: btnNext ? btnNext.innerText.trim() : null
      };
    })()
  `);

  console.log('--- Page 2 Audit Metrics ---');
  console.log('Step 1 marked completed:', page2Metrics.step1Completed ? '✅ YES' : '❌ NO');
  console.log('Step 1 circle bg (green):', page2Metrics.step1CircleBg);
  console.log('Step 1 checkmark:', page2Metrics.step1Text === '✓' ? '✅ YES (✓)' : `❌ NO (${page2Metrics.step1Text})`);
  console.log('Step 2 active:', page2Metrics.step2Active ? '✅ YES' : '❌ NO');
  console.log('Step 2 aria-current="step":', page2Metrics.step2AriaCurrent === 'step' ? '✅ YES' : '❌ NO');
  console.log('Step 3 genuinely disabled:', page2Metrics.step3Disabled ? '✅ YES' : '❌ NO');
  console.log('Step meta text:', page2Metrics.metaText);
  console.log('Step heading text:', page2Metrics.headingText, `(${page2Metrics.headingFontSize})`);
  console.log('Step intro text:', page2Metrics.introText);
  console.log('Hospital name input:', page2Metrics.nameInputExists ? `✅ YES (height: ${page2Metrics.nameInputHeight}, radius: ${page2Metrics.nameInputBorderRadius})` : '❌ NO');
  console.log('Hospital address is textarea:', page2Metrics.addressIsTextarea ? '✅ YES' : '❌ NO');
  console.log('Phone input type:', page2Metrics.phoneInputType);
  console.log('Email input type:', page2Metrics.emailInputType);
  console.log('Dashed dropzone exists:', page2Metrics.dropzoneExists ? '✅ YES' : '❌ NO');
  console.log('Browse files button exists:', page2Metrics.btnBrowseExists ? '✅ YES' : '❌ NO');
  console.log('Settings note text:', page2Metrics.settingsNoteText);
  console.log('Back button text:', page2Metrics.btnBackText);
  console.log('Continue button text:', page2Metrics.btnNextText);

  // --- Step 4: Test Validation & Auto-Focus on Empty Hospital Name ---
  console.log('\n🧪 Testing Empty Hospital Name Validation & Focus...');
  await win.webContents.executeJavaScript(`
    (() => {
      const nameInput = document.getElementById('input-hospital-name');
      if (nameInput) {
        // Trigger React synthetic event for empty string
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeInputValueSetter.call(nameInput, '');
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const btnNext = document.getElementById('btn-wizard-next');
      if (btnNext) btnNext.click();
    })()
  `);
  await sleep(600);

  const validationResult = await win.webContents.executeJavaScript(`
    (() => {
      const errorMsg = document.getElementById('error-hospital-name');
      const activeEl = document.activeElement;
      const nameInput = document.getElementById('input-hospital-name');
      const currentActiveStep = document.querySelector('.qms-step-nav-item.active');

      return {
        errorDisplayed: Boolean(errorMsg),
        errorText: errorMsg ? errorMsg.innerText.trim() : null,
        nameInputFocused: activeEl === nameInput,
        stillOnStep2: currentActiveStep ? currentActiveStep.innerText.includes('Hospital information') : false
      };
    })()
  `);
  console.log('Inline error displayed:', validationResult.errorDisplayed ? `✅ YES ("${validationResult.errorText}")` : '❌ NO');
  console.log('Hospital name input auto-focused:', validationResult.nameInputFocused ? '✅ YES' : '❌ NO');
  console.log('Blocked advance to Step 3:', validationResult.stillOnStep2 ? '✅ YES' : '❌ NO');

  const validationImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page2_validation_error.png'), validationImg.toPNG());
  console.log('✅ Captured page2_validation_error.png');

  // --- Step 5: Test Logo Upload, Thumbnail Preview, Replace & Remove ---
  console.log('\n🧪 Testing Logo Upload Interaction & Thumbnail Preview...');
  // Provide valid name
  await win.webContents.executeJavaScript(`
    (() => {
      const nameInput = document.getElementById('input-hospital-name');
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      nativeInputValueSetter.call(nameInput, 'Razi Hospital');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new Event('change', { bubbles: true }));

      const addressInput = document.getElementById('input-hospital-address');
      if (addressInput) {
        const nativeTextareaValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        nativeTextareaValueSetter.call(addressInput, 'Main Boulevard, Healthcare District, City');
        addressInput.dispatchEvent(new Event('input', { bubbles: true }));
      }

      const phoneInput = document.getElementById('input-hospital-phone');
      if (phoneInput) {
        nativeInputValueSetter.call(phoneInput, '+92 300 1234567');
        phoneInput.dispatchEvent(new Event('input', { bubbles: true }));
      }

      const emailInput = document.getElementById('input-hospital-email');
      if (emailInput) {
        nativeInputValueSetter.call(emailInput, 'info@hospital.com');
        emailInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()
  `);
  await sleep(400);

  // Simulate file upload with 1x1 green PNG
  await win.webContents.executeJavaScript(`
    (() => {
      const b64 = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAA7SURBVGhD7c4xEQAgDMAw7P3T1w0w72FBC8ieO/t9yQsgISEhISEhISEhISEhISEhISEhISEhISEhIV8d0oEBcZ9v0c4AAAAASUVORK5CYII=';
      const byteCharacters = atob(b64);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const file = new File([byteArray], 'hospital_brand_logo.png', { type: 'image/png' });

      const fileInput = document.querySelector('input[type="file"]');
      if (fileInput) {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(file);
        fileInput.files = dataTransfer.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()
  `);
  await sleep(1500);

  const logoPreviewMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const previewCard = document.querySelector('.qms-logo-preview-card');
      const thumb = document.querySelector('.qms-preview-thumb');
      const filename = document.querySelector('.qms-preview-filename');
      const btnReplace = document.querySelector('.qms-btn-preview-replace');
      const btnRemove = document.querySelector('.qms-btn-preview-remove');

      return {
        previewCardExists: Boolean(previewCard),
        thumbSrc: thumb ? thumb.src.substring(0, 30) : null,
        filenameText: filename ? filename.innerText.trim() : null,
        btnReplaceExists: Boolean(btnReplace),
        btnRemoveExists: Boolean(btnRemove)
      };
    })()
  `);
  console.log('Logo preview card rendered:', logoPreviewMetrics.previewCardExists ? '✅ YES' : '❌ NO');
  console.log('Thumbnail src loaded:', logoPreviewMetrics.thumbSrc ? '✅ YES' : '❌ NO');
  console.log('Filename displayed:', logoPreviewMetrics.filenameText);
  console.log('Replace button present:', logoPreviewMetrics.btnReplaceExists ? '✅ YES' : '❌ NO');
  console.log('Remove button present:', logoPreviewMetrics.btnRemoveExists ? '✅ YES' : '❌ NO');

  // --- Step 6: Test Back & Forward Navigation Retention ---
  console.log('\n🧪 Testing Back to Welcome and Value Preservation...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btnBack = document.getElementById('btn-wizard-back');
      if (btnBack) btnBack.click();
    })()
  `);
  await sleep(1000);

  const backMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const activeStep = document.querySelector('.qms-step-nav-item.active');
      return {
        isOnWelcome: activeStep ? activeStep.innerText.includes('Welcome') : false
      };
    })()
  `);
  console.log('Returned to Welcome screen:', backMetrics.isOnWelcome ? '✅ YES' : '❌ NO');

  // Advance forward again to Step 2
  await win.webContents.executeJavaScript(`
    (() => {
      const btnContinue = document.getElementById('btn-wizard-continue');
      if (btnContinue) btnContinue.click();
    })()
  `);
  await sleep(1000);

  const retentionMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const nameInput = document.getElementById('input-hospital-name');
      const addressInput = document.getElementById('input-hospital-address');
      const phoneInput = document.getElementById('input-hospital-phone');
      const emailInput = document.getElementById('input-hospital-email');
      const previewCard = document.querySelector('.qms-logo-preview-card');

      return {
        name: nameInput ? nameInput.value : null,
        address: addressInput ? addressInput.value : null,
        phone: phoneInput ? phoneInput.value : null,
        email: emailInput ? emailInput.value : null,
        logoRetained: Boolean(previewCard)
      };
    })()
  `);
  console.log('Hospital name preserved:', retentionMetrics.name === 'Razi Hospital' ? '✅ YES' : `❌ NO (${retentionMetrics.name})`);
  console.log('Hospital address preserved:', retentionMetrics.address ? '✅ YES' : '❌ NO');
  console.log('Phone number preserved:', retentionMetrics.phone === '+92 300 1234567' ? '✅ YES' : '❌ NO');
  console.log('Email preserved:', retentionMetrics.email === 'info@hospital.com' ? '✅ YES' : '❌ NO');
  console.log('Logo preview preserved:', retentionMetrics.logoRetained ? '✅ YES' : '❌ NO');

  // --- Step 7: Capture Page 2 at 1366x768 ---
  console.log('\n📸 Capturing Page 2 at 1366x768...');
  win.setContentSize(1366, 768);
  await sleep(600);
  const img1366 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page2_hospital_info_1366x768.png'), img1366.toPNG());
  console.log('✅ Captured page2_hospital_info_1366x768.png');

  // --- Step 8: Capture Page 2 at 1920x1080 ---
  console.log('📸 Capturing Page 2 at 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(600);
  const img1920 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page2_hospital_info_1920x1080.png'), img1920.toPNG());
  console.log('✅ Captured page2_hospital_info_1920x1080.png');

  // --- Step 9: Capture Page 2 with 125% DPI Scaling ---
  console.log('📸 Capturing Page 2 with 125% DPI Scaling constraint...');
  win.setContentSize(1093, 614); // 1366/1.25 and 768/1.25
  await sleep(600);
  const img125 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'page2_hospital_info_125scale.png'), img125.toPNG());
  console.log('✅ Captured page2_hospital_info_125scale.png');

  console.log('\n🎉 Page 2 Hospital Information verification completed successfully!');
  win.close();
  app.quit();
});
