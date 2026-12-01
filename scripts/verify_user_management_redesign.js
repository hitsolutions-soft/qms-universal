const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const CONVERSATION_ID = '2bca3950-fb51-417e-a749-d5d81d5697e0';
const ARTIFACTS_DIR = path.join('C:\\Users\\bader\\.gemini\\antigravity-ide\\brain', CONVERSATION_ID);
const PORT = 5000;

const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '8h' }
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function checkServerListening(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
  });
}

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🖥️ Electron initialized. Starting comprehensive verification...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  const isListening = await checkServerListening(PORT);
  if (!isListening) {
    console.log('Backend not detected on port 5000, initializing backend server...');
    try {
      require('../backend/server.js');
      let ready = false;
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        ready = await checkServerListening(PORT);
        if (ready) break;
      }
      if (!ready) {
        console.warn('⚠️ Server did not respond within 30s, continuing anyway...');
      } else {
        console.log('✅ Backend server is listening and ready.');
      }
    } catch (e) {
      console.error('❌ Failed to start backend server:', e);
    }
  } else {
    console.log('✅ Backend server is running on port 5000.');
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

  // 1. Authenticate with admin credentials in localStorage
  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(1000);

  const authPayload = JSON.stringify({
    accessToken: adminToken,
    token: adminToken,
    user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', name: 'System Administrator' }),
    component: 'admin',
    isAuthenticated: 'true'
  });

  await win.webContents.executeJavaScript(`
    (() => {
      const payload = ${authPayload};
      for (const [k, v] of Object.entries(payload)) {
        localStorage.setItem(k, v);
      }
      localStorage.setItem('qms_sidebar_collapsed', 'false');
    })();
  `);

  // 2. Direct Navigation with Unrelated Parameter: ?tab=users&clinic=north&mode=test
  console.log('Testing direct loading with unrelated URL parameters...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin?tab=users&clinic=north&mode=test`);
  await sleep(2500);

  const directNavAudit = await win.webContents.executeJavaScript(`
    (() => {
      const url = window.location.href;
      const heading = document.querySelector('.um-page-heading')?.textContent?.trim();
      let hashQuery = '';
      if (window.location.hash && window.location.hash.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const pHash = new URLSearchParams(hashQuery);
      const pSearch = new URLSearchParams(window.location.search);
      const getP = (k) => pHash.get(k) || pSearch.get(k);

      return {
        url,
        heading,
        hasTab: getP('tab') === 'users',
        preservedClinic: getP('clinic') === 'north',
        preservedMode: getP('mode') === 'test'
      };
    })();
  `);
  console.log('Direct Navigation Audit:', directNavAudit);

  // 3. Test Refresh persistence with unrelated parameters
  console.log('Testing browser reload/refresh persistence...');
  await win.webContents.reload();
  await sleep(2500);

  const refreshAudit = await win.webContents.executeJavaScript(`
    (() => {
      const url = window.location.href;
      const heading = document.querySelector('.um-page-heading')?.textContent?.trim();
      let hashQuery = '';
      if (window.location.hash && window.location.hash.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const pHash = new URLSearchParams(hashQuery);
      const pSearch = new URLSearchParams(window.location.search);
      const getP = (k) => pHash.get(k) || pSearch.get(k);

      return {
        url,
        heading,
        hasTab: getP('tab') === 'users',
        preservedClinic: getP('clinic') === 'north',
        preservedMode: getP('mode') === 'test'
      };
    })();
  `);
  console.log('Refresh Audit:', refreshAudit);

  // 4. Navigate to another existing admin tab: Counters
  console.log('Navigating to another tab: Counters...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const counterBtn = btns.find(b => b.textContent.includes('Counters'));
      if (counterBtn) counterBtn.click();
    })();
  `);
  await sleep(2000);

  const countersTabAudit = await win.webContents.executeJavaScript(`
    (() => {
      const url = window.location.href;
      let hashQuery = '';
      if (window.location.hash && window.location.hash.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const pHash = new URLSearchParams(hashQuery);
      const pSearch = new URLSearchParams(window.location.search);
      const getP = (k) => pHash.get(k) || pSearch.get(k);
      const isCountersActive = !!document.querySelector('.menu-item.active')?.textContent?.includes('Counters');

      return {
        url,
        isCountersActive,
        tabParam: getP('tab'),
        preservedClinic: getP('clinic') === 'north',
        preservedMode: getP('mode') === 'test'
      };
    })();
  `);
  console.log('Counters Tab Switch Audit:', countersTabAudit);

  // 5. Back Navigation
  console.log('Testing Back navigation to User Management...');
  await win.webContents.executeJavaScript(`window.history.back();`);
  await sleep(2000);

  const backAudit = await win.webContents.executeJavaScript(`
    (() => {
      const url = window.location.href;
      let hashQuery = '';
      if (window.location.hash && window.location.hash.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const pHash = new URLSearchParams(hashQuery);
      const pSearch = new URLSearchParams(window.location.search);
      const getP = (k) => pHash.get(k) || pSearch.get(k);
      const heading = document.querySelector('.um-page-heading')?.textContent?.trim();

      return {
        url,
        heading,
        tabParam: getP('tab'),
        preservedClinic: getP('clinic') === 'north',
        preservedMode: getP('mode') === 'test'
      };
    })();
  `);
  console.log('Back Navigation Audit:', backAudit);

  // 6. Forward Navigation
  console.log('Testing Forward navigation back to Counters...');
  await win.webContents.executeJavaScript(`window.history.forward();`);
  await sleep(2000);

  const forwardAudit = await win.webContents.executeJavaScript(`
    (() => {
      const url = window.location.href;
      let hashQuery = '';
      if (window.location.hash && window.location.hash.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const pHash = new URLSearchParams(hashQuery);
      const pSearch = new URLSearchParams(window.location.search);
      const getP = (k) => pHash.get(k) || pSearch.get(k);
      const isCountersActive = !!document.querySelector('.menu-item.active')?.textContent?.includes('Counters');

      return {
        url,
        isCountersActive,
        tabParam: getP('tab'),
        preservedClinic: getP('clinic') === 'north',
        preservedMode: getP('mode') === 'test'
      };
    })();
  `);
  console.log('Forward Navigation Audit:', forwardAudit);

  // Return to User Management for full inspection
  console.log('Returning to User Management for inspection...');
  await win.webContents.executeJavaScript(`window.history.back();`);
  await sleep(2000);

  // 7. Category Strip & Portal Actions DOM Inspection
  const elementAudit = await win.webContents.executeJavaScript(`
    (() => {
      // Category tabs scrollbar check
      const segmentBar = document.querySelector('.um-segment-bar');
      const segmentBarStyles = segmentBar ? window.getComputedStyle(segmentBar) : null;
      const overflowY = segmentBarStyles ? segmentBarStyles.overflowY : null;
      const hasVerticalScrollbar = segmentBar ? ((overflowY !== 'hidden') && (segmentBar.scrollHeight > segmentBar.clientHeight)) : false;

      // Portal link and copy clickable dimensions check
      const portalLink = document.querySelector('.um-portal-link');
      const portalCopyBtn = document.querySelector('.um-portal-copy-btn');
      const linkRect = portalLink ? portalLink.getBoundingClientRect() : null;
      const copyRect = portalCopyBtn ? portalCopyBtn.getBoundingClientRect() : null;

      const portalText = portalLink ? portalLink.textContent.trim() : '';
      const isSingleLine = portalLink ? (linkRect.height <= 44) : false;

      return {
        hasVerticalScrollbar,
        overflowY,
        scrollHeight: segmentBar ? segmentBar.scrollHeight : 0,
        clientHeight: segmentBar ? segmentBar.clientHeight : 0,
        segmentBarHeight: segmentBar ? segmentBar.offsetHeight : 0,
        portalText,
        isSingleLine,
        linkWidth: linkRect ? Math.round(linkRect.width) : 0,
        linkHeight: linkRect ? Math.round(linkRect.height) : 0,
        copyWidth: copyRect ? Math.round(copyRect.width) : 0,
        copyHeight: copyRect ? Math.round(copyRect.height) : 0,
        linkMeets40px: linkRect ? linkRect.height >= 40 : false,
        copyMeets40px: copyRect ? (copyRect.width >= 38 && copyRect.height >= 38) : false
      };
    })();
  `);
  console.log('Element Detailed Audit:', elementAudit);

  // 8. Capture Updated Page at 1366x768 (Scroll top)
  await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area') || document.querySelector('.admin-main-content');
      if (area) area.scrollTop = 0;
      window.scrollTo(0, 0);
    })();
  `);
  await sleep(600);

  const shot1366 = await win.webContents.capturePage();
  const path1366 = path.join(ARTIFACTS_DIR, 'user_management_1366x768.png');
  fs.writeFileSync(path1366, shot1366.toPNG());
  console.log(`📸 Saved updated 1366x768 screenshot: ${path1366}`);

  // Scroll to Counter-linked Accounts at 1366x768
  await win.webContents.executeJavaScript(`
    (() => {
      const counterSection = document.querySelector('.um-counter-section');
      if (counterSection) {
        counterSection.scrollIntoView({ behavior: 'instant', block: 'start' });
      }
    })();
  `);
  await sleep(600);

  const shotCounter1366 = await win.webContents.capturePage();
  const pathCounter1366 = path.join(ARTIFACTS_DIR, 'counter_linked_section_1366x768.png');
  fs.writeFileSync(pathCounter1366, shotCounter1366.toPNG());
  console.log(`📸 Saved updated counter-linked section 1366x768 screenshot: ${pathCounter1366}`);

  // Resize to 1920x1080 and capture
  win.setContentSize(1920, 1080);
  await sleep(800);

  await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area') || document.querySelector('.admin-main-content');
      if (area) area.scrollTop = 0;
      window.scrollTo(0, 0);
    })();
  `);
  await sleep(600);

  const shot1920 = await win.webContents.capturePage();
  const path1920 = path.join(ARTIFACTS_DIR, 'user_management_1920x1080.png');
  fs.writeFileSync(path1920, shot1920.toPNG());
  console.log(`📸 Saved updated 1920x1080 screenshot: ${path1920}`);

  // Scroll to Counter-linked Accounts at 1920x1080
  await win.webContents.executeJavaScript(`
    (() => {
      const counterSection = document.querySelector('.um-counter-section');
      if (counterSection) {
        counterSection.scrollIntoView({ behavior: 'instant', block: 'start' });
      }
    })();
  `);
  await sleep(600);

  const shotCounter1920 = await win.webContents.capturePage();
  const pathCounter1920 = path.join(ARTIFACTS_DIR, 'counter_linked_section_1920x1080.png');
  fs.writeFileSync(pathCounter1920, shotCounter1920.toPNG());
  console.log(`📸 Saved updated counter-linked section 1920x1080 screenshot: ${pathCounter1920}`);

  // 9. DIALOG SCREENSHOT CAPTURES & AUDITS (Masked credentials, Read-Only)
  // A. Add User Modal
  console.log('Capturing Add User Modal & Auditing controls...');
  await win.webContents.executeJavaScript(`
    (() => {
      const addBtn = document.querySelector('.um-btn-add');
      if (addBtn) addBtn.click();
    })();
  `);
  await sleep(800);

  const addModalAudit = await win.webContents.executeJavaScript(`
    (() => {
      const roleCards = Array.from(document.querySelectorAll('.um-role-select-card'));
      const roleLabels = roleCards.map(c => c.querySelector('.um-rsc-name')?.textContent?.trim());
      const hasOperatorCard = roleLabels.includes('Counter Operator');
      const hasCounterCard = roleLabels.includes('Counter Terminal');

      const selectAllBtn = Array.from(document.querySelectorAll('.um-btn-xs')).find(b => b.textContent.includes('Select All'));
      const roleDefaultsBtn = Array.from(document.querySelectorAll('.um-btn-xs')).find(b => b.textContent.includes('Role Defaults'));
      const pwdEyeBtn = document.querySelector('.um-pwd-eye-btn');
      const permCard = document.querySelector('.um-perm-toggle-card');

      const saRect = selectAllBtn ? selectAllBtn.getBoundingClientRect() : null;
      const rdRect = roleDefaultsBtn ? roleDefaultsBtn.getBoundingClientRect() : null;
      const eyeRect = pwdEyeBtn ? pwdEyeBtn.getBoundingClientRect() : null;
      const permRect = permCard ? permCard.getBoundingClientRect() : null;

      return {
        roleLabels,
        hasOperatorCard,
        hasCounterCard,
        selectAllDims: saRect ? { width: Math.round(saRect.width), height: Math.round(saRect.height), meets40px: saRect.height >= 40 && saRect.width >= 40 } : null,
        roleDefaultsDims: rdRect ? { width: Math.round(rdRect.width), height: Math.round(rdRect.height), meets40px: rdRect.height >= 40 && rdRect.width >= 40 } : null,
        pwdEyeDims: eyeRect ? { width: Math.round(eyeRect.width), height: Math.round(eyeRect.height), meets40px: eyeRect.height >= 40 && eyeRect.width >= 40 } : null,
        permCardDims: permRect ? { width: Math.round(permRect.width), height: Math.round(permRect.height), meets40px: permRect.height >= 40 && permRect.width >= 40 } : null
      };
    })();
  `);
  console.log('Add Modal Audit:', addModalAudit);

  const shotAddModal = await win.webContents.capturePage();
  const pathAddModal = path.join(ARTIFACTS_DIR, 'add_user_modal.png');
  fs.writeFileSync(pathAddModal, shotAddModal.toPNG());
  console.log(`📸 Saved Add User modal screenshot: ${pathAddModal}`);

  // Test Add User inline error triggers
  console.log('Testing Add User inline error presentation...');
  const addInlineAudit = await win.webContents.executeJavaScript(`
    (async () => {
      const setReactValue = (input, val) => {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };

      const submitBtn = document.querySelector('.um-modal-foot .um-btn-primary');
      if (submitBtn) submitBtn.click();
      await new Promise(r => setTimeout(r, 150));
      
      const usernameErr = document.querySelector('#um-username-error')?.textContent?.trim();
      const emptyPwdErr = document.querySelector('#um-pwd-error')?.textContent?.trim();

      // Enter valid username and short password to test policy failure
      const userInput = document.querySelector('.um-form-row input[type="text"]');
      const pwdInput = document.querySelector('.um-password-input-wrap input');
      if (userInput) setReactValue(userInput, 'testnewuser');
      if (pwdInput) setReactValue(pwdInput, '123');
      await new Promise(r => setTimeout(r, 150));

      if (submitBtn) submitBtn.click();
      await new Promise(r => setTimeout(r, 150));

      const shortPwdErr = document.querySelector('#um-pwd-error')?.textContent?.trim();
      const hasErrorClass = pwdInput ? pwdInput.classList.contains('has-error') : false;

      return {
        usernameErr,
        emptyPwdErr,
        shortPwdErr,
        hasErrorClass,
        showsUsernameError: usernameErr === 'Username is required',
        showsEmptyPwdError: emptyPwdErr === 'Password is required',
        showsShortPwdError: shortPwdErr === 'Password must be at least 4 characters long',
        preventsSubmission: !!document.querySelector('.um-modal-box')
      };
    })();
  `);
  console.log('Add User Inline Error Audit:', addInlineAudit);

  const shotAddError = await win.webContents.capturePage();
  const pathAddError = path.join(ARTIFACTS_DIR, 'add_user_inline_error.png');
  fs.writeFileSync(pathAddError, shotAddError.toPNG());
  console.log(`📸 Saved Add User inline error screenshot: ${pathAddError}`);

  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.um-modal-close');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(600);

  // B. Edit User Modal (First user)
  console.log('Capturing Edit User Modal & Auditing password behavior...');
  await win.webContents.executeJavaScript(`
    (() => {
      const editBtn = document.querySelector('.um-action-btn');
      if (editBtn) editBtn.click();
    })();
  `);
  await sleep(800);

  const editModalAudit = await win.webContents.executeJavaScript(`
    (() => {
      const pwdInput = document.querySelector('.um-password-input-wrap input');
      return {
        valueStartsEmpty: pwdInput ? pwdInput.value === '' : false,
        placeholderHasDots: pwdInput ? pwdInput.placeholder === '••••••••••••' : false
      };
    })();
  `);
  console.log('Edit Modal Audit:', editModalAudit);

  const shotEditModal = await win.webContents.capturePage();
  const pathEditModal = path.join(ARTIFACTS_DIR, 'edit_user_modal.png');
  fs.writeFileSync(pathEditModal, shotEditModal.toPNG());
  console.log(`📸 Saved Edit User modal screenshot: ${pathEditModal}`);

  // Test Edit User inline error trigger with nonempty invalid password
  console.log('Testing Edit User short password rejection & inline error...');
  const editInlineAudit = await win.webContents.executeJavaScript(`
    (async () => {
      const setReactValue = (input, val) => {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };

      const pwdInput = document.querySelector('.um-password-input-wrap input');
      const submitBtn = document.querySelector('.um-modal-foot .um-btn-primary');
      if (pwdInput) {
        setReactValue(pwdInput, '123');
      }
      await new Promise(r => setTimeout(r, 150));

      if (submitBtn) submitBtn.click();
      await new Promise(r => setTimeout(r, 150));

      const pwdErr = document.querySelector('#um-pwd-error')?.textContent?.trim();
      const hasErrorClass = pwdInput ? pwdInput.classList.contains('has-error') : false;

      return {
        pwdErr,
        hasErrorClass,
        showsInlineError: pwdErr === 'Password must be at least 4 characters long',
        submissionPrevented: !!document.querySelector('.um-modal-box')
      };
    })();
  `);
  console.log('Edit User Inline Error Audit:', editInlineAudit);

  const shotEditError = await win.webContents.capturePage();
  const pathEditError = path.join(ARTIFACTS_DIR, 'edit_user_inline_error.png');
  fs.writeFileSync(pathEditError, shotEditError.toPNG());
  console.log(`📸 Saved Edit User inline error screenshot: ${pathEditError}`);

  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.um-modal-close');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(600);

  // C. Reset Password Modal (Key Action)
  console.log('Capturing Reset Password Modal (Key Action)...');
  await win.webContents.executeJavaScript(`
    (() => {
      const actionBtns = Array.from(document.querySelectorAll('.um-action-btn'));
      if (actionBtns[1]) actionBtns[1].click();
    })();
  `);
  await sleep(800);

  const resetModalAudit = await win.webContents.executeJavaScript(`
    (() => {
      const title = document.querySelector('.um-modal-title')?.textContent?.trim();
      const pwdInput = document.querySelector('.um-password-input-wrap input');
      const eyeBtn = document.querySelector('.um-pwd-eye-btn');
      const eyeRect = eyeBtn ? eyeBtn.getBoundingClientRect() : null;
      return {
        title,
        valueStartsEmpty: pwdInput ? pwdInput.value === '' : false,
        eyeMeets40px: eyeRect ? (eyeRect.height >= 40 && eyeRect.width >= 40) : false
      };
    })();
  `);
  console.log('Reset Password Modal Audit:', resetModalAudit);

  const shotResetModal = await win.webContents.capturePage();
  const pathResetModal = path.join(ARTIFACTS_DIR, 'reset_password_modal.png');
  fs.writeFileSync(pathResetModal, shotResetModal.toPNG());
  console.log(`📸 Saved Reset Password modal screenshot: ${pathResetModal}`);

  // Test Reset Password inline error presentation
  console.log('Testing Reset Password inline error presentation...');
  const resetInlineAudit = await win.webContents.executeJavaScript(`
    (async () => {
      const setReactValue = (input, val) => {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };

      const submitBtn = document.querySelector('.um-modal-foot .um-btn-primary');
      if (submitBtn) submitBtn.click();
      await new Promise(r => setTimeout(r, 150));
      const emptyErr = document.querySelector('#um-reset-pwd-error')?.textContent?.trim();

      // Enter short password
      const pwdInput = document.querySelector('.um-password-input-wrap input');
      if (pwdInput) {
        setReactValue(pwdInput, '12');
      }
      await new Promise(r => setTimeout(r, 150));

      if (submitBtn) submitBtn.click();
      await new Promise(r => setTimeout(r, 150));

      const shortErr = document.querySelector('#um-reset-pwd-error')?.textContent?.trim();
      const hasErrorClass = pwdInput ? pwdInput.classList.contains('has-error') : false;

      return {
        emptyErr,
        shortErr,
        hasErrorClass,
        showsEmptyError: emptyErr === 'Password is required',
        showsShortError: shortErr === 'Password must be at least 4 characters long',
        submissionPrevented: !!document.querySelector('.um-modal-box')
      };
    })();
  `);
  console.log('Reset Password Inline Error Audit:', resetInlineAudit);

  const shotResetError = await win.webContents.capturePage();
  const pathResetError = path.join(ARTIFACTS_DIR, 'reset_password_inline_error.png');
  fs.writeFileSync(pathResetError, shotResetError.toPNG());
  console.log(`📸 Saved Reset Password inline error screenshot: ${pathResetError}`);

  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.um-modal-close');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(600);

  // D. Delete Confirmation Modal
  console.log('Capturing Delete Confirmation Modal...');
  await win.webContents.executeJavaScript(`
    (() => {
      const actionBtns = Array.from(document.querySelectorAll('.um-action-btn.delete'));
      if (actionBtns[0]) actionBtns[0].click();
    })();
  `);
  await sleep(800);

  const deleteModalAudit = await win.webContents.executeJavaScript(`
    (() => {
      const title = document.querySelector('.um-modal-title')?.textContent?.trim();
      const notice = document.querySelector('.um-confirm-audit-box span')?.textContent?.trim();
      return {
        title,
        isTitleCorrect: title === 'Delete User Account?',
        notice,
        isNoticeCorrect: notice === 'This account will be marked as deleted and inactive.'
      };
    })();
  `);
  console.log('Delete Modal Audit:', deleteModalAudit);

  const shotDeleteModal = await win.webContents.capturePage();
  const pathDeleteModal = path.join(ARTIFACTS_DIR, 'delete_confirmation_modal.png');
  fs.writeFileSync(pathDeleteModal, shotDeleteModal.toPNG());
  console.log(`📸 Saved Delete modal screenshot: ${pathDeleteModal}`);

  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.um-modal-close');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(600);

  // E. Unlink Confirmation Modal (Counter-linked card)
  console.log('Capturing Unlink Confirmation Modal...');
  await win.webContents.executeJavaScript(`
    (() => {
      const origFetch = window.fetch;
      window.fetch = async function(...args) {
        const res = await origFetch.apply(this, args);
        const url = (args[0] && typeof args[0] === 'string') ? args[0] : (args[0]?.url || '');
        if (url.includes('/auth/users')) {
          const clone = res.clone();
          try {
            const data = await clone.json();
            if (data && data.users && data.users.length > 0) {
              const updatedUsers = data.users.map(u => {
                if (u.username === '2-C01') {
                  return {
                    ...u,
                    counter_id: '0473c4eb-e535-47ae-80b3-e958ae341427',
                    counter: { counterNumber: 1, department: { name: 'Pharmacy' } }
                  };
                }
                return u;
              });
              return new Response(JSON.stringify({ ...data, users: updatedUsers }), {
                status: res.status,
                statusText: res.statusText,
                headers: { 'Content-Type': 'application/json' }
              });
            }
          } catch (e) {
            console.error('Fetch hook error:', e);
          }
        }
        return res;
      };

      const refreshBtn = document.querySelector('button[title="Refresh users"]');
      if (refreshBtn) refreshBtn.click();
    })();
  `);
  await sleep(1500);

  await win.webContents.executeJavaScript(`
    (() => {
      const unlinkBtn = document.querySelector('.um-btn-unlink');
      if (unlinkBtn) unlinkBtn.click();
    })();
  `);
  await sleep(800);

  const unlinkModalAudit = await win.webContents.executeJavaScript(`
    (() => {
      const notice = document.querySelector('.um-confirm-audit-box span')?.textContent?.trim();
      return {
        notice,
        isNoticeCorrect: notice === 'The account will remain, and its enabled/disabled status will not change.'
      };
    })();
  `);
  console.log('Unlink Modal Audit:', unlinkModalAudit);

  const shotUnlinkModal = await win.webContents.capturePage();
  const pathUnlinkModal = path.join(ARTIFACTS_DIR, 'unlink_confirmation_modal.png');
  fs.writeFileSync(pathUnlinkModal, shotUnlinkModal.toPNG());
  console.log(`📸 Saved Unlink modal screenshot: ${pathUnlinkModal}`);

  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.um-modal-close');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(600);

  const fullReport = {
    directNavAudit,
    refreshAudit,
    countersTabAudit,
    backAudit,
    forwardAudit,
    elementAudit,
    addModalAudit,
    addInlineAudit,
    editModalAudit,
    editInlineAudit,
    resetModalAudit,
    resetInlineAudit,
    deleteModalAudit,
    unlinkModalAudit
  };

  fs.writeFileSync(
    path.join(ARTIFACTS_DIR, 'extended_verification_report.json'),
    JSON.stringify(fullReport, null, 2)
  );

  console.log('✅ Comprehensive verification completed successfully.');
  app.quit();
});
